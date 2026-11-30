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

CREATE FUNCTION v21_private.commit_0v_media_e5(p_room uuid,p_client_id text,p_body text,p_manifest jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO ''
AS $commit$
DECLARE
 scope record;
 t v21_private.media_0v_ticket_e5%rowtype;
 result jsonb;
 a jsonb; p jsonb; ord bigint;
 seen uuid[] := '{}';
 asset_id uuid; m_id uuid; stored_count bigint;
 actor_revision integer; contact_revision integer;
BEGIN
 SELECT * INTO STRICT scope FROM v21_private.resolve_0v_media_admin(p_room);
 IF p_client_id IS NULL OR p_client_id !~ '^0v:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 OR p_body IS NULL OR p_body<>btrim(p_body) OR char_length(p_body)>8000
 OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'array'
 THEN RAISE EXCEPTION 'media_invalid_request'; END IF;
 IF jsonb_array_length(p_manifest) NOT BETWEEN 1 AND 8 THEN RAISE EXCEPTION 'media_invalid_count'; END IF;

 -- Resolver holds the actual account/session/contact/room rows locked.
 -- Existing account versions are conservative revision fences; unrelated
 -- account edits may invalidate a ticket. Do not silently rebind one.
 SELECT version INTO STRICT actor_revision FROM public.v21_accounts WHERE id=scope.account_id;
 SELECT version INTO STRICT contact_revision FROM public.v21_accounts WHERE id=scope.contact_id;
 SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5
 WHERE actor=scope.account_id AND client_id=p_client_id FOR UPDATE;
 IF t.auth_session_id IS DISTINCT FROM scope.auth_session_id
 OR t.auth_user_id IS DISTINCT FROM auth.uid()
 OR t.room IS DISTINCT FROM p_room OR t.contact_id IS DISTINCT FROM scope.contact_id
 OR t.actor_version IS DISTINCT FROM actor_revision OR t.contact_version IS DISTINCT FROM contact_revision
 OR t.body IS DISTINCT FROM p_body OR t.manifest IS DISTINCT FROM p_manifest
 THEN RAISE EXCEPTION 'media_ticket_scope_or_manifest_conflict'; END IF;
 IF t.receipt IS NULL AND t.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'media_ticket_expired'; END IF;
 IF jsonb_typeof(t.proof) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'media_proof_required'; END IF;
 IF jsonb_array_length(t.proof)<>jsonb_array_length(p_manifest) THEN RAISE EXCEPTION 'media_proof_count'; END IF;

 -- Each proof must be derived by the trusted byte verifier from the exact
 -- object version; storage metadata alone does not establish a digest.
 FOR a,ord IN SELECT value,ordinality FROM jsonb_array_elements(p_manifest) WITH ORDINALITY LOOP
  p:=t.proof->((ord-1)::int);
  asset_id:=(a->>'id')::uuid;
  IF asset_id IS NULL OR asset_id=ANY(seen) OR (a->>'kind') IS DISTINCT FROM 'image'
  OR (a->>'storage_key') IS DISTINCT FROM (scope.account_id::text||'/'||p_room::text||'/'||asset_id::text)
  OR coalesce(a->>'mime_type','') NOT IN ('image/jpeg','image/png')
  OR coalesce(a->>'content_hash','') !~ '^[0-9a-f]{64}$'
  OR coalesce(a->>'size_bytes','') !~ '^[0-9]{1,8}$'
  OR coalesce(a->>'width_px','') !~ '^[0-9]{1,4}$'
  OR coalesce(a->>'height_px','') !~ '^[0-9]{1,4}$'
  OR (a->>'sort_index') IS DISTINCT FROM (ord-1)::text
  THEN RAISE EXCEPTION 'media_invalid_manifest'; END IF;
  IF (a->>'size_bytes')::bigint NOT BETWEEN 1 AND 15728640
  OR (a->>'width_px')::int NOT BETWEEN 1 AND 4096
  OR (a->>'height_px')::int NOT BETWEEN 1 AND 4096
  OR (a->>'width_px')::bigint*(a->>'height_px')::bigint>4000000
  OR jsonb_typeof(p) IS DISTINCT FROM 'object'
  OR NOT (p @> jsonb_build_object('storage_key',a->'storage_key','content_hash',a->'content_hash','size_bytes',a->'size_bytes','mime_type',a->'mime_type','width_px',a->'width_px','height_px',a->'height_px'))
  OR coalesce(p->>'object_version','') IN ('','pending')
  THEN RAISE EXCEPTION 'media_proof_mismatch'; END IF;
  seen:=array_append(seen,asset_id);
  PERFORM 1 FROM storage.objects o
  WHERE o.id=(p->>'object_id')::uuid AND o.bucket_id='v21-media'
  AND o.name=a->>'storage_key' AND o.owner_id=auth.uid()::text
  AND o.version=p->>'object_version' AND o.archived_at IS NULL AND NOT o.is_delete_marker
  AND split_part(lower(coalesce(o.metadata->>'mimetype','')),';',1)=a->>'mime_type'
  AND coalesce((o.metadata->>'size')::bigint,(o.metadata->>'contentLength')::bigint,0)=(a->>'size_bytes')::bigint
  FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'media_object_version_conflict'; END IF;
 END LOOP;
 PERFORM 1 FROM v21_private.resolve_0v_media_admin(p_room);
 IF t.receipt IS NULL THEN
  IF t.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'media_ticket_expired'; END IF;
  result:=v21_private.media_assets_send_core_e5(scope.account_id,p_room,p_client_id,p_body,p_manifest,true);
 ELSE
  result:=t.receipt;
 END IF;

 -- Canonical read and receipt persistence are in the same transaction.
 -- No second message/asset insert and no manually duplicated outbox event.
 m_id:=(result->'message'->>'id')::uuid;
 PERFORM 1 FROM public.v21_messages m WHERE m.id=m_id
 AND m.sender_account_id=scope.account_id AND m.conversation_id=p_room
 AND m.client_id=p_client_id AND m.body=p_body AND m.deleted_at IS NULL
 AND to_jsonb(m) @> (result->'message') FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'media_receipt_message_conflict'; END IF;
 PERFORM 1 FROM public.v21_media_assets ma WHERE ma.message_id=m_id FOR SHARE;
 SELECT count(*) INTO stored_count FROM public.v21_media_assets ma WHERE ma.message_id=m_id;
 IF stored_count<>jsonb_array_length(p_manifest) OR jsonb_typeof(result->'media') IS DISTINCT FROM 'array'
 THEN RAISE EXCEPTION 'media_receipt_count_conflict'; END IF;
 IF jsonb_array_length(result->'media')<>stored_count THEN RAISE EXCEPTION 'media_receipt_count_conflict'; END IF;
 FOR a,ord IN SELECT value,ordinality FROM jsonb_array_elements(p_manifest) WITH ORDINALITY LOOP
  p:=result->'media'->((ord-1)::int);
  IF (p @> a) IS DISTINCT FROM true THEN RAISE EXCEPTION 'media_receipt_manifest_conflict'; END IF;
  PERFORM 1 FROM public.v21_media_assets ma WHERE ma.id=(a->>'id')::uuid
  AND ma.message_id=m_id AND ma.owner_account_id=scope.account_id AND ma.conversation_id=p_room
  AND ma.deleted_at IS NULL AND to_jsonb(ma) @> p FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'media_receipt_asset_conflict'; END IF;
 END LOOP;
 IF t.receipt IS NULL THEN
  UPDATE v21_private.media_0v_ticket_e5 SET receipt=result WHERE actor=scope.account_id AND client_id=p_client_id;
 END IF;
 RETURN result;
END;
$commit$;
REVOKE ALL ON FUNCTION v21_private.commit_0v_media_e5(uuid,text,text,jsonb) FROM PUBLIC,anon,authenticated;
-- Pending: prove trusted reserve and attestation provenance, immutable object
-- lifecycle, same-key concurrent replay, conflicting/deleted receipt rejection,
-- legacy wrapper privileges and trigger parity on production-shaped staging.
-- No production migration, no grants, no KB4 or bank/ledger changes.
