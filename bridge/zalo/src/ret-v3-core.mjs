// Offline V3 candidate. Fixed private pilot scope. No cloud deployment.
export const CHUNK=24576,MAX_FILE=524288,MAX_OBJECTS=8,MAX_TOTAL=4194304;
const hex=/^[a-f0-9]{64}$/,mimes=new Set(['image/jpeg','image/png','image/webp']);
export const sha256=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),v=>v.toString(16).padStart(2,'0')).join('');
export function encode64(b){let s='';for(let i=0;i<b.length;i+=4096)s+=String.fromCharCode(...b.subarray(i,i+4096));return btoa(s)}
function decode64(s){if(typeof s!=='string'||s.length>32768||s.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(s))throw Error('media_invalid');const b=Uint8Array.from(atob(s),c=>c.charCodeAt(0));if(!b.length||b.length>CHUNK||encode64(b)!==s)throw Error('media_invalid');return b}
const magic=(b,m)=>m==='image/png'&&b.length>=33&&[137,80,78,71,13,10,26,10].every((v,i)=>b[i]===v)||m==='image/jpeg'&&b.length>=4&&b[0]===255&&b[1]===216&&b[2]===255&&b.at(-2)===255&&b.at(-1)===217||m==='image/webp'&&b.length>=12&&String.fromCharCode(...b.slice(0,4))==='RIFF'&&String.fromCharCode(...b.slice(8,12))==='WEBP';
export function mediaStore(db,c,{clock=Date.now}={}){
 const q=(s,...a)=>db.prepare(s).bind(...a),scope=[c.providerAccount,c.threadType,c.threadId,c.sourceId],where='provider_account=? AND thread_type=? AND thread_id=? AND source_id=?';
 async function args(b,role,write){
  if(!hex.test(b.ref||'')||!['in','out'].includes(b.direction))throw Error('media_invalid');
  if(write&&b.direction!==(role==='bridge'?'in':'out')||!write&&role==='bridge'&&b.direction!=='out')throw Error('scope_denied');
  if(!await q('SELECT 1 ok FROM ret_links WHERE '+where+' AND enabled=1 AND '+(b.direction==='out'?'can_send':'can_read')+'=1',...scope).first())throw Error('scope_denied');
  return [...scope,b.direction,b.ref];
 }
 const row=a=>q('SELECT id,byte_size,mime,state FROM ret_media WHERE '+where+' AND direction=? AND ref=?',...a).first();
 async function start(b,role){
  const a=await args(b,role,true),n=b.size,m=b.mime;
  if(!Number.isInteger(n)||n<1||n>MAX_FILE||!mimes.has(m))throw Error('media_invalid');
  await q("DELETE FROM ret_media WHERE "+where+" AND state='staging' AND created_at<?",...scope,clock()-900000).run();
  if(!await row(a))await q('INSERT INTO ret_media(id,provider_account,thread_type,thread_id,source_id,direction,ref,byte_size,mime,created_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM ret_media WHERE '+where+')<? AND (SELECT COALESCE(sum(byte_size),0) FROM ret_media WHERE '+where+')+?<=? ON CONFLICT DO NOTHING',crypto.randomUUID(),...a,n,m,clock(),...scope,MAX_OBJECTS,...scope,n,MAX_TOTAL).run();
  const r=await row(a);if(!r)throw Error('media_quota');if(r.byte_size!==n||r.mime!==m)throw Error('media_conflict');return {state:r.state,chunks:Math.ceil(n/CHUNK)};
 }
 async function chunk(b,role){
  const r=await row(await args(b,role,true));if(!r)throw Error('media_not_ready');const i=b.index;
  if(!Number.isInteger(i)||i<0||i>=Math.ceil(r.byte_size/CHUNK)||!hex.test(b.sha256||''))throw Error('media_invalid');
  const data=decode64(b.data);if(data.length!==Math.min(CHUNK,r.byte_size-i*CHUNK)||await sha256(data)!==b.sha256)throw Error('media_checksum');
  if(r.state==='staging')await q('INSERT INTO ret_media_chunks VALUES(?,?,?,?) ON CONFLICT DO NOTHING',r.id,i,b.data,b.sha256).run();
  const p=await q('SELECT data,sha256 FROM ret_media_chunks WHERE media_id=? AND chunk_index=?',r.id,i).first();
  if(!p||p.data!==b.data||p.sha256!==b.sha256)throw Error('media_conflict');return {accepted:true};
 }
 async function finish(b,role){
  const r=await row(await args(b,role,true));if(!r)throw Error('media_not_ready');
  if(r.state!=='ready'){
   const rows=(await q('SELECT chunk_index,data,sha256 FROM ret_media_chunks WHERE media_id=? ORDER BY chunk_index',r.id).all()).results;
   if(rows.length!==Math.ceil(r.byte_size/CHUNK))throw Error('media_incomplete');
   const bytes=new Uint8Array(r.byte_size);let off=0;
   for(let i=0;i<rows.length;i++){const p=decode64(rows[i].data);if(rows[i].chunk_index!==i||p.length!==Math.min(CHUNK,r.byte_size-off)||await sha256(p)!==rows[i].sha256)throw Error('media_checksum');bytes.set(p,off);off+=p.length}
   if(off!==bytes.length||await sha256(bytes)!==b.ref||!magic(bytes,r.mime))throw Error('media_checksum');
   await q("UPDATE ret_media SET state='ready' WHERE id=? AND state='staging'",r.id).run();
  }
  return {ready:true,sha256:b.ref,size:r.byte_size};
 }
 async function read(b,role){
  const r=await row(await args(b,role,false));if(r?.state!=='ready')throw Error('media_not_ready');
  if(b.index===undefined)return {size:r.byte_size,mime:r.mime,sha256:b.ref,chunks:Math.ceil(r.byte_size/CHUNK)};
  if(!Number.isInteger(b.index)||b.index<0||b.index>=Math.ceil(r.byte_size/CHUNK))throw Error('media_invalid');
  const p=await q('SELECT data,sha256 FROM ret_media_chunks WHERE media_id=? AND chunk_index=?',r.id,b.index).first();if(!p)throw Error('media_incomplete');return p;
 }
 async function requireReady(ref,direction){if(!hex.test(ref||''))throw Error('media_invalid');if((await row([...scope,direction,ref]))?.state!=='ready')throw Error('media_not_ready')}
 return {start,chunk,finish,read,requireReady};
}
const P='/ret/v2/';
export async function uploadImage(call,b,mime,direction){
 if(!(b instanceof Uint8Array)||b.length<1||b.length>MAX_FILE||!mimes.has(mime)||!magic(b,mime))throw Error('media_invalid');
 const ref=await sha256(b),a={ref,direction},s=await call(P+'media-start',{...a,size:b.length,mime});
 if(s.state!=='ready')for(let i=0;i<Math.ceil(b.length/CHUNK);i++){const p=b.slice(i*CHUNK,(i+1)*CHUNK);await call(P+'media-chunk',{...a,index:i,data:encode64(p),sha256:await sha256(p)})}
 const r=await call(P+'media-finish',a);if(r.ready!==true||r.sha256!==ref||r.size!==b.length)throw Error('media_invalid');return ref;
}
export async function readImage(call,ref,direction){
 const a={ref,direction},m=await call(P+'media-read',a);
 if(!Number.isInteger(m.size)||m.size<1||m.size>MAX_FILE||m.sha256!==ref||!mimes.has(m.mime)||m.chunks!==Math.ceil(m.size/CHUNK))throw Error('media_invalid');
 const b=new Uint8Array(m.size);let off=0;
 for(let i=0;i<m.chunks;i++){const r=await call(P+'media-read',{...a,index:i}),p=decode64(r.data);if(p.length!==Math.min(CHUNK,m.size-off)||await sha256(p)!==r.sha256)throw Error('media_checksum');b.set(p,off);off+=p.length}
 if(await sha256(b)!==ref||!magic(b,m.mime))throw Error('media_checksum');return {bytes:b,mime:m.mime};
}
export async function downloadZaloImage(url,{fetcher=fetch}={}){
 const u=new URL(url);if(u.protocol!=='https:'||u.username||u.password||u.port||!(u.hostname==='zadn.vn'||u.hostname.endsWith('.zadn.vn')))throw Error('media_origin_denied');
 const r=await fetcher(u.toString(),{redirect:'manual',signal:AbortSignal.timeout(10000)}),mime=(r.headers.get('content-type')||'').split(';')[0].toLowerCase();
 if(!r.ok||!mimes.has(mime)||!r.body||Number(r.headers.get('content-length')||0)>MAX_FILE)throw Error('media_invalid');
 const rd=r.body.getReader(),out=new Uint8Array(MAX_FILE);let n=0;
 try{while(true){const {done,value}=await rd.read();if(done)break;if(n+value.length>MAX_FILE){await rd.cancel();throw Error('media_invalid')}out.set(value,n);n+=value.length}}finally{rd.releaseLock()}
 const bytes=out.slice(0,n);if(!magic(bytes,mime))throw Error('media_invalid');return {bytes,mime};
}
const states=new Set(['unknown','connecting','connected','offline','recovering','auth_required','degraded']),latency=x=>Number.isInteger(x)&&x>=0&&x<=120000;
export function connectionMetrics({clock=Date.now}={}){
 let state='unknown',rttMs=null,failures=0,lastSuccess=null;
 return {state(s){if(!states.has(s))throw Error('invalid_health');state=s},success(ms){if(!latency(ms))return;rttMs=rttMs===null?ms:Math.round(rttMs*.75+ms*.25);lastSuccess=clock();failures=0},failure(){failures=Math.min(100,failures+1)},snapshot(){return {state,rttMs,failures,lastSuccess}}};
}
export function sanitizeReport(v){
 if(!states.has(v?.state)||!(v.rttMs===null||latency(v.rttMs))||!Number.isInteger(v.failures)||v.failures<0||v.failures>100||typeof v.recoveryRequired!=='boolean')throw Error('invalid_health');
 return {state:v.state,rttMs:v.rttMs,failures:v.failures,recoveryRequired:v.recoveryRequired};
}
export async function healthSnapshot(db,c,storage,{clock=Date.now}={}){
 const now=clock(),r=await storage.get('ret-health'),w=await storage.get('ret-wake-health'),retry=await storage.get('wake-retry');
 const rows=(await db.prepare("SELECT c.state,count(*) n,MIN(e.accepted_at) oldest FROM ret_commands c JOIN ret_events e ON e.seq=c.event_seq WHERE e.provider_account=? AND e.thread_type=? AND e.thread_id=? AND e.origin_source=? GROUP BY c.state").bind(c.providerAccount,c.threadType,c.threadId,c.sourceId).all()).results;
 const counts={pending:0,sending:0,sent:0,failed:0,uncertain:0};let oldest=null;
 for(const x of rows){counts[x.state]=x.n;if(['pending','sending','uncertain'].includes(x.state))oldest=oldest===null?x.oldest:Math.min(oldest,x.oldest)}
 const stale=!r||now-r.observedAt>120000;
 return {zalo:{state:stale?'unknown':r.state,lastReportedState:r?.state??'unknown',stale,observedAt:r?.observedAt??null},renderToCloud:{rttMs:r?.rttMs??null,failures:r?.failures??null,stale},cloudToRender:{lastWake:w??null,retryAttempts:retry?.n??0},recoveryRequired:r?.recoveryRequired??null,commands:counts,oldestPendingMs:oldest===null?null:Math.max(0,now-oldest)};
}
// Reuse the sole existing Zalo login and reconnect supervisor; no credentials.
export function attachSessionHealth({listener,expectedAccount,readAccount,recover,report,clock=Date.now}){
 let stopped=false,generation=0,active=null,state='unknown',gap=true,wanted=false,reportTail=Promise.resolve();
 const emit=()=>{const v={state,recoveryRequired:gap};reportTail=reportTail.then(()=>report(v)).catch(()=>{});return reportTail};
 const disconnected=()=>{if(stopped)return;generation++;wanted=false;state='offline';gap=true;void emit()};
 const authRequired=()=>{if(stopped)return;generation++;wanted=false;state='auth_required';gap=true;void emit()};
 const connected=()=>{
  if(stopped)return;if(String(readAccount())!==expectedAccount){authRequired();return}
  if(active){wanted=true;return active}
  const g=++generation;state='recovering';gap=true;void emit();
  active=(async()=>{try{const r=await recover(clock());if(!stopped&&g===generation){gap=r?.complete!==true;state=gap?'degraded':'connected'}}catch{if(!stopped&&g===generation){state='degraded';gap=true}}finally{active=null;if(!stopped&&g===generation)await emit();if(wanted&&!stopped){wanted=false;void connected()}}})();
  return active;
 };
 listener.on('connected',connected);listener.on('disconnected',disconnected);listener.on('closed',disconnected);
 return {connected,authRequired,snapshot:()=>({state,recoveryRequired:gap}),stop(){stopped=true;generation++;listener.off('connected',connected);listener.off('disconnected',disconnected);listener.off('closed',disconnected)}};
}
export function uncertainStore(db,c){
 const a=[c.providerAccount,c.threadType,c.threadId,c.sourceId],q=(s,...args)=>db.prepare(s).bind(...args),scope='e.provider_account=? AND e.thread_type=? AND e.thread_id=? AND e.origin_source=?';
 const list=async()=>(await q("SELECT e.seq,e.event_id,c.claim_id,c.dispatch_started,c.result_kind FROM ret_commands c JOIN ret_events e ON e.seq=c.event_seq WHERE "+scope+" AND c.state='uncertain' ORDER BY e.seq LIMIT 20",...a).all()).results;
 async function status(seq){if(!Number.isSafeInteger(seq)||seq<1)throw Error('invalid_id');const r=await q('SELECT c.state,c.attempts,c.result_kind,c.provider_message_id FROM ret_commands c JOIN ret_events e ON e.seq=c.event_seq WHERE '+scope+' AND e.seq=?',...a,seq).first();if(!r)throw Error('scope_denied');return r}
 async function confirm(b,cloud,p){
  if(c.verifiedCorrelation!==true)throw Error('correlation_not_supported');
  if(b?.proofKind!=='provider_client_id'||b.isSelf!==true||b.providerAccount!==c.providerAccount||b.threadType!==c.threadType||b.threadId!==c.threadId||!Number.isSafeInteger(b.seq)||!hex.test(b.correlationId||'')||!/^[A-Za-z0-9_.:-]{1,128}$/.test(b.providerMessageId||''))throw Error('invalid_proof');
  const r=await q('SELECT e.event_id,c.claim_id,c.state,c.dispatch_started,c.provider_message_id FROM ret_commands c JOIN ret_events e ON e.seq=c.event_seq WHERE '+scope+' AND e.seq=?',...a,b.seq).first();
  if(!r||r.event_id!==b.correlationId||r.claim_id!==b.claimId||r.dispatch_started!==1||!['uncertain','sent'].includes(r.state))throw Error('invalid_proof');
  if(r.state==='sent'){if(r.provider_message_id!==b.providerMessageId)throw Error('invalid_proof');return {state:'sent'}}
  return {state:await cloud.settle(p,{seq:b.seq,claimId:b.claimId,outcome:'sent',providerMessageId:b.providerMessageId})};
 }
 return {list,status,confirm};
}
