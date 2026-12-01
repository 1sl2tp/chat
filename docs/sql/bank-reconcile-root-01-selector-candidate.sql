-- E2 selection only: no financial writes, no HTTP calls, no credentials.
-- Run in a private server context. This is NOT an applied migration.
-- Retry history is supplied by the future private dispatcher as JSON array
-- [{receipt_id, notification_id, attempts, last_dispatch_at}].
create or replace function v21_private.bank_reconcile_candidates(
 p_now timestamptz, p_history jsonb, p_limit integer default 10
) returns table(receipt_id uuid,asset_id uuid,notification_id bigint)
language sql stable security invoker
set search_path to 'pg_catalog','public','v21_private','pg_temp'
as $$
 with day_range as (
  select date_trunc('day',p_now at time zone 'Asia/Ho_Chi_Minh') at time zone 'Asia/Ho_Chi_Minh' lo
 ), history as (
  select h.receipt_id,h.notification_id,max(h.attempts) attempts,max(h.last_dispatch_at) last_dispatch_at
  from jsonb_to_recordset(coalesce(p_history,'[]'::jsonb))
   as h(receipt_id uuid,notification_id bigint,attempts integer,last_dispatch_at timestamptz)
  group by h.receipt_id,h.notification_id
 ), eligible as (
  select r.id receipt_id,r.media_asset_id asset_id,n.id notification_id,r.sent_at,
         count(*) over(partition by r.id) matches
  from public.chat_bank_bill_receipts r
  join public.taphoa_agribank_notifications n on n.amount_vnd=r.amount_vnd
  join public.taphoa_sms_ingest_devices d on d.id=n.device_id and d.active
  join public.v21_messages m on m.id=r.message_id and m.created_at=r.sent_at
   and m.deleted_at is null and m.sender_account_id=r.customer_account_id
  join public.v21_media_assets a on a.id=r.media_asset_id and a.message_id=m.id
   and a.deleted_at is null and a.kind='image' and a.owner_account_id=r.customer_account_id
  join public.v21_accounts c on c.id=r.customer_account_id and c.role='user'
   and c.contact_group='customer' and c.deleted_at is null and c.locked_at is null
  cross join day_range dr
  where r.sent_at>=greatest(dr.lo,'2026-11-23 09:58:11+00'::timestamptz) and r.sent_at<=p_now
    and n.transfer_at>=dr.lo and n.transfer_at<=p_now and n.received_at<=p_now
    and n.package_name='com.vnpay.Agribank3g' and n.status='credit_candidate'
    and n.is_own_transfer is false and n.bank_credit_account=r.receiving_account
    and r.amount_vnd>0 and r.ledger_id is null and r.scanned_at is not null
    and r.raw_read->>'rule_version' in ('bank_bill_amount_v4_20261018','bank_bill_amount_v5_20261110')
    and not exists(select 1 from public.chat_bank_app_collection_links l where l.receipt_id=r.id or l.notification_id=n.id)
    and not exists(select 1 from public.chat_bank_manual_collections l where l.notification_id=n.id)
    and not exists(select 1 from public.chat_bank_bill_manual_collections l where l.receipt_id=r.id)
    and (
     (r.status='amount_read' and r.raw_read#>>'{match_preview,status}'='waiting_bank_event'
      and r.transfer_at_vn::date=(p_now at time zone 'Asia/Ho_Chi_Minh')::date
      and abs(extract(epoch from ((r.transfer_at_vn at time zone 'Asia/Ho_Chi_Minh')-n.transfer_at)))<=60)
     or (r.status='review' and r.reason='bill_printed_time_missing' and r.transfer_at_vn is null
      and r.raw_read->>'transfer_date_vn'=to_char(p_now at time zone 'Asia/Ho_Chi_Minh','YYYY-MM-DD')
      and r.sent_at>=n.transfer_at and r.sent_at<=n.transfer_at+interval '120 seconds')
    )
 )
 select e.receipt_id,e.asset_id,e.notification_id from eligible e
 left join history h on h.receipt_id=e.receipt_id and h.notification_id=e.notification_id
 where e.matches=1 and (h.receipt_id is null or
  (h.attempts between 1 and 3 and h.last_dispatch_at<=p_now-make_interval(mins=>case h.attempts when 1 then 2 when 2 then 10 else 30 end)))
 order by (h.receipt_id is not null),e.sent_at,e.receipt_id
 limit greatest(0,least(coalesce(p_limit,10),20))
$$;
revoke all on function v21_private.bank_reconcile_candidates(timestamptz,jsonb,integer) from public;
