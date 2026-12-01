-- Production phase2: exact E5/E6 tested SQL, no Storage policy or browser runtime activation.
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';
DO $preflight$ BEGIN
 IF current_user<>'postgres'
 OR md5(pg_get_functiondef('public.v21_media_assets_send(uuid,uuid,text,text,jsonb)'::regprocedure))<>'49964212485db058e9b797d4ec171cef'
 OR md5(pg_get_functiondef('public.v21_media_images_send(uuid,uuid,text,text,jsonb)'::regprocedure))<>'3342ef4f65c5574daf81d0c9f87f3a85'
 OR to_regprocedure('v21_private.media_assets_send_core_e5(uuid,uuid,text,text,jsonb,boolean)') IS NOT NULL
 OR to_regprocedure('v21_private.commit_0v_media_e5(uuid,text,text,jsonb)') IS NOT NULL
 OR to_regprocedure('public.v21_media_owner_e6(text,jsonb,uuid,text,text,jsonb,jsonb,text)') IS NOT NULL
 OR EXISTS (SELECT 1 FROM v21_private.media_0v_ticket_e5)
 THEN RAISE EXCEPTION 'media_cutover_preflight_changed'; END IF;
END $preflight$;
-- NOT APPLIED. E5 single writer extraction from deployed metadata, 2026-12-01.
-- Apply only in disposable staging after reviewing owner ACL and wrapper parity.
-- Existing public wrapper keeps its signature and app-session authentication.
-- 0v: reserved namespace must be validated against legacy callers before release.
-- No browser can call core. Strict mode rejects existing client/asset IDs;
-- the future private ticket owner must perform exact receipt replay itself.
-- No new public API, no storage policy, no trigger/ledger changes.
CREATE FUNCTION v21_private.media_assets_send_core_e5(p_actor uuid, p_conversation_id uuid, p_client_id text, p_body text, p_assets jsonb, p_strict boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
declare
  v_me uuid := p_actor;
  v_client text := left(btrim(coalesce(p_client_id,'')),120);
  v_body text := btrim(coalesce(p_body,''));
  v_count integer := case when jsonb_typeof(p_assets)='array' then jsonb_array_length(p_assets) else 0 end;
  v_json jsonb;
  v_ord bigint;
  v_asset_id uuid;
  v_kind text;
  v_file_name text;
  v_storage_key text;
  v_expected_key text;
  v_mime text;
  v_size bigint;
  v_hash text;
  v_width integer;
  v_height integer;
  v_duration integer;
  v_sort integer;
  v_object_mime text;
  v_object_size bigint;
  v_seen_ids uuid[] := '{}'::uuid[];
  v_message public.v21_messages%rowtype;
  v_asset public.v21_media_assets%rowtype;
  v_media jsonb := '[]'::jsonb;
begin
  if v_me is null or p_strict is null then raise exception 'media_authority_required'; end if;
  if not p_strict and v_client like '0v:%' then raise exception 'media_reserved_client_id'; end if;
  if v_client='' then raise exception 'client_id_required'; end if;
  if char_length(v_body)>8000 then raise exception 'invalid_message'; end if;
  if jsonb_typeof(p_assets) is distinct from 'array' then raise exception 'media_assets_required'; end if;
  if v_count<1 or v_count>12 then raise exception 'media_assets_count_out_of_range'; end if;

  if not exists(
    select 1 from public.v21_conversations c
    where c.id=p_conversation_id and v_me in (c.member_a,c.member_b)
  ) then raise exception 'conversation_forbidden'; end if;

  for v_json,v_ord in
    select value,ordinality from jsonb_array_elements(p_assets) with ordinality
  loop
    begin v_asset_id:=nullif(v_json->>'id','')::uuid;
    exception when others then raise exception 'invalid_asset_id'; end;
    if v_asset_id is null then raise exception 'asset_id_required'; end if;
    if v_asset_id=any(v_seen_ids) then raise exception 'duplicate_asset_id'; end if;
    v_seen_ids:=array_append(v_seen_ids,v_asset_id);

    v_kind:=lower(btrim(coalesce(v_json->>'kind','')));
    v_file_name:=case
      when v_kind='file' then nullif(left(btrim(coalesce(v_json->>'file_name','')),255),'')
      else null
    end;
    v_storage_key:=btrim(coalesce(v_json->>'storage_key',''));
    v_mime:=split_part(lower(left(btrim(coalesce(v_json->>'mime_type','')),120)),';',1);
    v_size:=coalesce(nullif(v_json->>'size_bytes','')::bigint,0);
    v_hash:=nullif(lower(btrim(coalesce(v_json->>'content_hash',''))),'');
    v_width:=nullif(v_json->>'width_px','')::integer;
    v_height:=nullif(v_json->>'height_px','')::integer;
    v_duration:=nullif(v_json->>'duration_ms','')::integer;
    v_sort:=coalesce(nullif(v_json->>'sort_index','')::integer,(v_ord-1)::integer);

    if v_kind not in ('image','audio','file') then raise exception 'invalid_media_kind'; end if;
    if v_size<1 or v_size>15728640 then raise exception 'media_size_out_of_range'; end if;
    if v_sort<0 or v_sort>49 then raise exception 'invalid_sort_index'; end if;

    if v_kind='image' then
      if v_mime not like 'image/%' then raise exception 'invalid_image_mime'; end if;
      if v_duration is not null then raise exception 'invalid_image_duration'; end if;
      if (v_width is null)<>(v_height is null) then raise exception 'invalid_image_dimensions'; end if;
      if v_width is not null and (v_width<1 or v_width>20000 or v_height<1 or v_height>20000) then
        raise exception 'invalid_image_dimensions';
      end if;
      if v_hash is not null and v_hash !~ '^[0-9a-f]{64}$' then raise exception 'invalid_content_hash'; end if;
    elsif v_kind='audio' then
      if v_mime not like 'audio/%' then raise exception 'invalid_audio_mime'; end if;
      if v_duration is not null and (v_duration<1 or v_duration>3600000) then raise exception 'audio_duration_out_of_range'; end if;
      if v_width is not null or v_height is not null then raise exception 'invalid_audio_dimensions'; end if;
      v_hash:=null;
    else
      if v_file_name is null then raise exception 'file_name_required'; end if;
      if v_mime not in (
        'application/pdf',
        'text/plain',
        'text/csv',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      ) then raise exception 'invalid_file_mime'; end if;
      if v_duration is not null or v_width is not null or v_height is not null then
        raise exception 'invalid_file_metadata';
      end if;
      v_hash:=null;
    end if;

    v_expected_key:=v_me::text||'/'||p_conversation_id::text||'/'||v_asset_id::text;
    if v_storage_key<>v_expected_key then raise exception 'invalid_storage_key'; end if;

    select split_part(lower(coalesce(o.metadata->>'mimetype','')),';',1),
           coalesce((o.metadata->>'size')::bigint,(o.metadata->>'contentLength')::bigint,0)
      into v_object_mime,v_object_size
    from storage.objects o
    where o.bucket_id='v21-media'
      and o.name=v_storage_key
      and o.owner_id=(select auth.uid())::text
      and o.archived_at is null
      and not o.is_delete_marker
    limit 1;

    if v_object_mime is null then raise exception 'media_object_missing'; end if;
    if v_object_mime<>v_mime then raise exception 'media_object_mime_mismatch'; end if;
    if v_object_size<>v_size then raise exception 'media_object_size_mismatch'; end if;
  end loop;

  if p_strict then
  insert into public.v21_messages as m(conversation_id,sender_account_id,client_id,body)
  values(p_conversation_id,v_me,v_client,v_body)
  on conflict on constraint v21_messages_sender_account_id_client_id_key
  do nothing
  returning m.* into v_message;
    if not found then raise exception 'media_client_id_conflict'; end if;
  else
  insert into public.v21_messages as m(conversation_id,sender_account_id,client_id,body)
  values(p_conversation_id,v_me,v_client,v_body)
  on conflict on constraint v21_messages_sender_account_id_client_id_key
  do update set client_id=excluded.client_id
  returning m.* into v_message;
  end if;

  for v_json,v_ord in
    select value,ordinality from jsonb_array_elements(p_assets) with ordinality
  loop
    v_asset_id:=(v_json->>'id')::uuid;
    v_kind:=lower(btrim(v_json->>'kind'));
    v_file_name:=case
      when v_kind='file' then nullif(left(btrim(coalesce(v_json->>'file_name','')),255),'')
      else null
    end;
    v_storage_key:=btrim(v_json->>'storage_key');
    v_mime:=split_part(lower(left(btrim(v_json->>'mime_type'),120)),';',1);
    v_size:=(v_json->>'size_bytes')::bigint;
    v_hash:=case when v_kind='image' then nullif(lower(btrim(coalesce(v_json->>'content_hash',''))),'') else null end;
    v_width:=case when v_kind='image' then nullif(v_json->>'width_px','')::integer else null end;
    v_height:=case when v_kind='image' then nullif(v_json->>'height_px','')::integer else null end;
    v_duration:=case when v_kind='audio' then nullif(v_json->>'duration_ms','')::integer else null end;
    v_sort:=coalesce(nullif(v_json->>'sort_index','')::integer,(v_ord-1)::integer);

    select * into v_asset from public.v21_media_assets a where a.id=v_asset_id;
    if found then
      if p_strict then raise exception 'media_asset_conflict'; end if;
      if v_asset.owner_account_id is distinct from v_me
        or v_asset.conversation_id is distinct from p_conversation_id
        or v_asset.message_id is distinct from v_message.id
        or v_asset.kind is distinct from v_kind
        or v_asset.file_name is distinct from v_file_name
        or v_asset.storage_key is distinct from v_storage_key
        or v_asset.mime_type is distinct from v_mime
        or v_asset.size_bytes is distinct from v_size
        or v_asset.sort_index is distinct from v_sort
        or (v_kind='audio' and v_asset.duration_ms is distinct from v_duration)
      then raise exception 'media_asset_conflict'; end if;
    else
      insert into public.v21_media_assets(
        id,conversation_id,message_id,owner_account_id,kind,file_name,mime_type,size_bytes,
        duration_ms,storage_key,content_hash,width_px,height_px,sort_index
      ) values(
        v_asset_id,p_conversation_id,v_message.id,v_me,v_kind,v_file_name,v_mime,v_size,
        v_duration,v_storage_key,v_hash,v_width,v_height,v_sort
      ) returning * into v_asset;
    end if;

    v_media:=v_media||jsonb_build_array(jsonb_build_object(
      'id',v_asset.id,'conversation_id',v_asset.conversation_id,'message_id',v_asset.message_id,
      'owner_account_id',v_asset.owner_account_id,'kind',v_asset.kind,'file_name',v_asset.file_name,
      'mime_type',v_asset.mime_type,'size_bytes',v_asset.size_bytes,'duration_ms',v_asset.duration_ms,
      'storage_key',v_asset.storage_key,'content_hash',v_asset.content_hash,
      'width_px',v_asset.width_px,'height_px',v_asset.height_px,
      'sort_index',v_asset.sort_index,'created_at',v_asset.created_at,'updated_at',v_asset.updated_at,
      'deleted_at',v_asset.deleted_at,'version',v_asset.version
    ));
  end loop;

  return jsonb_build_object(
    'message',jsonb_build_object(
      'id',v_message.id,'conversation_id',v_message.conversation_id,'sender_account_id',v_message.sender_account_id,
      'client_id',v_message.client_id,'body',v_message.body,'created_at',v_message.created_at,
      'updated_at',v_message.updated_at,'deleted_at',v_message.deleted_at,'version',v_message.version
    ),
    'media',v_media
  );
end;
$function$;

REVOKE ALL ON FUNCTION v21_private.media_assets_send_core_e5(uuid,uuid,text,text,jsonb,boolean) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.v21_media_assets_send(p_app_session_id uuid, p_conversation_id uuid, p_client_id text, p_body text, p_assets jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $legacy$
BEGIN
  RETURN v21_private.media_assets_send_core_e5(v21_private.require_active_account(p_app_session_id),p_conversation_id,p_client_id,p_body,p_assets,false);
END;
$legacy$;

CREATE OR REPLACE FUNCTION public.v21_media_images_send(p_app_session_id uuid, p_conversation_id uuid, p_client_id text, p_body text, p_assets jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'v21_private', 'auth', 'storage'
AS $function$
declare
  v_me uuid := v21_private.require_active_account(p_app_session_id);
  v_assets jsonb;
  v_count integer;
  v_existing_count integer;
  v_message_count integer;
  v_message_id uuid;
  v_message public.v21_messages%rowtype;
  v_media jsonb;
begin
  if left(btrim(coalesce(p_client_id,'')),120) like '0v:%' then raise exception 'media_reserved_client_id'; end if;
  if jsonb_typeof(p_assets) is distinct from 'array' then
    raise exception 'media_assets_required';
  end if;

  select coalesce(
    jsonb_agg(
      case
        when elem ? 'kind' then elem
        else elem || jsonb_build_object('kind','image')
      end
      order by ord
    ),
    '[]'::jsonb
  )
  into v_assets
  from jsonb_array_elements(p_assets) with ordinality as x(elem,ord);

  v_count := jsonb_array_length(v_assets);
  if v_count < 1 then raise exception 'media_assets_required'; end if;

  select count(*)
  into v_existing_count
  from jsonb_array_elements(v_assets) with ordinality as x(elem,ord)
  join public.v21_media_assets a
    on a.id = nullif(elem->>'id','')::uuid;

  if v_existing_count > 0 then
    if v_existing_count <> v_count then
      raise exception 'media_asset_conflict';
    end if;

    if exists(
      select 1
      from jsonb_array_elements(v_assets) with ordinality as x(elem,ord)
      join public.v21_media_assets a
        on a.id = nullif(elem->>'id','')::uuid
      where a.owner_account_id is distinct from v_me
         or a.conversation_id is distinct from p_conversation_id
         or a.kind is distinct from lower(btrim(coalesce(elem->>'kind','image')))
         or a.file_name is distinct from (
           case
             when lower(btrim(coalesce(elem->>'kind','image')))='file'
             then nullif(left(btrim(coalesce(elem->>'file_name','')),255),'')
             else null
           end
         )
         or a.storage_key is distinct from btrim(coalesce(elem->>'storage_key',''))
         or a.mime_type is distinct from split_part(lower(btrim(coalesce(elem->>'mime_type',''))),';',1)
         or a.size_bytes is distinct from coalesce(nullif(elem->>'size_bytes','')::bigint,0)
         or a.sort_index is distinct from coalesce(nullif(elem->>'sort_index','')::integer,(ord-1)::integer)
         or (
           a.kind='audio'
           and a.duration_ms is distinct from nullif(elem->>'duration_ms','')::integer
         )
         or (
           a.kind='image'
           and (
             a.content_hash is distinct from nullif(lower(btrim(coalesce(elem->>'content_hash',''))),'')
             or a.width_px is distinct from nullif(elem->>'width_px','')::integer
             or a.height_px is distinct from nullif(elem->>'height_px','')::integer
           )
         )
    ) then
      raise exception 'media_asset_conflict';
    end if;

    select count(distinct a.message_id), min(a.message_id::text)::uuid
    into v_message_count,v_message_id
    from jsonb_array_elements(v_assets) as x(elem)
    join public.v21_media_assets a
      on a.id = nullif(elem->>'id','')::uuid;

    if v_message_count <> 1 or v_message_id is null then
      raise exception 'media_asset_conflict';
    end if;

    select * into v_message
    from public.v21_messages m
    where m.id=v_message_id;

    if not found
       or v_message.client_id like '0v:%'
       or v_message.sender_account_id is distinct from v_me
       or v_message.conversation_id is distinct from p_conversation_id
    then
      raise exception 'media_asset_conflict';
    end if;

    select jsonb_agg(
      jsonb_build_object(
        'id',a.id,
        'conversation_id',a.conversation_id,
        'message_id',a.message_id,
        'owner_account_id',a.owner_account_id,
        'kind',a.kind,
        'file_name',a.file_name,
        'mime_type',a.mime_type,
        'size_bytes',a.size_bytes,
        'duration_ms',a.duration_ms,
        'storage_key',a.storage_key,
        'content_hash',a.content_hash,
        'width_px',a.width_px,
        'height_px',a.height_px,
        'sort_index',a.sort_index,
        'created_at',a.created_at,
        'updated_at',a.updated_at,
        'deleted_at',a.deleted_at,
        'version',a.version
      )
      order by ord
    )
    into v_media
    from jsonb_array_elements(v_assets) with ordinality as x(elem,ord)
    join public.v21_media_assets a
      on a.id = nullif(elem->>'id','')::uuid;

    return jsonb_build_object(
      'idempotent_reuse',true,
      'message',jsonb_build_object(
        'id',v_message.id,
        'conversation_id',v_message.conversation_id,
        'sender_account_id',v_message.sender_account_id,
        'client_id',v_message.client_id,
        'body',v_message.body,
        'created_at',v_message.created_at,
        'updated_at',v_message.updated_at,
        'deleted_at',v_message.deleted_at,
        'version',v_message.version
      ),
      'media',coalesce(v_media,'[]'::jsonb)
    );
  end if;

  return public.v21_media_assets_send(
    p_app_session_id,
    p_conversation_id,
    p_client_id,
    p_body,
    v_assets
  );
end;
$function$;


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
 OR (p_action IS DISTINCT FROM 'scope' AND (p_client_id IS NULL OR p_client_id !~ '^0v:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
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

REVOKE ALL ON FUNCTION v21_private.media_assets_send_core_e5(uuid,uuid,text,text,jsonb,boolean),v21_private.commit_0v_media_e5(uuid,text,text,jsonb) FROM service_role;
DO $acl$ DECLARE r text; f text; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
 FOREACH f IN ARRAY ARRAY['v21_private.media_assets_send_core_e5(uuid,uuid,text,text,jsonb,boolean)','v21_private.commit_0v_media_e5(uuid,text,text,jsonb)'] LOOP
 IF has_function_privilege(r,f,'EXECUTE') THEN RAISE EXCEPTION 'media_private_acl'; END IF; END LOOP;
 IF r<>'service_role' AND has_function_privilege(r,'public.v21_media_owner_e6(text,jsonb,uuid,text,text,jsonb,jsonb,text)','EXECUTE') THEN RAISE EXCEPTION 'media_owner_acl'; END IF;
 END LOOP;
 IF NOT has_function_privilege('service_role','public.v21_media_owner_e6(text,jsonb,uuid,text,text,jsonb,jsonb,text)','EXECUTE') THEN RAISE EXCEPTION 'media_owner_service_acl'; END IF;
END $acl$;
NOTIFY pgrst,'reload schema';
