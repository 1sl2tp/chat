import {bindSharedPilot} from './ret-render-binding.mjs';
import {transportClient} from './ret-http-auth.mjs';
const ORIGIN='https://raven-source-readonly.taphoa-4ab8161d.workers.dev';
const id=/^[0-9]{1,32}$/,hex=/^[a-f0-9]{64}$/;
// Fixed, non-identifying diagnostics; never output request bodies, keys, URLs, IDs or exception text.
const reasons=new Set(['transport_timeout','response_auth_failed','scope_denied','request_denied','invalid_transport_config','body_limit','checkpoint_uninitialized','invalid_checkpoint','remote_error','account_mismatch']);
const reason=e=>reasons.has(e?.message)?e.message:'other';
const diag=(logger,code)=>{try{logger.info?.('[ret-pilot] '+code)}catch{}};
export function readPilotConfig(env){
 if(env.RET_RENDER_ENABLED!=='yes')return null;
 try{const c=JSON.parse(env.RET_RENDER_CONFIG||'null');
  if(!c||Object.keys(c).sort().join(',')!=='bridgeKey,providerAccount,threadId'||typeof c.providerAccount!=='string'||typeof c.threadId!=='string'||!id.test(c.providerAccount)||!id.test(c.threadId)||typeof c.bridgeKey!=='string'||!hex.test(c.bridgeKey)||env.RET_SHARED_HISTORY_APPROVED!=='yes')return null;
  return {scope:{providerAccount:c.providerAccount,threadType:'user',threadId:c.threadId},bridgeKey:c.bridgeKey,cloudOrigin:ORIGIN};
 }catch{return null}
}
export async function preflightRenderPilot(env,{fetcher=fetch,clock=Date.now,logger=console}={}){
 const c=readPilotConfig(env);if(!c){diag(logger,env.RET_RENDER_ENABLED!=='yes'?'preflight_disabled':env.RET_SHARED_HISTORY_APPROVED!=='yes'?'preflight_history_not_approved':'preflight_config_invalid');return false}
 let status='none',signed='unknown';
 const observed=async(...args)=>{const r=await fetcher(...args);status=Number.isInteger(r.status)&&r.status>=100&&r.status<=599?String(r.status):'unknown';signed=r.headers?.has('X-Ret-Response')?'yes':'no';return r};
 try{const call=transportClient({origin:c.cloudOrigin,audience:'ret-cloud-v2',keyId:'bridge',secret:c.bridgeKey,fetcher:observed,clock,timeoutMs:2000});const r=await call('/ret/v2/checkpoint',c.scope);const ok=Number.isSafeInteger(r.checkpoint)&&r.checkpoint>=0&&r.checkpoint<clock()&&clock()-r.checkpoint<7*86400000-60000;diag(logger,ok?'checkpoint_signed_ok':'checkpoint_value_invalid');return ok}catch(e){diag(logger,'checkpoint_failed reason='+reason(e)+' http='+status+' signature_header='+signed);return false}
}
// Called before the EXISTING listener.start. Failure falls back before starting
// a second listener or sending any pilot data. No new Zalo session.
export function prepareRenderPilot({env,api,normalize,chat,download,historyDownload,historySince,gateway,clock=Date.now,logger=console,fetcher=fetch}){
 const c=readPilotConfig(env);if(!c)return null;
 const readAccount=()=>{const x=api.getContext?.();return x?.uid??x?.userId??null};
 // IDs are opaque strings; never accept rounded JS numeric ids.
 const account=readAccount();if(account!==c.scope.providerAccount){diag(logger,typeof account!=='string'?'account_not_string':'account_mismatch');return null}
 const chatFrom=historySince&&gateway?Date.parse(historySince):null;
 if(chatFrom!==null&&(!Number.isSafeInteger(chatFrom)||chatFrom>=clock()||clock()-chatFrom>7*86400000)){diag(logger,'history_window_invalid');return null}
 let startupChat=chatFrom!==null;
 const historyWindow=async({from,until})=>{
  const wanted=startupChat;
  // Preserve the existing startup recovery scope; subsequent reconnects are
  // Raven-only. If a scan fails, do not silently treat Chat as recovered.
  const linked=wanted?new Set(await gateway.listLinkedZaloIds()):new Set();
  const start=wanted?chatFrom:from;
  if(start===null||until-start>7*86400000)return null;
  return {approved:true,chatEnabled:wanted,chatFrom:start,chatUntil:until,chatMatch:r=>linked.has(String(r.threadId)),types:wanted?[0,1]:[0],maxPages:wanted?160:40,maxScanned:wanted?8000:2000};
 };
 try{
  const b=bindSharedPilot({...c,enabled:true,api,readAccount,normalize,chat,download,historyDownload,historyWindow,onHistoryResult:r=>{if(r.completeUser&&r.completeGroup&&r.failures===0)startupChat=false},clock,fetcher,onDiagnostic:code=>diag(logger,code),onGap:()=>logger.warn?.('[ret-pilot] recovery required')});
  // Keep Chat startup recovery eligible on incomplete result; do not run a
  // second reader. Only retire its window when both types have coverage.
  diag(logger,'relay_bound');return b;
 }catch{diag(logger,'relay_binding_failed');logger.warn?.('[ret-pilot] inactive: prerequisite failed');return null}
}
