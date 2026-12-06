// Live Raven text only. Existing Chat listener, gateway and Zalo login are unchanged.
import {createHmac,timingSafeEqual} from 'node:crypto';
const ORIGIN='https://raven-compat.taphoa-4ab8161d.workers.dev',ID=/^[0-9]{1,32}$/,HEX=/^[a-f0-9]{64}$/;
const MSG=/^[A-Za-z0-9_.:-]{1,128}$/;
export function readRavenRelayConfig(env){
 if(env.RAVEN_D1_TEXT_ENABLED!=='yes'||env.RET_RENDER_ENABLED==='yes')return null;
 try{const x=JSON.parse(env.RET_RENDER_CONFIG||'null');if(!x||typeof x.providerAccount!=='string'||!ID.test(x.providerAccount)||typeof x.bridgeKey!=='string'||!HEX.test(x.bridgeKey))return null;return {providerAccount:x.providerAccount,key:x.bridgeKey};}catch{return null;}
}
export const credential=(c,lane)=>createHmac('sha256',Buffer.from(c.key,'hex')).update('raven-compat-v1:'+lane).digest('hex');
const equal=(a,b)=>typeof a==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function createRavenD1Relay({env,getApi,userType=0,groupType=1,logger=console,fetcher=fetch,clock=Date.now}){
 const c=readRavenRelayConfig(env);let stopped=false,targets=null,pending=0;
 const diag=code=>{try{logger.info?.('[raven-d1] '+code)}catch{}};
 const account=()=>{const x=getApi()?.getContext?.();return x?.uid??x?.userId??null};
 const verified=()=>!!c&&!stopped&&account()===c.providerAccount;
 const call=async(lane,data={})=>{
  if(!verified())throw Error('account_mismatch');
  const r=await fetcher(ORIGIN+'/raven/bridge/'+lane,{method:'POST',headers:{Authorization:'Bearer '+credential(c,'bridge'),'Content-Type':'application/json'},body:JSON.stringify({...data,providerAccount:c.providerAccount}),redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!r.ok)throw Error('bridge_denied');return r.json();
 };
 async function ready(){try{const x=await call('ready');const ok=x.ok===true&&x.text===true;diag(ok?'ready':'not_ready');return ok}catch{diag('not_ready');return false}}
 async function ingest(event,raw){
  if(!verified()||raw?.isSelf||![userType,groupType].includes(raw?.type)||event?.media?.length||!event?.text?.trim()||event.text.length>8000||typeof raw.threadId!=='string'||raw.threadId!==event.zaloId||!ID.test(event.zaloId)||typeof event.messageId!=='string'||!MSG.test(event.messageId))return false;
  const at=Date.parse(event.eventAt);if(!Number.isSafeInteger(at)||pending>=16){diag('ingress_not_queued');return false}
  pending++;try{const target=await call('target',{zaloId:event.zaloId});if(target.linked!==true)return false;const x=await call('ingest',{zaloId:event.zaloId,threadType:raw.type===groupType?'group':'user',messageId:event.messageId,text:event.text,at});return x.committed===true||x.ignored===true}catch{diag('ingress_unconfirmed');return false}finally{pending--}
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
   let job;try{job=(await call('claim')).job}catch{diag('claim_unavailable');break}
   if(!job)break;
   if(!/^rv-out-[A-Za-z0-9_-]{43}$/.test(job.id||'')||typeof job.claim!=='string'||!HEX.test(job.claim)||typeof job.zaloId!=='string'||!ID.test(job.zaloId)||typeof job.text!=='string'||!job.text.trim()||job.text.length>8000){diag('invalid_claim');break}
   let state='failed',providerMessageId;
   try{
    const type=await resolve(job.zaloId);
    if(!verified())throw Error('account_mismatch');
    state='uncertain';
    const x=await getApi().sendMessage({msg:job.text},job.zaloId,type);
    const id=x?.message?.msgId??x?.msgId;
    if(typeof id==='string'&&MSG.test(id)||typeof id==='number'&&Number.isSafeInteger(id)&&id>0){providerMessageId=String(id);state='sent'}
   }catch{diag(state==='uncertain'?'send_unconfirmed':'recipient_unavailable')}
   try{const r=await call('result',{id:job.id,claim:job.claim,state,...(providerMessageId?{providerMessageId}:{})});if(!r.committed){diag('result_unconfirmed');break}}catch{diag('result_unconfirmed');break}
   count++;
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
