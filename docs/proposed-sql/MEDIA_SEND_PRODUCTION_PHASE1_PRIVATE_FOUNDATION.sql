-- Phase 1: approved production MEDIA-SEND private foundation only.
-- No existing writer replacement, Storage policy, runtime, service role or public RPC.
-- Rollback: MEDIA_SEND_PRODUCTION_ROLLBACK_20261201.sql.
-- Migration tool runs atomically.
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';
DO $preflight$
BEGIN
 IF current_user <> 'postgres' OR to_regclass('v21_private.media_0v_ticket_e5') IS NOT NULL
 OR to_regprocedure('v21_private.resolve_0v_media_admin(uuid)') IS NOT NULL
 OR to_regprocedure('v21_private.reserve_0v_media_e6(uuid,text,text,jsonb)') IS NOT NULL
 OR to_regprocedure('v21_private.attest_0v_media_e6(uuid,text,text,jsonb,jsonb)') IS NOT NULL
 OR md5(pg_get_functiondef('public.v21_media_assets_send(uuid,uuid,text,text,jsonb)'::regprocedure)) <> '49964212485db058e9b797d4ec171cef'
 OR md5(pg_get_functiondef('public.v21_media_images_send(uuid,uuid,text,text,jsonb)'::regprocedure)) <> '3342ef4f65c5574daf81d0c9f87f3a85'
 THEN RAISE EXCEPTION 'media_foundation_preflight_changed'; END IF;
END;
$preflight$;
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


-- MEDIA-SEND-01 E5: private ticket/commit candidate, NOT APPLIED.
-- Requires resolver f8a5699 and canonical core 4dd0091. No new public RPC.
-- Reserve/attestation service and immutable upload policy are NOT implemented.
-- Only the trusted owner may populate tickets/proofs after verifying actual bytes.
-- Do not grant browsers access or deploy this proposal as a standalone migration.
CREATE TABLE v21_private.media_0v_ticket_e5 (
 actor uuid NOT NULL,
 client_id text NOT NULL CHECK(client_id ~ '^0v:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
 auth_session_id uuid NOT NULL, auth_user_id uuid NOT NULL,
 room uuid NOT NULL, contact_id uuid NOT NULL,
 actor_version integer NOT NULL, contact_version integer NOT NULL,
 body text NOT NULL CHECK(body=btrim(body) AND char_length(body)<=8000),
 manifest jsonb NOT NULL CHECK(jsonb_typeof(manifest)='array' AND jsonb_array_length(manifest) BETWEEN 1 AND 8),
 expires_at timestamptz NOT NULL,
 proof jsonb, receipt jsonb,
 PRIMARY KEY(actor,client_id)
);
ALTER TABLE v21_private.media_0v_ticket_e5 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON v21_private.media_0v_ticket_e5 FROM PUBLIC,anon,authenticated;


-- MEDIA-SEND-01 E6 — private reserve and verified-proof persistence, NOT APPLIED.
-- Reuse E5 authority, ticket and canonical writer. No new writer, public
-- endpoint, grant, Storage policy or production migration. Trusted transport
-- must authenticate the original caller and verify actual bytes before attest.
CREATE FUNCTION v21_private.reserve_0v_media_e6(p_room uuid,p_client_id text,p_body text,p_manifest jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO '' AS $reserve_e6$
DECLARE
 s record; t v21_private.media_0v_ticket_e5%rowtype;
 av integer; cv integer; a jsonb; ord bigint; aid uuid; seen uuid[] := '{}';
BEGIN
 SELECT * INTO STRICT s FROM v21_private.resolve_0v_media_admin(p_room);
 IF p_client_id IS NULL OR p_client_id !~ '^0v:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 OR p_body IS NULL OR p_body<>btrim(p_body) OR char_length(p_body)>8000
 OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'array'
 THEN RAISE EXCEPTION 'media_invalid_request'; END IF;
 IF jsonb_array_length(p_manifest) NOT BETWEEN 1 AND 8 THEN RAISE EXCEPTION 'media_invalid_count'; END IF;
 FOR a,ord IN SELECT value,ordinality FROM jsonb_array_elements(p_manifest) WITH ORDINALITY LOOP
  IF jsonb_typeof(a) IS DISTINCT FROM 'object'
  OR coalesce(a->>'id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  OR (a->>'kind') IS DISTINCT FROM 'image'
  OR coalesce(a->>'mime_type','') NOT IN ('image/jpeg','image/png')
  OR coalesce(a->>'content_hash','') !~ '^[0-9a-f]{64}$'
  OR jsonb_typeof(a->'size_bytes') IS DISTINCT FROM 'number'
  OR jsonb_typeof(a->'width_px') IS DISTINCT FROM 'number'
  OR jsonb_typeof(a->'height_px') IS DISTINCT FROM 'number'
  OR jsonb_typeof(a->'sort_index') IS DISTINCT FROM 'number'
  OR coalesce(a->>'size_bytes','') !~ '^[0-9]{1,8}$'
  OR coalesce(a->>'width_px','') !~ '^[0-9]{1,4}$'
  OR coalesce(a->>'height_px','') !~ '^[0-9]{1,4}$'
  OR (a->>'sort_index') IS DISTINCT FROM (ord-1)::text
  THEN RAISE EXCEPTION 'media_invalid_manifest'; END IF;
  aid:=(a->>'id')::uuid;
  IF aid=ANY(seen) OR (a->>'storage_key') IS DISTINCT FROM (s.account_id::text||'/'||p_room::text||'/'||aid::text)
  OR (a->>'size_bytes')::bigint NOT BETWEEN 1 AND 15728640
  OR (a->>'width_px')::int NOT BETWEEN 1 AND 4096 OR (a->>'height_px')::int NOT BETWEEN 1 AND 4096
  OR (a->>'width_px')::bigint*(a->>'height_px')::bigint>4000000
  THEN RAISE EXCEPTION 'media_invalid_manifest'; END IF;
  seen:=array_append(seen,aid);
 END LOOP;
 SELECT version INTO STRICT av FROM public.v21_accounts WHERE id=s.account_id;
 SELECT version INTO STRICT cv FROM public.v21_accounts WHERE id=s.contact_id;
 INSERT INTO v21_private.media_0v_ticket_e5(actor,client_id,auth_session_id,auth_user_id,room,contact_id,actor_version,contact_version,body,manifest,expires_at)
 VALUES(s.account_id,p_client_id,s.auth_session_id,auth.uid(),p_room,s.contact_id,av,cv,p_body,p_manifest,clock_timestamp()+interval '15 minutes')
 ON CONFLICT(actor,client_id) DO NOTHING;
 SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5 WHERE actor=s.account_id AND client_id=p_client_id FOR UPDATE;
 IF t.auth_session_id IS DISTINCT FROM s.auth_session_id OR t.auth_user_id IS DISTINCT FROM auth.uid()
 OR t.room IS DISTINCT FROM p_room OR t.contact_id IS DISTINCT FROM s.contact_id
 OR t.actor_version IS DISTINCT FROM av OR t.contact_version IS DISTINCT FROM cv
 OR t.body IS DISTINCT FROM p_body OR t.manifest IS DISTINCT FROM p_manifest
 THEN RAISE EXCEPTION 'media_ticket_scope_or_manifest_conflict'; END IF;
 IF t.receipt IS NULL AND t.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'media_ticket_expired'; END IF;
 RETURN jsonb_build_object('state',CASE WHEN t.receipt IS NOT NULL THEN 'committed' WHEN t.proof IS NOT NULL THEN 'verified' ELSE 'pending' END,'expires_at',t.expires_at);
END;
$reserve_e6$;
REVOKE ALL ON FUNCTION v21_private.reserve_0v_media_e6(uuid,text,text,jsonb) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION v21_private.attest_0v_media_e6(p_room uuid,p_client_id text,p_body text,p_manifest jsonb,p_proof jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path TO '' AS $attest_e6$
DECLARE
 s record; t v21_private.media_0v_ticket_e5%rowtype; a jsonb; p jsonb; ord bigint;
BEGIN
 SELECT * INTO STRICT s FROM v21_private.resolve_0v_media_admin(p_room);
 -- Never create a missing ticket through the attestation operation.
 SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5 WHERE actor=s.account_id AND client_id=p_client_id FOR UPDATE;
 IF t.auth_session_id IS DISTINCT FROM s.auth_session_id OR t.auth_user_id IS DISTINCT FROM auth.uid()
 OR t.room IS DISTINCT FROM p_room OR t.contact_id IS DISTINCT FROM s.contact_id
 OR t.actor_version IS DISTINCT FROM (SELECT version FROM public.v21_accounts WHERE id=s.account_id)
 OR t.contact_version IS DISTINCT FROM (SELECT version FROM public.v21_accounts WHERE id=s.contact_id)
 OR t.body IS DISTINCT FROM p_body OR t.manifest IS DISTINCT FROM p_manifest
 THEN RAISE EXCEPTION 'media_ticket_scope_or_manifest_conflict'; END IF;
 IF t.receipt IS NOT NULL THEN RAISE EXCEPTION 'media_already_committed'; END IF;
 IF t.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'media_ticket_expired'; END IF;
 IF jsonb_typeof(p_proof) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'media_proof_required'; END IF;
 IF jsonb_array_length(p_proof)<>jsonb_array_length(t.manifest) THEN RAISE EXCEPTION 'media_proof_count'; END IF;
 IF t.proof IS NOT NULL AND t.proof IS DISTINCT FROM p_proof THEN RAISE EXCEPTION 'media_proof_conflict'; END IF;
 FOR a,ord IN SELECT value,ordinality FROM jsonb_array_elements(t.manifest) WITH ORDINALITY LOOP
  p:=p_proof->((ord-1)::int);
  IF jsonb_typeof(p) IS DISTINCT FROM 'object'
  OR (p @> jsonb_build_object('storage_key',a->'storage_key','content_hash',a->'content_hash','size_bytes',a->'size_bytes','mime_type',a->'mime_type','width_px',a->'width_px','height_px',a->'height_px')) IS DISTINCT FROM true
  OR coalesce(p->>'object_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  OR coalesce(p->>'object_version','') IN ('','pending')
  THEN RAISE EXCEPTION 'media_proof_mismatch'; END IF;
  PERFORM 1 FROM storage.objects o WHERE o.id=(p->>'object_id')::uuid
   AND o.bucket_id='v21-media' AND o.name=a->>'storage_key' AND o.owner_id=auth.uid()::text
   AND o.version=p->>'object_version' AND o.archived_at IS NULL AND NOT o.is_delete_marker
   AND split_part(lower(coalesce(o.metadata->>'mimetype','')),';',1)=a->>'mime_type'
   AND coalesce((o.metadata->>'size')::bigint,(o.metadata->>'contentLength')::bigint,0)=(a->>'size_bytes')::bigint FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'media_object_version_conflict'; END IF;
 END LOOP;
 UPDATE v21_private.media_0v_ticket_e5 SET proof=p_proof WHERE actor=s.account_id AND client_id=p_client_id AND proof IS NULL;
END;
$attest_e6$;
REVOKE ALL ON FUNCTION v21_private.attest_0v_media_e6(uuid,text,text,jsonb,jsonb) FROM PUBLIC,anon,authenticated;

REVOKE ALL ON TABLE v21_private.media_0v_ticket_e5 FROM service_role;
REVOKE ALL ON FUNCTION v21_private.resolve_0v_media_admin(uuid) FROM service_role;
REVOKE ALL ON FUNCTION v21_private.reserve_0v_media_e6(uuid,text,text,jsonb) FROM service_role;
REVOKE ALL ON FUNCTION v21_private.attest_0v_media_e6(uuid,text,text,jsonb,jsonb) FROM service_role;
DO $acl$
DECLARE r text; f text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_table_privilege(r,'v21_private.media_0v_ticket_e5','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN RAISE EXCEPTION 'media_foundation_table_acl'; END IF;
  FOREACH f IN ARRAY ARRAY['v21_private.resolve_0v_media_admin(uuid)','v21_private.reserve_0v_media_e6(uuid,text,text,jsonb)','v21_private.attest_0v_media_e6(uuid,text,text,jsonb,jsonb)'] LOOP
   IF has_function_privilege(r,f,'EXECUTE') THEN RAISE EXCEPTION 'media_foundation_function_acl'; END IF;
  END LOOP;
 END LOOP;
END;
$acl$;
