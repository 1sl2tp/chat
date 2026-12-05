// Candidate integration boundary for server.mjs, not mounted in production.
// Install instead of (never alongside) bindIncomingMessageListener when
// enabled, before listener.start. No second Zalo client or outbound routes.
import {createPilotRelay,createSharedIngress,createHistoryReader} from './ret-render-shared.mjs';
import {downloadZaloImage} from './ret-v3-core.mjs';
export function bindSharedPilot({enabled=false,api,scope,readAccount,normalize,legacyBind,legacyHistoryArmed=false,chat,download,cloudOrigin,bridgeKey,fetcher,historyWindow=null,historyDownload=download,onHistoryResult=()=>{},clock=Date.now,onGap=()=>{},onDiagnostic=()=>{}}){
 if(!enabled)return {enabled:false,stop:legacyBind?.()||(()=>{})};
 const l=api?.listener;
 if(!l?.on||!l?.off||typeof l.listenerCount!=='function'||l.listenerCount('message')!==0||l.listenerCount('old_messages')!==0||legacyHistoryArmed)throw Error('exclusive_listener_required');
 if(String(readAccount())!==scope.providerAccount)throw Error('account_mismatch');
 const pilot=createPilotRelay({api,scope,readAccount,cloudOrigin,bridgeKey,fetcher,clock,onGap,onDiagnostic});
 const shared=createSharedIngress({pilot,chat,download,normalize,api,downloadPilot:async({media})=>{const r=await downloadZaloImage(media.sourceUrl,{fetcher});return {data:r.bytes,mimeType:r.mime}},onError:onGap});
 const reader=createHistoryReader(l);let stopped=false,history=null,generation=0;
 async function recover(){
  if(stopped)return {complete:false};if(history)return history;
  if(!historyWindow){pilot.markGap('history_not_approved');return {complete:false}}
  const g=generation;
  history=(async()=>{try{
   const until=clock();let from;try{from=await pilot.checkpoint()}catch{from=null}
   const w=await historyWindow({from,until});
   if(!w||w.approved!==true||l.listenerCount('old_messages')!==0||g!==generation)throw Error('history_not_exclusive');
   if(from===null&&w.chatEnabled===false)throw Error('checkpoint_unavailable');
   const r=await reader.run({from:from===null?w.chatFrom:Math.max(0,from-60000),until,chatFrom:w.chatFrom,chatUntil:w.chatUntil,types:w.types||[0,1],chatEnabled:w.chatEnabled!==false,chatMatch:w.chatMatch||(()=>true),maxPages:w.maxPages||40,maxScanned:w.maxScanned||2000,normalize,match:from===null?()=>false:pilot.matches,dispatch:(raw,event,o)=>shared.dispatch(raw,event,{...o,downloadMedia:historyDownload})});
   if(from!==null&&r.complete&&g===generation&&!stopped)await pilot.completeWindow(from,until);else pilot.markGap('history_incomplete');
   onHistoryResult(r);return r;
  }catch{pilot.markGap('history_failed');return {complete:false}}})().finally(()=>{history=null});
  return history;
 }
 const connected=()=>{if(stopped)return;pilot.connected()};
 const cipherReady=()=>{if(!stopped)void recover()};
 const disconnected=()=>{generation++;pilot.disconnected()};
 l.on('message',shared.handler);l.on('cipher_key',cipherReady);l.on('connected',connected);l.on('disconnected',disconnected);l.on('closed',disconnected);
 return {enabled:true,publishProfile:pilot.publishProfile,recover,stats:pilot.stats,stop(){stopped=true;generation++;l.off('message',shared.handler);l.off('cipher_key',cipherReady);l.off('connected',connected);l.off('disconnected',disconnected);l.off('closed',disconnected);shared.stop();pilot.stop()}};
}
