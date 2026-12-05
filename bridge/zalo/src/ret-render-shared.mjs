// Read-only candidate for the existing Render process. No Zalo login, no sends.
// All provider functions are injected from the same API and existing Chat path.
import {transportClient} from './ret-http-auth.mjs';
import {reliableRender,createRetryPump} from './reliable-render.mjs';
import {uploadImage,downloadZaloImage,MAX_FILE,connectionMetrics} from './ret-v3-core.mjs';
const P='/ret/v2/',digits=/^[0-9]{1,32}$/,ident=/^[A-Za-z0-9_.:-]{1,128}$/;
const millis=raw=>{const n=Number(raw?.data?.ts);return Number.isFinite(n)&&n>0?Math.trunc(n<1e12?n*1000:n):null};
export async function exactProfile(api,id){
 if(!digits.test(id)||typeof api?.getUserInfo!=='function')throw Error('profile_contract');
 const r=await api.getUserInfo(id);
 // 2.2.0 returns changed_profiles keyed by uid, not a flat user object.
 const p=r?.changed_profiles?.[id];
 if(!p||!Object.hasOwn(r.changed_profiles,id)||(p.userId??p.uid)!==id)throw Error('profile_not_verified');
 const name=p.displayName||p.zaloName;const avatar=p.avatar;
 if(typeof name!=='string'||!name.trim()||name.length>200||typeof avatar!=='string'||avatar.length>2048)throw Error('profile_invalid');
 return {id,name,avatar};
}
export function createPilotRelay({api,scope,readAccount,cloudOrigin,bridgeKey,fetcher=fetch,downloadAvatar=downloadZaloImage,clock=Date.now,onGap=()=>{},onDiagnostic=()=>{}}){
 if(scope?.threadType!=='user'||!digits.test(scope.threadId)||!ident.test(scope.providerAccount)||typeof readAccount!=='function')throw Error('pilot_config');
 const metrics=connectionMetrics({clock});
 const raw=transportClient({origin:cloudOrigin,audience:'ret-cloud-v2',keyId:'bridge',secret:bridgeKey,fetcher,clock});
 let stopped=false,gap=true,reportState='unknown',reportTail=Promise.resolve();
 const verified=()=>!stopped&&String(readAccount())===scope.providerAccount;
 const call=async(path,b,o)=>{if(!verified())throw Error('account_mismatch');const at=clock();try{const r=await raw(path,b,o);metrics.success(Math.max(0,clock()-at));return r}catch(e){metrics.failure();throw e}};
 const buffer=reliableRender({send:(e,o)=>call(P+'ingest',e,o),clock});
 const report=state=>{reportState=state;const s=metrics.snapshot(),v={state,rttMs:s.rttMs,failures:s.failures,recoveryRequired:gap};reportTail=reportTail.then(()=>call(P+'health-report',v)).catch(()=>{});return reportTail};
 const markGap=reason=>{gap=true;try{onGap(reason)}catch{};void report(reportState==='offline'?'offline':'degraded')};
 const pump=createRetryPump({buffer,clock,onError:()=>markGap('transport')});
 const matches=raw=>verified()&&raw?.type===0&&String(raw.threadId)===scope.threadId&&!raw.isSelf;
 function envelope(raw,event){
  const t=millis(raw);if(!matches(raw)||!event||event.zaloId!==scope.threadId||!ident.test(event.messageId||'')||t===null||typeof event.text!=='string'||event.text.length>8000)throw Error('event_scope_or_invalid');
  return {...scope,providerMessageId:event.messageId,occurredAt:t,text:event.text,kind:event.eventKind==='missed_call'?'missed_call':'text'};
 }
 async function text(raw,event,{direct=false}={}){
  const e=envelope(raw,event);
  if(event.media?.length)throw Error('wrong_lane');
  if(direct){const a=await call(P+'ingest',e);if(a.committed!==true)throw Error('ack_missing');return a}
  await pump.offer(e);return {queued:true};
 }
 async function image(raw,event,binary,{direct=false}={}){
  const e=envelope(raw,event);
  if(event.media?.length!==1||event.media[0].kind!=='image'||!(binary?.data instanceof Uint8Array)||binary.data.length>MAX_FILE)throw Error('pilot_media_unsupported');
  const ref=await uploadImage(call,binary.data,binary.mimeType,'in');
  const media={...e,kind:'media',mediaRef:ref};
  if(direct){const a=await call(P+'ingest',media);if(a.committed!==true)throw Error('ack_missing');return a}
  await pump.offer(media);return {queued:true};
 }
 async function publishProfile(){
  const report=code=>{try{onDiagnostic(code)}catch{}};
  const safe=new Set(['account_mismatch','profile_contract','profile_not_verified','profile_invalid','media_origin_denied','media_invalid','media_not_ready','media_conflict','media_checksum','media_incomplete','storage_full','transport_timeout','response_auth_failed','scope_denied','remote_error','invalid_profile']);
  let stage='account';
  try{
   if(!verified())throw Error('account_mismatch');
   stage='provider';report('profile_provider_started');const p=await exactProfile(api,scope.threadId);if(!verified())throw Error('account_mismatch');
   stage='avatar';report('profile_avatar_started');const img=await downloadAvatar(p.avatar);if(!verified())throw Error('account_mismatch');
   stage='upload';report('profile_upload_started');const avatarRef=await uploadImage(call,img.bytes,img.mime,'in');
   stage='commit';report('profile_commit_started');const r=await call(P+'profile',{...scope,displayName:p.name,avatarRef});report(r?.committed===true?'profile_committed':'profile_ack_unexpected');return r;
  }catch(e){report('profile_failed stage='+stage+' reason='+(safe.has(e?.message)?e.message:'other'));throw e}
 }
 async function checkpoint(){return (await call(P+'checkpoint',scope)).checkpoint}
 async function completeWindow(from,through){const r=await call(P+'advance',{scope,from,through});if(r.checkpoint!==through)throw Error('checkpoint_conflict');gap=false;await report('connected')}
 return {matches,text,image,publishProfile,checkpoint,completeWindow,markGap,report,connected(){pump.wake();void report('recovering')},disconnected(){markGap('disconnected');void report('offline')},stats:()=>({...buffer.stats(),recoveryRequired:gap}),stop(){stopped=true;pump.stop()}};
}
// ONE live listener dispatch; existing Chat callback is unchanged for text and
// unselected messages. Selected image download is shared across both sinks.
// Chat authorization is still checked by original gateway; pilot only reads its scope.
export function createSharedIngress({pilot,chat,download,downloadPilot,normalize,api,maxMedia=4,onError=()=>{}}){
 let active=0,stopped=false;const pending=new Set(),inflight=new Map();
 const safeGap=reason=>{try{pilot.markGap(reason)}catch{}};
 const safe=async(fn)=>{try{return await fn()}catch{try{onError('chat_ingress')}catch{};return null}};
 async function doDispatch(raw,event,{history=false,downloadMedia=download,pilotWanted=true,chatWanted=true}={}){
  if(stopped)return {pilotOK:false};
  const selected=pilotWanted&&pilot.matches(raw);
  if(!event){if(selected)safeGap('unsupported');return {pilotOK:!selected}}
  if(!selected){try{if(chatWanted)await chat.normal(event,{history,raw,downloadMedia});return {pilotOK:true,chatOK:true}}catch{try{onError('chat_ingress')}catch{};return {pilotOK:true,chatOK:false}}}
  if(!event.media?.length){
   // Chat and pilot independent; a Chat error cannot cancel pilot.
   const [r,ch]=await Promise.allSettled([pilot.text(raw,event,{direct:history}),chatWanted?chat.normal(event,{history,raw,downloadMedia}):Promise.resolve(null)]);
   if(r.status!=='fulfilled')safeGap('text');if(ch.status!=='fulfilled'){try{onError('chat_text')}catch{}}return {pilotOK:r.status==='fulfilled',chatOK:ch.status==='fulfilled'};
  }
  if(event.media.length!==1||event.media[0].kind!=='image'){safeGap('media_unsupported');if(chatWanted)await chat.normal(event,{history,raw,downloadMedia});return {pilotOK:false}}
  if(active>=maxMedia){safeGap('media_backpressure');if(chatWanted)await chat.normal(event,{history,raw,downloadMedia});return {pilotOK:false}}
  active++;
  try{
   // Only one call to the existing provider downloader for this dispatch.
   // Chat may reject/skip its own destination; the pilot still has permission.
   let target=null,chatTargetOK=true;
   if(chatWanted){try{target=await chat.target(event)}catch{chatTargetOK=false;try{onError('chat_target')}catch{}}}
   const chatNeeds=target?.needed&&!target.existing;
   // Chat-authorized traffic uses its unchanged existing downloader. A
   // pilot-only event must use its separate bounded, origin-checked reader.
   const reader=chatNeeds?downloadMedia:downloadPilot;
   if(typeof reader!=='function'){safeGap('pilot_downloader_missing');return {pilotOK:false}}
   const bytes=await reader({api,media:event.media[0],raw});
   // Do not let pilot upload delays stall Chat's existing ingress completion.
   const chatTask=target?.needed&&!target.existing?chat.media(event,bytes).then(()=>true).catch(()=>false):Promise.resolve(true);
   const pilotTask=pilot.image(raw,event,bytes,{direct:history}).then(()=>true).catch(()=>{safeGap('media');return false});
   const [ok,chatOK]=await Promise.all([pilotTask,chatTask]);if(!chatOK){try{onError('chat_media')}catch{}}return {pilotOK:ok,chatOK:chatOK&&chatTargetOK};
  }catch{safeGap('media_download');return {pilotOK:false}}
  finally{active--}
 }
 async function dispatch(raw,event,opts={}){
  // Coalesce only identical selected live dispatches. History requires its
  // own durable ACK and cannot piggyback on a merely queued live delivery.
  if(opts.history||!pilot.matches(raw)||!event?.media?.length)return doDispatch(raw,event,opts);
  const k=JSON.stringify([raw.type,raw.threadId,event.messageId,event.eventAt,event.media[0].sourceUrl,event.text]);
  if(inflight.has(k))return inflight.get(k);
  if(inflight.size>=maxMedia)return doDispatch(raw,event,opts);
  const p=doDispatch(raw,event,opts).finally(()=>inflight.delete(k));inflight.set(k,p);return p;
 }
 const handler=raw=>{let event;try{event=normalize(raw)}catch{if(pilot.matches(raw))safeGap('normalize');return}
  const p=dispatch(raw,event).catch(()=>safeGap('dispatch'));pending.add(p);void p.finally(()=>pending.delete(p))};
 return {dispatch,handler,async idle(){await Promise.allSettled([...pending])},stop(){stopped=true}};
}
// Single history reader, owned by the existing Render process, for all sinks.
// No separate old_messages listener/scanner. Existing Chat recovery remains
// authoritative when pilot disabled. Timeouts poison this reader until a
// genuinely new listener/session is installed (late responses lack request ID).
export function createHistoryReader(listener,{timeoutMs=15000}={}){
 let busy=false,poisoned=false;
 async function page(type,cursor){
  if(poisoned)throw Error('history_session_reset_required');
  return new Promise((resolve,reject)=>{
   let done=false,timer;
   const finish=(e,v)=>{if(done)return;done=true;clearTimeout(timer);listener.off('old_messages',handler);if(e){poisoned=true;reject(e)}else resolve(v)};
   const handler=(rows,t)=>{if(Number(t)!==type)return;finish(Array.isArray(rows)?null:Error('invalid_history_page'),rows)};
   listener.on('old_messages',handler);timer=setTimeout(()=>finish(Error('history_timeout')),timeoutMs);
   try{listener.requestOldMessages(type,cursor)}catch(e){finish(e)}
  });
 }
 async function run({from,until,dispatch,normalize,match,types=[0,1],maxPages=40,maxScanned=2000,chatFrom=from,chatUntil=until,chatEnabled=true,chatMatch=()=>true}){
  if(busy||poisoned)return {complete:false,reason:'history_busy_or_poisoned'};
  if(!Number.isSafeInteger(from)||!Number.isSafeInteger(until)||until<=from||until-from>7*86400000||!Number.isSafeInteger(chatFrom)||!Number.isSafeInteger(chatUntil)||chatUntil<chatFrom||Math.max(until,chatUntil)-Math.min(from,chatFrom)>7*86400000)return {complete:false,reason:'invalid_window'};
  busy=true;let failures=0,completeUser=false,completeGroup=false,scanned=0;const seen=new Set();
  try{
   for(const type of types){
    const boundary=type===0?(chatEnabled?Math.min(from,chatFrom):from):chatFrom;
    let cursor=null,prior=Infinity;
    for(let i=0;i<maxPages;i++){
     const rows=await page(type,cursor);if(!rows.length)break; // empty not proof
     if(scanned+rows.length>maxScanned){failures++;break}
     scanned+=rows.length;let oldest=null,allBefore=true;
     for(const raw of rows){
      const at=millis(raw);if(at===null){failures++;allBefore=false;continue}
      if(at>=boundary)allBefore=false;
      const k=String(raw?.data?.msgId||raw?.data?.cliMsgId||'');
      if(!oldest||at<oldest.at)oldest={at,k};
      if(raw.type!==type){failures++;continue}if(raw.isSelf||at<boundary||at>Math.max(until,chatUntil))continue;
      const pilotWanted=type===0&&at>=from&&at<=until&&match(raw),chatWanted=chatEnabled&&at>=chatFrom&&at<=chatUntil&&chatMatch(raw);
      if(!pilotWanted&&!chatWanted)continue;
      if(!k){if(pilotWanted)failures++;continue}const key=JSON.stringify([type,String(raw.threadId),k]);if(seen.has(key))continue;seen.add(key);
      const r=await dispatch(raw,normalize(raw),{history:true,pilotWanted,chatWanted});
      if(pilotWanted&&!r?.pilotOK||chatWanted&&r?.chatOK===false)failures++;
     }
     if(allBefore&&oldest){if(type===0)completeUser=true;else completeGroup=true;break}
     if(!oldest?.k||oldest.k===cursor||oldest.at>=prior){failures++;break}
     prior=oldest.at;cursor=oldest.k;
    }
   }
  }catch{failures++}finally{busy=false}
  return {complete:completeUser&&failures===0,completeUser,completeGroup,failures,scanned};
 }
 return {run,stats:()=>({busy,poisoned})};
}
