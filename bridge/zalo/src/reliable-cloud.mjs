// Internal candidate. Principal MUST be constructed by a future verified HTTP
// adapter, never accepted from user JSON. No live endpoint or migration.
const id=v=>{if(typeof v!=='string'||!/^[A-Za-z0-9_.:-]{1,128}$/.test(v))throw Error('invalid_id');return v};
const ms=v=>{if(!Number.isSafeInteger(v)||v<0)throw Error('invalid_time');return v};
const types=new Set(['user','group']),inbound=new Set(['text','media','missed_call']),outbound=new Set(['send_text','send_media']);
const digest=async x=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(x))),b=>b.toString(16).padStart(2,'0')).join('');
const thread=e=>{const a=id(e.providerAccount),t=e.threadType,p=id(e.threadId);if(!types.has(t))throw Error('invalid_thread');return [a,t,p]};
const bridge=(p,a)=>{if(p?.role!=='bridge'||p.providerAccount!==a)throw Error('scope_denied')};
const source=p=>{if(p?.role!=='source')throw Error('scope_denied');return id(p.sourceId)};
export async function normalizeEvent(e,origin=null){
 const [providerAccount,threadType,threadId]=thread(e),kind=e.kind;
 if(!(origin===null?inbound:outbound).has(kind))throw Error('invalid_kind');
 const key=id(origin===null?e.providerMessageId:e.clientId),at=ms(e.occurredAt);
 const text=e.text??'';
 if(typeof text!=='string'||text.length>8000||((kind==='text'||kind==='send_text')&&!text.trim()))throw Error('invalid_text');
 const media=kind==='media'||kind==='send_media';
 if(media&&!/^[A-Za-z0-9_.:-]{1,128}$/.test(e.mediaRef||''))throw Error('invalid_media_ref');
 if(!media&&e.mediaRef!=null)throw Error('unexpected_media');
 // mediaRef is an opaque internal reference, never an arbitrary remote URL.
 const payload=JSON.stringify({text,...(media?{mediaRef:e.mediaRef}:{})});
 const eventId=await digest(JSON.stringify([providerAccount,threadType,threadId,origin,kind,key]));
 return {eventId,providerAccount,threadType,threadId,kind,origin,at,payload};
}
const visible='l.source_id=d.source_id AND l.provider_account=e.provider_account AND l.thread_type=e.thread_type AND l.thread_id=e.thread_id AND l.enabled=1 AND l.can_read=1';
export function reliableCloud(db,{clock=Date.now,restrictedScope=null}={}){
 const limitScope=restrictedScope?thread(restrictedScope):[null,null,null];
 const filter="(? IS NULL OR (e.provider_account=? AND e.thread_type=? AND e.thread_id=?))";
 const filterArgs=[limitScope[0],...limitScope];
 const q=(sql,...args)=>db.prepare(sql).bind(...args);
 async function append(principal,event,origin=null){
  const n=await normalizeEvent(event,origin);
  if(origin===null)bridge(principal,n.providerAccount);else if(source(principal)!==origin)throw Error('scope_denied');
  const perm=origin===null?'can_read=1':'source_id=? AND can_send=1';
  const args=[n.providerAccount,n.threadType,n.threadId,...(origin===null?[]:[origin])];
  const permitted='EXISTS(SELECT 1 FROM ret_links WHERE provider_account=? AND thread_type=? AND thread_id=? AND enabled=1 AND '+perm+')';
  const results=await db.batch([
   q('INSERT INTO ret_events(event_id,provider_account,thread_type,thread_id,kind,origin_source,occurred_at,payload,accepted_at) SELECT ?,?,?,?,?,?,?,?,? WHERE '+permitted+' ON CONFLICT(event_id) DO NOTHING RETURNING seq',n.eventId,n.providerAccount,n.threadType,n.threadId,n.kind,n.origin,n.at,n.payload,clock(),...args),
   q('SELECT seq,event_id,occurred_at,payload FROM ret_events WHERE event_id=? AND '+permitted,n.eventId,...args)
  ]);
  const row=results[1].results[0];
  if(!row)throw Error('scope_denied');
  if(row.payload!==n.payload||row.occurred_at!==n.at)throw Error('idempotency_conflict');
  // ACK only after batch commit including trigger-created deliveries/outbox.
  return {eventId:n.eventId,seq:row.seq,duplicate:results[0].results.length===0,committed:true};
 }
 async function poll(p,limit=20){
  const s=source(p);if(!Number.isInteger(limit)||limit<1||limit>50)throw Error('invalid_limit');
  return (await q('SELECT e.seq,e.event_id,e.provider_account,e.thread_type,e.thread_id,e.kind,e.occurred_at,e.payload FROM ret_deliveries d JOIN ret_events e ON e.seq=d.event_seq JOIN ret_links l ON '+visible+' WHERE d.source_id=? AND d.acked_at IS NULL AND '+filter+' ORDER BY e.seq LIMIT ?',s,...filterArgs,limit).all()).results;
 }
 async function ack(p,seq){
  const s=source(p);ms(seq);
  const row=await q('UPDATE ret_deliveries SET acked_at=? WHERE source_id=? AND event_seq=? AND acked_at IS NULL AND event_seq=(SELECT min(e.seq) FROM ret_deliveries d JOIN ret_events e ON e.seq=d.event_seq JOIN ret_links l ON '+visible+' WHERE d.source_id=? AND d.acked_at IS NULL AND '+filter+') RETURNING event_seq',clock(),s,seq,s,...filterArgs).first();
  if(row)return true;
  const prior=await q('SELECT d.acked_at FROM ret_deliveries d JOIN ret_events e ON e.seq=d.event_seq JOIN ret_links l ON '+visible+' WHERE d.source_id=? AND d.event_seq=? AND '+filter,s,seq,...filterArgs).first();
  if(prior?.acked_at!=null)return true;
  throw Error('ack_out_of_order_or_denied');
 }
 async function checkpoint(p,scope){
  const [a,t,i]=thread(scope);bridge(p,a);
  const r=await q('SELECT covered_through FROM ret_checkpoints WHERE provider_account=? AND thread_type=? AND thread_id=?',a,t,i).first();
  if(!r)throw Error('checkpoint_uninitialized');return r.covered_through;
 }
 async function advance(p,scope,from,through){
  const [a,t,i]=thread(scope);bridge(p,a);ms(from);ms(through);
  if(through<=from||through>clock()||through-from>7*86400000)throw Error('invalid_checkpoint');
  const r=await q('UPDATE ret_checkpoints SET covered_through=? WHERE provider_account=? AND thread_type=? AND thread_id=? AND covered_through=? AND EXISTS(SELECT 1 FROM ret_links WHERE provider_account=? AND thread_type=? AND thread_id=? AND enabled=1 AND can_read=1) RETURNING covered_through',through,a,t,i,from,a,t,i).first();
  if(!r)throw Error('checkpoint_conflict');return r.covered_through;
 }
 async function expire(p){
  const a=id(p?.providerAccount);bridge(p,a);
  return (await q("UPDATE ret_commands SET state='uncertain',result_kind='lease_expired' WHERE state='sending' AND lease_until<=? AND event_seq IN (SELECT e.seq FROM ret_events e WHERE e.provider_account=? AND "+filter+")",clock(),a,...filterArgs).run()).meta.changes;
 }
 async function claim(p){
  const a=id(p?.providerAccount);bridge(p,a);await expire(p);
  const now=clock(),claimId=crypto.randomUUID();
  const r=await q("UPDATE ret_commands SET state='sending',attempts=attempts+1,claim_id=?,lease_until=?,dispatch_started=0,result_kind=NULL WHERE event_seq=(SELECT c.event_seq FROM ret_commands c JOIN ret_events e ON e.seq=c.event_seq JOIN ret_links l ON l.source_id=e.origin_source AND l.provider_account=e.provider_account AND l.thread_type=e.thread_type AND l.thread_id=e.thread_id WHERE e.provider_account=? AND "+filter+" AND l.enabled=1 AND l.can_send=1 AND c.state='pending' AND c.due_at<=? AND c.attempts<5 AND NOT EXISTS(SELECT 1 FROM ret_commands earlier JOIN ret_events ee ON ee.seq=earlier.event_seq WHERE ee.provider_account=e.provider_account AND ee.thread_type=e.thread_type AND ee.thread_id=e.thread_id AND earlier.event_seq<c.event_seq AND earlier.state IN ('pending','sending','uncertain')) ORDER BY c.event_seq LIMIT 1) AND state='pending' RETURNING event_seq,claim_id,attempts,lease_until",claimId,now+30000,a,...filterArgs,now).first();
  if(!r)return null;
  const e=await q('SELECT seq,event_id,provider_account,thread_type,thread_id,kind,payload FROM ret_events WHERE seq=?',r.event_seq).first();
  return {...r,event:e};
 }
 async function beginDispatch(p,{seq,claimId}){
  const a=id(p?.providerAccount);bridge(p,a);ms(seq);id(claimId);
  const r=await q("UPDATE ret_commands SET dispatch_started=1 WHERE event_seq=? AND claim_id=? AND state='sending' AND dispatch_started=0 AND lease_until>? AND event_seq IN (SELECT e.seq FROM ret_events e JOIN ret_links l ON l.source_id=e.origin_source AND l.provider_account=e.provider_account AND l.thread_type=e.thread_type AND l.thread_id=e.thread_id WHERE e.provider_account=? AND "+filter+" AND l.enabled=1 AND l.can_send=1) RETURNING event_seq",seq,claimId,clock(),a,...filterArgs).first();
  return !!r;
 }
 async function settle(p,{seq,claimId,outcome,providerMessageId=null}){
  const a=id(p?.providerAccount);bridge(p,a);ms(seq);id(claimId);
  if(!['sent','unknown','rejected','not_dispatched'].includes(outcome))throw Error('invalid_outcome');
  if(outcome==='sent')id(providerMessageId);else if(providerMessageId!==null)throw Error('invalid_result');
  const now=clock();
  // Only proven pre-dispatch failure is retryable. Lease expiry/ambiguous POST
  // freezes this conversation; no automatic re-send. Late matching proof may settle it.
  const r=await q("UPDATE ret_commands SET state=CASE WHEN ?='sent' THEN 'sent' WHEN ?='unknown' THEN 'uncertain' WHEN ?='not_dispatched' AND attempts<5 THEN 'pending' ELSE 'failed' END, result_kind=?,provider_message_id=?,due_at=?+MIN(30000,1000*(1 << attempts)),lease_until=NULL WHERE event_seq=? AND claim_id=? AND ((?='not_dispatched' AND state='sending' AND dispatch_started=0) OR (?<>'not_dispatched' AND dispatch_started=1 AND (state='sending' OR (state='uncertain' AND ? IN ('sent','rejected'))))) AND event_seq IN (SELECT e.seq FROM ret_events e WHERE e.provider_account=? AND "+filter+") RETURNING state",outcome,outcome,outcome,outcome,providerMessageId,now,seq,claimId,outcome,outcome,outcome,a,...filterArgs).first();
  if(r)return r.state;
  const prev=await q('SELECT c.state,c.result_kind,c.provider_message_id FROM ret_commands c JOIN ret_events e ON e.seq=c.event_seq WHERE c.event_seq=? AND c.claim_id=? AND e.provider_account=? AND '+filter,seq,claimId,a,...filterArgs).first();
  if(prev?.result_kind===outcome&&prev.provider_message_id===providerMessageId)return prev.state;
  throw Error('claim_conflict');
 }
 return {ingest:(p,e)=>append(p,e),enqueue:(p,e)=>append(p,e,source(p)),poll,ack,checkpoint,advance,claim,beginDispatch,settle,expire};
}
