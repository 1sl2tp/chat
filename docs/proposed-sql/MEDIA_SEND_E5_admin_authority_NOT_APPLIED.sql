-- MEDIA-SEND-01 E5 — private admin authority candidate, NOT APPLIED.
-- No writer, public RPC, storage policy, grants or production migration.
-- Source: deployed v0_private.admin_read, public.v21_media_images_send,
-- public.v21_media_assets_send and v21_private.require_active_account,
-- inspected read-only 2026-12-01.
-- The future official media transaction must call this using a verified
-- authenticated request context; never populate request.jwt.claims from
-- browser-supplied JSON or mint a v21 app session for the 0v client.
-- Keep these locks through the existing canonical transaction; a separate
-- preflight invocation cannot authorize a later commit or receipt replay.
create function v21_private.resolve_0v_media_admin(p_conversation_id uuid)
returns table(account_id uuid, auth_session_id uuid, contact_id uuid)
language plpgsql
security invoker
set search_path = ''
as $media_admin$
declare
  claims jsonb := auth.jwt();
  user_id_verified uuid := auth.uid();
  sid uuid;
  me uuid;
  peer_id uuid;
  expiry numeric;
begin
  if user_id_verified is null
     or (claims->>'role') is distinct from 'authenticated'
     or (claims->>'aal') is distinct from 'aal2'
     or (claims->>'is_anonymous') is distinct from 'false'
     or p_conversation_id is null
     or coalesce(claims->>'exp','') !~ '^[0-9]{1,12}$'
  then raise exception 'media_admin_authentication_required' using errcode='42501'; end if;
  expiry := (claims->>'exp')::numeric;
  if expiry <= extract(epoch from clock_timestamp()) then
    raise exception 'media_admin_session_denied' using errcode='42501';
  end if;
  begin
    sid := nullif(claims->>'session_id','')::uuid;
  exception when invalid_text_representation then
    raise exception 'media_admin_session_denied' using errcode='42501';
  end;
  if sid is null then raise exception 'media_admin_session_denied' using errcode='42501'; end if;

  select a.id into strict me
  from public.v21_accounts a
  join auth.sessions s on s.id=sid and s.user_id=a.auth_user_id
  where a.auth_user_id=user_id_verified and a.role='admin'
    and a.deleted_at is null and a.locked_at is null
    and s.aal::text='aal2'
    and (s.not_after is null or s.not_after>clock_timestamp())
  for share of a,s;

  select p.id into strict peer_id
  from public.v21_conversations c
  join public.v21_accounts p on p.id=case when c.member_a=me then c.member_b else c.member_a end
  where c.id=p_conversation_id and me in(c.member_a,c.member_b)
    and p.id<>me and p.role='user' and p.deleted_at is null and p.locked_at is null
  for share of c,p;

  if expiry <= extract(epoch from clock_timestamp()) then
    raise exception 'media_admin_session_denied' using errcode='42501';
  end if;
  return query select me,sid,peer_id;
exception when no_data_found or too_many_rows then
  raise exception 'media_admin_scope_denied' using errcode='42501';
end;
$media_admin$;

revoke all on function v21_private.resolve_0v_media_admin(uuid)
from public, anon, authenticated;

-- Remaining owner work (not implemented here):
-- 1. Extract the existing v21_media_assets_send transaction into a single
--    private canonical core, keep current CHAT wrappers/permissions intact.
-- 2. For 0v, resolve above inside reserve/commit/replay transactions; bind
--    verified account, auth session, contact, room and persisted revision.
-- 3. Verify exact ordered immutable ticket, actual bytes and Storage version
--    before using that core; lock proof and membership, reject changed/deleted
--    receipt, same key + different body/order/assets, and partial batch.
-- 4. Preserve existing triggers/Realtime/outbox, no bank/ledger/KB4 writes.
-- 5. Test against isolated production-shaped schema, including separate
--    account/auth IDs, AAL1, expired/removed session, locked admin/contact,
--    wrong room, concurrent revoke, replay and legacy CHAT media regression.
-- 6. Do not deploy this file or expose the resolver separately.
