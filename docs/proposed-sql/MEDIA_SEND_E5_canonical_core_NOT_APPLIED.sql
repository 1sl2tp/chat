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

