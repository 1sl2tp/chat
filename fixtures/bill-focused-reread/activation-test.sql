\set ON_ERROR_STOP on
\ir ../../supabase/functions/v21-bank-bill-event/deferred-reread-activation-candidate.sql
-- Reset only isolated fixture queue to establish new pilot behavior.
delete from v0_private.bill_focused_reread;
do $test$
declare rid uuid; j jsonb;
begin
 select id into strict rid from public.chat_bank_bill_receipts;
 if public.v0_bill_focus_mode()<>'off' or public.v0_bill_focus_seed(20)<>0 or public.v0_bill_focus_claim() is not null or v0_private.bill_focus_dispatch() is not null then raise exception 'default_off';end if;
 if has_function_privilege('authenticated','public.v0_bill_focus_mode()','execute') or has_table_privilege('service_role','v0_private.bill_focus_control','update') then raise exception 'activation grant';end if;
 update v0_private.bill_focus_control set mode='pilot';
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'pilot unlisted';end if;
 insert into v0_private.bill_focus_pilot_receipt values(rid);
 update public.chat_bank_bill_receipts set ledger_id=null where id=rid;
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'pilot unsettled';end if;
 update public.chat_bank_bill_receipts set ledger_id=123 where id=rid;
 if public.v0_bill_focus_seed(20)<>2 then raise exception 'pilot eligible';end if;
 update v0_private.bill_focus_control set mode='off';
 if public.v0_bill_focus_claim() is not null then raise exception 'disabled queued claim';end if;
 update v0_private.bill_focus_control set mode='pilot';
 j:=public.v0_bill_focus_claim();
 if j is null or j->>'field'<>'account' then raise exception 'pilot claim';end if;
 if public.v0_bill_focus_claim() is not null then raise exception 'duplicate';end if;
 update v0_private.bill_focus_control set mode='off';
 if v0_private.bill_focus_dispatch() is not null then raise exception 'off dispatch';end if;
 raise notice 'Focused activation default-off, allowlist, settled-only pilot and role checks passed';
end $test$;


\ir ../../supabase/functions/v21-bank-bill-event/deferred-reread-manual-account-candidate.sql
-- Only the isolated fixture DB is mutated here; production allowlist stays empty.
-- Roll back test data before subsequent benchmark fixtures.
begin;
delete from v0_private.bill_focused_reread;
delete from v0_private.bill_focus_pilot_receipt;
update public.chat_bank_bill_receipts set status='amount_read',ledger_id=null,
 raw_read=raw_read||'{"recipient_account_visible":"123456789999","account_digit_recheck_state":"digit_evidence_disagrees","small_text_recheck_state":"request_failed"}'::jsonb;
do $test$
declare rid uuid; rawhash text; imghash text; j jsonb; before_row jsonb;
begin
 select r.id,md5(r.raw_read::text),r.image_sha256,to_jsonb(r) into strict rid,rawhash,imghash,before_row from public.chat_bank_bill_receipts r;
 if has_table_privilege('service_role','v0_private.bill_focus_manual_account','insert') or has_function_privilege('authenticated','v0_private.bill_focus_field_allowed(uuid,text)','execute') then raise exception 'manual_scope_grant';end if;
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_off';end if;
 update v0_private.bill_focus_control set mode='pilot';
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_default_denied';end if;
 insert into v0_private.bill_focus_manual_account(receipt_id,raw_hash,image_sha256,expires_at) values(rid,repeat('f',32),imghash,now()+interval '10 minutes');
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_wrong_revision';end if;
 update v0_private.bill_focus_manual_account set raw_hash=rawhash,image_sha256=repeat('f',64) where receipt_id=rid;
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_wrong_image';end if;
 update v0_private.bill_focus_manual_account set image_sha256=imghash,created_at=now()-interval '10 minutes',expires_at=now()-interval '1 minute' where receipt_id=rid;
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_expired';end if;
 update v0_private.bill_focus_manual_account set created_at=now(),expires_at=now()+interval '10 minutes' where receipt_id=rid;
 update public.v21_media_assets set deleted_at=now();
 if public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_deleted_asset';end if;
 update public.v21_media_assets set deleted_at=null;
 if v0_private.bill_focus_allowed(rid) or v0_private.bill_focus_field_allowed(rid,'small_text') or v0_private.bill_focus_field_allowed(rid,'unknown') then raise exception 'manual_gate_widened';end if;
 if public.v0_bill_focus_seed(20)<>1 or public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_account_only_seed';end if;
 update v0_private.bill_focus_control set mode='off';
 if public.v0_bill_focus_claim() is not null then raise exception 'manual_off_claim';end if;
 update v0_private.bill_focus_control set mode='pilot';
 j:=public.v0_bill_focus_claim();
 if j is null or j->>'field'<>'account' or public.v0_bill_focus_claim() is not null then raise exception 'manual_account_only_claim';end if;
 if public.v0_bill_focus_finish((j->>'id')::uuid,(j->>'lease_id')::uuid,'needs_review',null)<>'needs_review' then raise exception 'manual_finish';end if;
 if before_row is distinct from (select to_jsonb(r) from public.chat_bank_bill_receipts r) then raise exception 'manual_receipt_changed';end if;
 if public.v0_bill_focus_claim() is not null or public.v0_bill_focus_seed(20)<>0 then raise exception 'manual_repeat';end if;
 update v0_private.bill_focus_control set mode='off';
 raise notice 'Scoped account reread: off/default denial, role, exact raw and image hash, expiry, deleted asset, account only, no duplicate, unchanged receipt passed';
end $test$;

rollback;
