-- MEDIA-SEND production owner binding candidate. NOT APPLIED.
-- Trusted server only: validate original bearer with Auth server first,
-- check verified user id matches signed JWT sub, then forward verified claims.
-- The service-role credential is NEVER returned or passed to the browser.
-- Deploy after exact integration CI and before enabling runtime. No second writer.
CREATE FUNCTION public.v21_media_owner_e6(p_action text,p_verified_claims jsonb,p_room uuid,p_client_id text,p_body text DEFAULT NULL,p_manifest jsonb DEFAULT NULL,p_proof jsonb DEFAULT NULL,p_path text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $owner_e6$
DECLARE
 s record;
 t v21_private.media_0v_ticket_e5%rowtype;
 result jsonb;
 old_claims text:=current_setting('request.jwt.claims',true);
 old_claim text:=current_setting('request.jwt.claim',true);
 old_sub text:=current_setting('request.jwt.claim.sub',true);
BEGIN
 -- Grants are the first boundary; verify the incoming server role as well
 -- before replacing request-local claims for the original caller.
 IF (auth.jwt()->>'role') IS DISTINCT FROM 'service_role'
 OR jsonb_typeof(p_verified_claims) IS DISTINCT FROM 'object'
 OR (p_action IS DISTINCT FROM 'scope' AND (p_client_id IS NULL OR p_client_id !~ '^0v:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}
 THEN RAISE EXCEPTION 'media_owner_denied' USING ERRCODE='42501'; END IF;
 PERFORM set_config('request.jwt.claim','',true);
 PERFORM set_config('request.jwt.claim.sub','',true);
 PERFORM set_config('request.jwt.claims',p_verified_claims::text,true);
 SELECT * INTO STRICT s FROM v21_private.resolve_0v_media_admin(p_room);
 IF p_action='scope' THEN
  IF p_client_id IS NOT NULL OR p_body IS NOT NULL OR p_manifest IS NOT NULL OR p_proof IS NOT NULL OR p_path IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
  result:=jsonb_build_object('account',s.account_id,'session',s.auth_session_id,'contact',s.contact_id);
 ELSIF p_action='prepare' THEN
  IF p_proof IS NOT NULL OR p_path IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
  result:=v21_private.reserve_0v_media_e6(p_room,p_client_id,p_body,p_manifest);
 ELSE
  IF p_body IS NOT NULL OR p_manifest IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
  -- Scope and revision fence even for read and committed receipt.
  IF p_action='finish' THEN
   SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5
   WHERE actor=s.account_id AND client_id=p_client_id FOR UPDATE;
  ELSE
   SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5
   WHERE actor=s.account_id AND client_id=p_client_id FOR SHARE;
  END IF;
  IF t.room IS DISTINCT FROM p_room OR t.contact_id IS DISTINCT FROM s.contact_id
  OR t.auth_session_id IS DISTINCT FROM s.auth_session_id OR t.auth_user_id IS DISTINCT FROM auth.uid()
  OR t.actor_version IS DISTINCT FROM (SELECT version FROM public.v21_accounts WHERE id=s.account_id)
  OR t.contact_version IS DISTINCT FROM (SELECT version FROM public.v21_accounts WHERE id=s.contact_id)
  OR (t.receipt IS NULL AND t.expires_at<=clock_timestamp())
  THEN RAISE EXCEPTION 'media_owner_ticket_denied' USING ERRCODE='42501'; END IF;
  IF p_action='read' THEN
   IF p_proof IS NOT NULL OR p_path IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
   result:=jsonb_build_object('actor',t.actor,'room',t.room,'client_id',t.client_id,
    'manifest',t.manifest,'proof',t.proof,'state',CASE WHEN t.receipt IS NOT NULL THEN 'committed' WHEN t.proof IS NOT NULL THEN 'verified' ELSE 'pending' END);
  ELSIF p_action='identity' THEN
   IF p_proof IS NOT NULL OR p_path IS NULL
   OR NOT (t.manifest @> jsonb_build_array(jsonb_build_object('storage_key',p_path)))
   THEN RAISE EXCEPTION 'media_owner_path_denied' USING ERRCODE='42501'; END IF;
   SELECT jsonb_build_object('object_id',o.id,'object_version',o.version)
   INTO STRICT result FROM storage.objects o
   WHERE o.bucket_id='v21-media' AND o.name=p_path AND o.owner_id=auth.uid()::text
   AND o.archived_at IS NULL AND NOT o.is_delete_marker;
  ELSIF p_action='finish' THEN
   IF p_path IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
   IF p_proof IS NOT NULL THEN
    IF t.proof IS NULL THEN
     PERFORM v21_private.attest_0v_media_e6(p_room,t.client_id,t.body,t.manifest,p_proof);
    ELSIF t.proof IS DISTINCT FROM p_proof THEN RAISE EXCEPTION 'media_proof_conflict'; END IF;
   END IF;
   result:=v21_private.commit_0v_media_e5(p_room,t.client_id,t.body,t.manifest);
  ELSE RAISE EXCEPTION 'media_owner_action';
  END IF;
 END IF;
 PERFORM set_config('request.jwt.claims',coalesce(old_claims,''),true);
 PERFORM set_config('request.jwt.claim',coalesce(old_claim,''),true);
 PERFORM set_config('request.jwt.claim.sub',coalesce(old_sub,''),true);
 RETURN result;
END;
$owner_e6$;
REVOKE ALL ON FUNCTION public.v21_media_owner_e6(text,jsonb,uuid,text,text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.v21_media_owner_e6(text,jsonb,uuid,text,text,jsonb,jsonb,text) TO service_role;
-- Private helpers remain inaccessible even to service_role. This single
-- gateway is the only planned RPC; no public client gets proof authority.
-- On error PostgreSQL rolls back local context and transaction.
))
 THEN RAISE EXCEPTION 'media_owner_denied' USING ERRCODE='42501'; END IF;
 PERFORM set_config('request.jwt.claim','',true);
 PERFORM set_config('request.jwt.claim.sub','',true);
 PERFORM set_config('request.jwt.claims',p_verified_claims::text,true);
 SELECT * INTO STRICT s FROM v21_private.resolve_0v_media_admin(p_room);
 IF p_action='prepare' THEN
  IF p_proof IS NOT NULL OR p_path IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
  result:=v21_private.reserve_0v_media_e6(p_room,p_client_id,p_body,p_manifest);
 ELSE
  IF p_body IS NOT NULL OR p_manifest IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
  -- Scope and revision fence even for read and committed receipt.
  IF p_action='finish' THEN
   SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5
   WHERE actor=s.account_id AND client_id=p_client_id FOR UPDATE;
  ELSE
   SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5
   WHERE actor=s.account_id AND client_id=p_client_id FOR SHARE;
  END IF;
  IF t.room IS DISTINCT FROM p_room OR t.contact_id IS DISTINCT FROM s.contact_id
  OR t.auth_session_id IS DISTINCT FROM s.auth_session_id OR t.auth_user_id IS DISTINCT FROM auth.uid()
  OR t.actor_version IS DISTINCT FROM (SELECT version FROM public.v21_accounts WHERE id=s.account_id)
  OR t.contact_version IS DISTINCT FROM (SELECT version FROM public.v21_accounts WHERE id=s.contact_id)
  OR (t.receipt IS NULL AND t.expires_at<=clock_timestamp())
  THEN RAISE EXCEPTION 'media_owner_ticket_denied' USING ERRCODE='42501'; END IF;
  IF p_action='read' THEN
   IF p_proof IS NOT NULL OR p_path IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
   result:=jsonb_build_object('actor',t.actor,'room',t.room,'client_id',t.client_id,
    'manifest',t.manifest,'proof',t.proof,'state',CASE WHEN t.receipt IS NOT NULL THEN 'committed' WHEN t.proof IS NOT NULL THEN 'verified' ELSE 'pending' END);
  ELSIF p_action='identity' THEN
   IF p_proof IS NOT NULL OR p_path IS NULL
   OR NOT (t.manifest @> jsonb_build_array(jsonb_build_object('storage_key',p_path)))
   THEN RAISE EXCEPTION 'media_owner_path_denied' USING ERRCODE='42501'; END IF;
   SELECT jsonb_build_object('object_id',o.id,'object_version',o.version)
   INTO STRICT result FROM storage.objects o
   WHERE o.bucket_id='v21-media' AND o.name=p_path AND o.owner_id=auth.uid()::text
   AND o.archived_at IS NULL AND NOT o.is_delete_marker;
  ELSIF p_action='finish' THEN
   IF p_path IS NOT NULL THEN RAISE EXCEPTION 'media_owner_fields'; END IF;
   IF p_proof IS NOT NULL THEN
    IF t.proof IS NULL THEN
     PERFORM v21_private.attest_0v_media_e6(p_room,t.client_id,t.body,t.manifest,p_proof);
    ELSIF t.proof IS DISTINCT FROM p_proof THEN RAISE EXCEPTION 'media_proof_conflict'; END IF;
   END IF;
   result:=v21_private.commit_0v_media_e5(p_room,t.client_id,t.body,t.manifest);
  ELSE RAISE EXCEPTION 'media_owner_action';
  END IF;
 END IF;
 PERFORM set_config('request.jwt.claims',coalesce(old_claims,''),true);
 PERFORM set_config('request.jwt.claim',coalesce(old_claim,''),true);
 PERFORM set_config('request.jwt.claim.sub',coalesce(old_sub,''),true);
 RETURN result;
END;
$owner_e6$;
REVOKE ALL ON FUNCTION public.v21_media_owner_e6(text,jsonb,uuid,text,text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.v21_media_owner_e6(text,jsonb,uuid,text,text,jsonb,jsonb,text) TO service_role;
-- Private helpers remain inaccessible even to service_role. This single
-- gateway is the only planned RPC; no public client gets proof authority.
-- On error PostgreSQL rolls back local context and transaction.
