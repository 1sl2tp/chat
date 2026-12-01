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
-- No client may call either helper. Actual byte proof must originate from
-- the trusted server, not metadata or client declarations. Storage transport,
-- ticket-bound upload policy, least-privilege service binding and cleanup
-- still require isolated acceptance before any deployment.
