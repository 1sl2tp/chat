// Live Raven text only. Existing Chat listener, gateway and Zalo login are unchanged.
import {createHmac,timingSafeEqual,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {downloadInboundMedia} from './media-transfer.mjs';
const ORIGIN='https://raven-compat.taphoa-4ab8161d.workers.dev',ID=/^[0-9]{1,32}$/,HEX=/^[a-f0-9]{64}$/;
const MSG=/^[A-Za-z0-9_.:-]{1,128}$/;
const MAX=5*1024*1024;
export function canonicalRavenMime(value){const mime=String(value||'').split(';')[0].trim().toLowerCase();return ({'image/jpg':'image/jpeg','image/pjpeg':'image/jpeg','image/x-png':'image/png','audio/m4a':'audio/mp4','audio/x-m4a':'audio/mp4','audio/x-wav':'audio/wav','application/x-pdf':'application/pdf','video/x-m4v':'video/mp4'})[mime]||mime;}
const MIMES=new Map(Object.entries({'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','application/pdf':'pdf','text/plain':'txt','text/csv':'csv','application/msword':'doc','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx','application/vnd.ms-excel':'xls','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'xlsx','application/vnd.ms-powerpoint':'ppt','application/vnd.openxmlformats-officedocument.presentationml.presentation':'pptx','video/mp4':'mp4','audio/mp4':'m4a','audio/mpeg':'mp3','audio/ogg':'ogg','audio/wav':'wav','audio/aac':'aac','audio/webm':'webm'}));
export function readRavenRelayConfig(env){
 if(env.RAVEN_D1_TEXT_ENABLED!=='yes'||env.RET_RENDER_ENABLED==='yes')return null;
 try{const x=JSON.parse(env.RET_RENDER_CONFIG||'null');if(!x||typeof x.providerAccount!=='string'||!ID.test(x.providerAccount)||typeof x.bridgeKey!=='string'||!HEX.test(x.bridgeKey))return null;return {providerAccount:x.providerAccount,key:x.bridgeKey};}catch{return null;}
}
export const credential=(c,lane)=>createHmac('sha256',Buffer.from(c.key,'hex')).update('raven-compat-v1:'+lane).digest('hex');
const equal=(a,b)=>typeof a==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function createRavenD1Relay({env,getApi,userType=0,groupType=1,logger=console,fetcher=fetch,clock=Date.now,download=downloadInboundMedia}){
 const c=readRavenRelayConfig(env);let stopped=false,targets=null,pending=0;
 const diag=code=>{try{logger.info?.('[raven-d1] '+code)}catch{}};
 const account=()=>{const x=getApi()?.getContext?.();return x?.uid??x?.userId??null};
 const verified=()=>!!c&&!stopped&&account()===c.providerAccount;
 const call=async(lane,data={})=>{
  if(!verified())throw Error('account_mismatch');
  const r=await fetcher(ORIGIN+'/raven/bridge/'+lane,{method:'POST',headers:{Authorization:'Bearer '+credential(c,'bridge'),'Content-Type':'application/json','User-Agent':'Raven-Render-Bridge/1.0'},body:JSON.stringify({...data,providerAccount:c.providerAccount}),redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!r.ok)throw Error('bridge_denied');return r.json();
 };
 async function ready(){try{const x=await call('ready');const ok=x.ok===true&&x.text===true;diag(ok?'ready':'not_ready');return ok}catch{diag('not_ready');return false}}
 async function ingest(event,raw,{binary:sharedBinary=null}={}){
  if(!verified()||raw?.isSelf||![userType,groupType].includes(raw?.type)||typeof raw.threadId!=='string'||raw.threadId!==event.zaloId||!ID.test(event.zaloId)||typeof event.messageId!=='string'||!MSG.test(event.messageId))return false;
  const text=String(event.text||''),media=Array.isArray(event.media)?event.media:[];
  if(text.length>8000||!text.trim()&&!media.length||media.length>1)return false;
  const at=Date.parse(event.eventAt);if(!Number.isSafeInteger(at)||pending>=8){diag('ingress_not_queued');return false}
  pending++;let phase='target';
  try{
   const target=await call('target',{zaloId:event.zaloId});if(target.linked!==true)return false;
   const meta={providerAccount:c.providerAccount,zaloId:event.zaloId,threadType:raw.type===groupType?'group':'user',messageId:event.messageId,text,at};
   if(!media.length){const x=await call('ingest',meta);return x.committed===true||x.ignored===true}
   // Check linked contact before downloading any bytes, even on duplicate media.
   const asset=media[0];if(!asset||!['image','audio','file'].includes(asset.kind))return false;
   phase='download';
   const binary=sharedBinary??await download({api:getApi(),media:asset,maxBytes:MAX,fetchImpl:boundedZaloFetch});
   phase='validate';
   let mime=canonicalRavenMime(binary.mimeType);
   if(mime==='application/octet-stream'){const ext=String(binary.filename||'').split('.').pop().toLowerCase();mime=[...MIMES].find(([k,v])=>v===ext)?.[0]||mime;}
   if(!MIMES.has(mime)){diag('media_mime_unsupported');return false;}if(!binary.data?.length||binary.data.length>MAX||!verified())throw Error('invalid_media');
   phase='upload';
   const form=new FormData();form.set('meta',JSON.stringify(meta));form.set('file',new Blob([binary.data],{type:mime}),String(binary.filename||'media.'+MIMES.get(mime)));
   const r=await fetcher(ORIGIN+'/raven/bridge/media-ingest',{method:'POST',headers:{Authorization:'Bearer '+credential(c,'bridge'),'User-Agent':'Raven-Render-Bridge/1.0'},body:form,redirect:'error',signal:AbortSignal.timeout(30000)});
   if(!r.ok){diag('media_ingest_http_'+r.status);return false;}const x=await r.json();if(x.committed===true)diag('media_ingress_stored');return x.committed===true||x.ignored===true;
  }catch{diag(media.length?'media_ingress_unconfirmed_'+phase:'ingress_unconfirmed');return false}finally{pending--}
 }
 async function claimedMedia(job){
  const f=job.media;
  if(!f||typeof f.file_name!=='string'||!MIMES.has(f.mime)||f.mime.startsWith('audio/')||!Number.isSafeInteger(f.byte_size)||f.byte_size<1||f.byte_size>MAX||!HEX.test(f.sha256||''))throw Error('invalid_media_claim');
  const r=await fetcher(ORIGIN+'/raven/bridge/media-download',{method:'POST',headers:{Authorization:'Bearer '+credential(c,'bridge'),'Content-Type':'application/json','User-Agent':'Raven-Render-Bridge/1.0'},body:JSON.stringify({providerAccount:c.providerAccount,id:job.id,claim:job.claim}),redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!r.ok||String(r.headers.get('content-type')||'').split(';')[0]!==f.mime)throw Error('media_download_denied');
  const data=await boundedBytes(r,MAX);if(data.length!==f.byte_size||createHash('sha256').update(data).digest('hex')!==f.sha256)throw Error('media_integrity');
  const dir=await mkdtemp(join(tmpdir(),'raven-'));
  try{const name=(f.file_name.replace(/[\\/\x00-\x1f\x7f]/g,'_').replace(/^\.+/,'').replace(/\.[a-z0-9]{1,8}$/i,'').slice(0,120)||'media')+'.'+MIMES.get(f.mime),file=join(dir,name);await writeFile(file,data,{mode:0o600});return {dir,file};}
  catch(e){await rm(dir,{recursive:true,force:true});throw e;}
 }
 async function resolve(id){
  if(!verified())throw Error('account_mismatch');
  const a=getApi();
  if(!targets||clock()-targets.at>300000||!targets.users.has(id)&&!targets.groups.has(id)){
   const [friends,groups]=await Promise.all([a.getAllFriends(),a.getAllGroups()]);
   if(!Array.isArray(friends)||!groups?.gridVerMap||typeof groups.gridVerMap!=='object')throw Error('directory_unavailable');
   targets={at:clock(),users:new Set(friends.map(v=>v?.userId??v?.zalo_id).filter(v=>typeof v==='string'&&ID.test(v))),groups:new Set(Object.keys(groups.gridVerMap).filter(v=>ID.test(v)))};
  }
  const u=targets.users.has(id),g=targets.groups.has(id);
  if(u===g)throw Error('recipient_not_verified');return g?groupType:userType;
 }
 async function drain(){
  if(!verified())return 0;let count=0;
  for(let i=0;i<20&&verified();i++){
   let job;try{job=(await call('claim',{media:true})).job}catch{diag('claim_unavailable');break}
   if(!job)break;
   if(!/^rv-out-[A-Za-z0-9_-]{43}$/.test(job.id||'')||typeof job.claim!=='string'||!HEX.test(job.claim)||typeof job.zaloId!=='string'||!ID.test(job.zaloId)||typeof job.text!=='string'||(!job.text.trim()&&!job.media)||job.text.length>8000){diag('invalid_claim');break}
   let state='failed',providerMessageId,temp=null;
   try{
    const type=await resolve(job.zaloId);
    if(job.media)temp=await claimedMedia(job);
    if(!verified())throw Error('account_mismatch');
    state='uncertain';
    const x=await getApi().sendMessage(temp?{msg:job.text,attachments:[temp.file]}:{msg:job.text},job.zaloId,type);
    const id=temp?(x?.attachment?.[0]?.msgId??x?.msgId):x?.message?.msgId??x?.msgId;
    if(typeof id==='string'&&MSG.test(id)||typeof id==='number'&&Number.isSafeInteger(id)&&id>0){providerMessageId=String(id);state='sent'}
   }catch{diag(state==='uncertain'?'send_unconfirmed':'recipient_or_media_unavailable')}finally{if(temp)await rm(temp.dir,{recursive:true,force:true}).catch(()=>{});}
   try{const r=await call('result',{id:job.id,claim:job.claim,state,...(providerMessageId?{providerMessageId}:{})});if(!r.committed){diag('result_unconfirmed');break}}catch{diag('result_unconfirmed');break}
   count++;diag('delivery_'+state);
  }
  return count;
 }
 async function handleWake(req,res,run){
  const end=(status,body)=>{res.statusCode=status;res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');res.end(JSON.stringify(body))};
  if(req.method!=='POST')return end(405,{ok:false});
  if(!c||!equal(req.headers?.authorization,'Bearer '+credential(c,'wake')))return end(403,{ok:false});
  if(!verified())return end(503,{ok:false});
  // No new provider call until a durable D1 claim exists. Never retry a claimed send.
  void Promise.resolve().then(run).catch(()=>diag('drain_unavailable'));return end(202,{ok:true});
 }
 return {enabled:!!c,ready,ingest,drain,handleWake,stop(){stopped=true;targets=null;}};
}

// Bound media downloads from Zalo's known CDN domains. Never send Zalo
// session cookies to an unrelated host or forward them across redirects.
function safeZaloUrl(value){const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port||!['zadn.vn','zalo.me','zaloapp.com','zcdn.vn','zdn.vn'].some(x=>u.hostname===x||u.hostname.endsWith('.'+x)))throw Error('invalid_media_host');return u;}
async function boundedBytes(response,max){
 const declared=Number(response.headers.get('content-length')||0);if(declared>max||!response.body)throw Error('media_size');
 const r=response.body.getReader(),parts=[];let n=0;
 try{while(true){const {done,value}=await r.read();if(done)break;n+=value.length;if(n>max)throw Error('media_size');parts.push(Buffer.from(value));}}
 finally{await r.cancel().catch(()=>{});}
 if(!n)throw Error('media_empty');return Buffer.concat(parts,n);
}
async function boundedZaloFetch(url,options={}){
 let current=safeZaloUrl(url),headers=new Headers(options.headers);
 for(let i=0;i<4;i++){
  const r=await fetch(current,{method:'GET',headers,redirect:'manual',signal:AbortSignal.timeout(15000)});
  if([301,302,303,307,308].includes(r.status)){const next=safeZaloUrl(new URL(r.headers.get('location'),current));await r.body?.cancel();if(next.hostname!==current.hostname)headers.delete('cookie');current=next;continue;}
  if(!r.ok)return r;
  const data=await boundedBytes(r,MAX);return new Response(data,{status:r.status,headers:{'Content-Type':r.headers.get('content-type')||'application/octet-stream','Content-Length':String(data.length)}});
 }
 throw Error('media_redirect_limit');
}

// Recovery is local to the already-running Render process, not an external
// keep-alive. Atomic D1 claims remain the sole authority to send. No timer
// is allowed to overlap a previous pass or replay an uncertain delivery.
export function startRavenQueueRecovery({run,logger=console,intervalMs=10000,schedule=setTimeout,cancel=clearTimeout}={}){
 if(typeof run!=='function')throw Error('invalid_recovery_runner');
 let stopped=false,timer=null;
 const tick=async()=>{
  if(stopped)return;
  try{await run();}catch{try{logger.warn?.('[raven-d1] recovery_pass_failed');}catch{}}
  finally{if(!stopped){timer=schedule(tick,Math.max(10000,intervalMs));timer?.unref?.();}}
 };
 void tick();
 try{logger.info?.('[raven-d1] queue_recovery_enabled interval_ms='+Math.max(10000,intervalMs));}catch{}
 return ()=>{stopped=true;if(timer!==null)cancel(timer);};
}
