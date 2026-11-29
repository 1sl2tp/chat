-- BANK-ACCOUNT-ROOT-01: isolated candidate for explicitly authorized uncollected account reread.
-- No AUTO activation, no grants to browser/service_role, no receipt/ledger mutation.
-- Apply only after fixture CI and review. Empty allowlist is the default.
begin;
create table v0_private.bill_focus_manual_account (
 receipt_id uuid primary key,
 raw_hash text not null check(raw_hash ~ '^[a-f0-9]{32}$'),
 image_sha256 text not null check(image_sha256 ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default now(),
 expires_at timestamptz not null,
 check(expires_at>created_at and expires_at<=created_at+interval '15 minutes')
);
alter table v0_private.bill_focus_manual_account enable row level security;
revoke all on v0_private.bill_focus_manual_account from public,anon,authenticated,service_role;
-- The settled pilot gate remains unchanged. This extra branch is account-only,
-- one exact receipt+revision+image, and available only while mode remains PILOT.
create function v0_private.bill_focus_field_allowed(p_receipt uuid,p_field text)
returns boolean language sql stable security definer set search_path='' as $gate$
 select coalesce(p_field in ('account','small_text') and (
 v0_private.bill_focus_allowed(p_receipt)
 or (p_field='account' and public.v0_bill_focus_mode()='pilot' and exists(
  select 1 from v0_private.bill_focus_manual_account m
  join public.chat_bank_bill_receipts r on r.id=m.receipt_id
  join public.v21_media_assets a on a.id=r.media_asset_id and a.message_id=r.message_id
   and a.owner_account_id=r.customer_account_id and a.deleted_at is null
  where m.receipt_id=p_receipt and m.expires_at>now() and m.created_at<=now()
    and m.raw_hash=md5(r.raw_read::text) and m.image_sha256=r.image_sha256
    and r.ledger_id is null and r.status in ('amount_read','review')
    and r.raw_read->>'transfer_success_visible'='true'
    and r.raw_read->>'account_digit_recheck_state'='digit_evidence_disagrees'
    and r.raw_read->>'recipient_account_visible' ~ '^[0-9]{12}$'
  ))),false)
$gate$;
revoke all on function v0_private.bill_focus_field_allowed(uuid,text) from public,anon,authenticated,service_role;
create or replace function public.v0_bill_focus_seed(p_limit integer default 20) returns integer
language plpgsql security definer set search_path='' as $q$
declare n integer;
begin
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'invalid_limit';end if;
 insert into v0_private.bill_focused_reread(receipt_id,raw_hash,image_sha256,field)
 select r.id,md5(r.raw_read::text),r.image_sha256,f.field
 from public.chat_bank_bill_receipts r
 join public.v21_media_assets a on a.id=r.media_asset_id and a.message_id=r.message_id and a.owner_account_id=r.customer_account_id and a.deleted_at is null
 cross join (values ('account'),('small_text')) f(field)
 where v0_private.bill_focus_field_allowed(r.id,f.field) and r.status in ('received','amount_read','review','duplicate') and r.image_sha256 ~ '^[a-f0-9]{64}$'
 and r.raw_read->>'transfer_success_visible'='true'
 and ((f.field='account' and (v0_private.bill_focus_retryable(r.raw_read->>'account_digit_recheck_state') or r.raw_read->>'account_digit_recheck_state'='digit_evidence_disagrees'))
 or (f.field='small_text' and v0_private.bill_focus_retryable(r.raw_read->>'small_text_recheck_state')))
 and not exists(select 1 from v0_private.bill_focused_reread q where q.receipt_id=r.id and q.raw_hash=md5(r.raw_read::text) and q.field=f.field)
 order by case when f.field='account' then 0 else 1 end,r.sent_at desc nulls last,r.id
 limit p_limit on conflict(receipt_id,raw_hash,field) do nothing;
 get diagnostics n=row_count;return n;
end $q$;
create or replace function public.v0_bill_focus_claim() returns jsonb
language plpgsql security definer set search_path='' as $q$
declare j v0_private.bill_focused_reread; r public.chat_bank_bill_receipts; a public.v21_media_assets;
begin
 update v0_private.bill_focused_reread set state='needs_review',lease_id=null,lease_until=null,updated_at=now() where state='running' and lease_until<=now() and attempts>=2;
 -- One outstanding AI job globally; serialize claim decisions even across workers.
 perform pg_advisory_xact_lock(75638129);
 if exists(select 1 from v0_private.bill_focused_reread where state='running' and lease_until>now()) then return null;end if;
 select * into j from v0_private.bill_focused_reread where v0_private.bill_focus_field_allowed(receipt_id,field) and attempts<2 and ((state in ('queued','retry') and next_at<=now()) or (state='running' and lease_until<=now())) order by case when field='account' then 0 else 1 end,next_at,id limit 1 for update skip locked;
 if not found then return null;end if;
 select * into r from public.chat_bank_bill_receipts where id=j.receipt_id and md5(raw_read::text)=j.raw_hash and image_sha256=j.image_sha256 and status in ('received','amount_read','review','duplicate');
 if found then select * into a from public.v21_media_assets where id=r.media_asset_id and message_id=r.message_id and owner_account_id=r.customer_account_id and deleted_at is null;end if;
 if r.id is null or a.id is null then update v0_private.bill_focused_reread set state='stale',lease_id=null,lease_until=null,updated_at=now() where id=j.id;return null;end if;
 update v0_private.bill_focused_reread set state='running',attempts=attempts+1,lease_id=gen_random_uuid(),lease_until=now()+interval '90 seconds',updated_at=now() where id=j.id returning * into j;
 return jsonb_build_object('id',j.id,'lease_id',j.lease_id,'field',j.field,'raw',r.raw_read,'image_sha256',j.image_sha256,'storage_key',a.storage_key,'mime_type',a.mime_type);
end $q$;
create or replace function v0_private.bill_focus_dispatch() returns bigint
language plpgsql security definer set search_path='' as $dispatch$
declare k text; req bigint;
begin
 if public.v0_bill_focus_mode() not in ('pilot','auto') then return null;end if;
 perform pg_advisory_xact_lock(75638130);
 -- Seed at most 20; no traffic when idle. Never touch the financial retry schedule.
 perform public.v0_bill_focus_seed(20);
 if exists(select 1 from v0_private.bill_focused_reread where state='running' and lease_until>now()) then return null;end if;
 if not exists(select 1 from v0_private.bill_focused_reread where v0_private.bill_focus_field_allowed(receipt_id,field) and attempts<2 and ((state in ('queued','retry') and next_at<=now()) or (state='running' and lease_until<=now()))) then return null;end if;
 select scan_key into k from public.chat_customer_summary_runtime_config();
 if k is null or length(k)<16 then return null;end if;
 select net.http_post(url:='https://vtqhbhrkdxirqeqkgylo.supabase.co/functions/v1/v21-bank-bill-event',
 headers:=jsonb_build_object('content-type','application/json','x-internal-dispatch-key',k),
 body:='{"action":"focused_reread"}'::jsonb,timeout_milliseconds:=45000) into req;
 return req;
end $dispatch$;
commit;
