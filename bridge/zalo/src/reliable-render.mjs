// Portable Render-side candidate, no Zalo login or production listener wiring.
import {normalizeEvent} from './reliable-cloud.mjs';
const priority={text:0,missed_call:0,media:1};
export function reliableRender({send,clock=Date.now,random=Math.random,maxItems=128,maxBytes=262144,timeoutMs=5000}){
 if(typeof send!=='function'||!Number.isInteger(maxItems)||maxItems<1||!Number.isInteger(maxBytes)||maxBytes<1)throw Error('invalid_config');
 const queue=new Map();let bytes=0,active=null,gap=false;
 const size=e=>new TextEncoder().encode(JSON.stringify(e)).length;
 async function offer(e){
  const normalized=await normalizeEvent(e),id=normalized.eventId;
  const event={providerAccount:e.providerAccount,threadType:e.threadType,threadId:e.threadId,kind:e.kind,providerMessageId:e.providerMessageId,occurredAt:e.occurredAt,text:e.text??'',...(e.mediaRef?{mediaRef:e.mediaRef}:{})};
  const serial=JSON.stringify(event),previous=queue.get(id);
  if(previous){if(previous.serial!==serial)throw Error('idempotency_conflict');return id;}
  const n=size(event);
  if(queue.size>=maxItems||bytes+n>maxBytes){gap=true;throw Error('buffer_full_recovery_required');}
  queue.set(id,{id,event,serial,n,tries:0,due:clock()});bytes+=n;return id;
 }
 async function sendBounded(item){
  const abort=new AbortController();let timer;
  try{
   return await Promise.race([Promise.resolve().then(()=>send(item.event,{signal:abort.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{abort.abort();reject(Error('timeout'))},timeoutMs)})]);
  }finally{clearTimeout(timer)}
 }
 function flush(limit=16){
  if(active)return active;
  if(!Number.isInteger(limit)||limit<1||limit>32)throw Error('invalid_limit');
  active=(async()=>{
   let sent=0,failed=0;
   const ready=[...queue.values()].filter(x=>x.due<=clock()).sort((a,b)=>priority[a.event.kind]-priority[b.event.kind]).slice(0,limit);
   for(const x of ready){
    try{
     const ack=await sendBounded(x);
     if(ack?.committed!==true||ack.eventId!==x.id||!Number.isSafeInteger(ack.seq)||ack.seq<1)throw Error('invalid_ack');
     if(queue.delete(x.id)){bytes-=x.n;sent++}
    }catch{
     x.tries++;failed++;
     x.due=clock()+Math.floor(Math.min(30000,1000*2**Math.min(x.tries-1,5))*(0.8+0.2*random()));
    }
   }
   return {sent,failed,pending:queue.size,nextWakeAt:queue.size?Math.min(...[...queue.values()].map(x=>x.due)):null,recoveryRequired:gap};
  })().finally(()=>{active=null});
  return active;
 }
 return {offer,flush,stats:()=>({pending:queue.size,bytes,recoveryRequired:gap})};
}
// A checkpoint means a covered history interval, NOT the maximum observed
// event timestamp. Scanner must attest complete coverage and failures=0.
// Replay may overlap with previously committed events; stable IDs dedupe.
export async function recoverWindow({scope,readCheckpoint,scan,commit,advance,until,overlapMs=60000,maxEvents=1000}){
 const from=await readCheckpoint(scope);
 if(!Number.isSafeInteger(from)||!Number.isSafeInteger(until)||until<=from||until-from>7*86400000)throw Error('invalid_window');
 let count=0,complete=false;
 try{
  const result=await scan({scope,from:Math.max(0,from-overlapMs),until});
  if(!Array.isArray(result?.events)||result.events.length>maxEvents)throw Error('recovery_limit');
  for(const event of result.events){
   if(event.providerAccount!==scope.providerAccount||event.threadType!==scope.threadType||event.threadId!==scope.threadId||event.occurredAt>until||event.occurredAt<Math.max(0,from-overlapMs))throw Error('recovery_scope');
   const expected=await normalizeEvent(event),ack=await commit(event);
   if(ack?.committed!==true||ack.eventId!==expected.eventId||!Number.isSafeInteger(ack.seq)||ack.seq<1)throw Error('recovery_ack_missing');count++;
  }
  if(result.complete!==true||result.failures!==0)throw Error('history_incomplete');
  await advance(scope,from,until);complete=true;
 }catch{return {complete:false,committed:count,checkpoint:from,recoveryRequired:true}}
 return {complete,committed:count,checkpoint:until,recoveryRequired:false};
}
// A failure after calling provider is ambiguous, including response timeouts.
// Only explicit pre-dispatch failure from preparation can request retry.
export async function dispatchClaim({claim,prepare,beginDispatch,send,settle}){
 let ready;
 try{ready=await prepare(claim.event)}catch{return settle({seq:claim.event_seq,claimId:claim.claim_id,outcome:'not_dispatched'})}
 // Atomically consume the one-shot right immediately before crossing the Zalo boundary.
 // Lost authorization response fails closed; do not call Zalo without a confirmed right.
 if(!await beginDispatch({seq:claim.event_seq,claimId:claim.claim_id}))throw Error('dispatch_not_authorized');
 let outcome,providerMessageId=null;
 try{
  const result=await send(ready);
  if(typeof result?.providerMessageId==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(result.providerMessageId)){outcome='sent';providerMessageId=result.providerMessageId}else outcome='unknown';
 }catch{outcome='unknown'}
 // A lost settle response must never trigger another provider send. Cloud
 // lease expiry makes the claim uncertain; retry settlement only with proof.
 return settle({seq:claim.event_seq,claimId:claim.claim_id,outcome,providerMessageId});
}

// Caller starts this pump only while the process is live. No interval/polling:
// a timer exists only for queued work. Reconnect may call wake() but does not
// erase retry backoff. Process restart still requires history recovery.
export function createRetryPump({buffer,clock=Date.now,schedule=setTimeout,cancel=clearTimeout,onError=()=>{}}){
 let timer=null,at=null,running=false,stopped=false;
 const clear=()=>{if(timer!==null)cancel(timer);timer=null;at=null;};
 function arm(when){
  if(stopped||running||when===null)return;
  if(timer!==null&&at<=when)return;
  clear();at=when;timer=schedule(()=>{timer=null;at=null;void run()},Math.max(0,when-clock()));
  timer?.unref?.();
 }
 async function run(){
  if(stopped||running)return;
  running=true;
  try{
   const result=await buffer.flush();
   running=false;
   arm(result.nextWakeAt);
  }catch(e){
   running=false;onError(e);
   if(buffer.stats().pending)arm(clock()+30000);
  }
 }
 return {async offer(e){if(stopped)throw Error('pump_stopped');const id=await buffer.offer(e);arm(clock());return id},wake(){if(buffer.stats().pending)arm(clock())},stop(){stopped=true;clear()}};
}
