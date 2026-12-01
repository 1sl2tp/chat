-- MEDIA-SEND E6 — narrow Storage INSERT predicate candidate, NOT APPLIED.
-- Prerequisites: E5 authority and ticket table; E6 reserve/attest.
-- One boolean only; no public RPC, ticket data, writer, UPDATE or DELETE grant.
-- Install the predicate under the reviewed trusted existing Storage policy owner.
-- Before production, audit all existing INSERT policies for OR bypass and
-- retain legacy CHAT behavior. Never expose v21_private through PostgREST.
CREATE FUNCTION v21_private.can_upload_0v_ticket_e6(p_bucket text,p_path text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $upload_e6$
DECLARE
 t v21_private.media_0v_ticket_e5%rowtype; s record;
BEGIN
 IF p_bucket IS DISTINCT FROM 'v21-media' OR auth.uid() IS NULL
 OR p_path IS NULL OR p_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}$'
 OR (auth.jwt()->>'aal') IS DISTINCT FROM 'aal2'
 THEN RETURN false; END IF;
 -- First find exactly one uncommitted, unverified reservation. No data returned.
 SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5 x
 WHERE x.auth_user_id=auth.uid()
 AND x.auth_session_id::text=auth.jwt()->>'session_id'
 AND x.proof IS NULL AND x.receipt IS NULL AND x.expires_at>clock_timestamp()
 AND x.manifest @> jsonb_build_array(jsonb_build_object('storage_key',p_path));
 -- Resolve and lock authority before locking ticket, same order as E5 commit.
 SELECT * INTO STRICT s FROM v21_private.resolve_0v_media_admin(t.room);
 SELECT * INTO STRICT t FROM v21_private.media_0v_ticket_e5 x
 WHERE x.actor=s.account_id AND x.client_id=t.client_id
 AND x.room=t.room AND x.contact_id=s.contact_id
 AND x.auth_user_id=auth.uid() AND x.auth_session_id=s.auth_session_id
 AND x.actor_version=(SELECT version FROM public.v21_accounts WHERE id=s.account_id)
 AND x.contact_version=(SELECT version FROM public.v21_accounts WHERE id=s.contact_id)
 AND x.proof IS NULL AND x.receipt IS NULL AND x.expires_at>clock_timestamp()
 AND x.manifest @> jsonb_build_array(jsonb_build_object('storage_key',p_path))
 FOR SHARE;
 RETURN true;
EXCEPTION WHEN insufficient_privilege OR no_data_found OR too_many_rows THEN
 RETURN false;
END;
$upload_e6$;
REVOKE ALL ON FUNCTION v21_private.can_upload_0v_ticket_e6(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION v21_private.can_upload_0v_ticket_e6(text,text) TO authenticated;
-- Proposed INSERT only, subject to existing policy audit; NOT APPLIED.
CREATE POLICY media_0v_ticket_insert_e6 ON storage.objects FOR INSERT TO authenticated
WITH CHECK (bucket_id='v21-media' AND v21_private.can_upload_0v_ticket_e6(bucket_id,name));
-- Storage MIME/length/hash/dimensions and object version are still verified
-- by the trusted byte verifier before attestation and canonical commit.
-- No direct ticket read or write grant; no upsert, overwrite or deletion.
