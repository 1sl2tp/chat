import http from 'node:http';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Zalo,ThreadType} from 'zca-js';
import {createLoginState,createRequestHandler} from './login-server-core.mjs';
import {startZaloLogin} from './login-runtime.mjs';
import {createSupabaseSessionStore} from './session-store.mjs';
import {createContactSync,syncApiContacts,syncApiGroups} from './contact-sync.mjs';
import {syncIncomingFriendRequests} from './friend-requests-sync.mjs';
import {createZaloFriendActionWorker} from './friend-action-worker.mjs';
import {createZaloFriendAcceptanceMonitor} from './friend-acceptance-monitor.mjs';
import {bindIncomingMessageListener,normalizeIncomingMessage} from './incoming-message.mjs';
import {prepareRenderPilot,preflightRenderPilot} from './ret-render-runtime.mjs';
import {createMessageGateway} from './message-gateway.mjs';
import {downloadInboundMedia,buildOutboundMessage} from './media-transfer.mjs';
import {createCoalescingRunner} from './bridge-core.mjs';
import {createRavenD1Relay,startRavenQueueRecovery} from './raven-d1-relay.mjs';
import {armZaloHistoryRecovery,downloadHistoricalMedia} from './history-recovery.mjs';

const port=Math.max(1,Number(process.env.PORT)||8787);
const qrPath=process.env.ZALO_QR_PATH||path.resolve(process.cwd(),'qr.png');
const accessToken=String(process.env.LOGIN_TOKEN||'').trim();
const supabaseUrl=String(process.env.SUPABASE_URL||'').trim();
const publishableKey=String(process.env.SUPABASE_PUBLISHABLE_KEY||'').trim();
const bridgeToken=String(process.env.ZALO_BRIDGE_TOKEN||'').trim();
const targetGroupName=String(process.env.ZALO_GROUP_FILTER||'').trim();
const recoverySince=String(process.env.ZALO_RECOVERY_SINCE||'').trim();
const signalTokenHash=bridgeToken?createHash('sha256').update(bridgeToken).digest('hex'):'';
const sessionStore=supabaseUrl&&publishableKey&&bridgeToken
  ?createSupabaseSessionStore({supabaseUrl,publishableKey,bridgeToken})
  :null;
const contactSync=supabaseUrl&&bridgeToken
  ?createContactSync({endpoint:`${supabaseUrl.replace(/\/$/,'')}/functions/v1/v21-zalo-contacts`,bridgeToken})
  :null;
const messageGateway=supabaseUrl&&bridgeToken
  ?createMessageGateway({endpoint:`${supabaseUrl.replace(/\/$/,'')}/functions/v1/v21-zalo-bridge`,bridgeToken})
  :null;
const state=createLoginState();
let api=null;
const ravenRelay=createRavenD1Relay({env:process.env,getApi:()=>api,userType:ThreadType.User,groupType:ThreadType.Group,logger:console});
const ravenOutbound=createCoalescingRunner(()=>ravenRelay.drain());
let stopRavenRecovery=()=>{};
let unbindIncoming=()=>{};
let readPilot=null;
let bridgeStatsTimer=0;
let friendSyncTimer=0;let friendSyncBusy=false;
let friendActionTimer=0;
let friendAcceptanceTimer=0;
let contactAliasTimer=0;let contactDirectoryBusy=false;
async function refreshContactDirectory(){
  if(contactDirectoryBusy||!api||!contactSync)return null;
  contactDirectoryBusy=true;
  try{
    const result=await syncApiContacts({api,sync:contactSync});
    console.log('[zalo-bridge] contact aliases synced',Number(result?.count)||0);
    return result;
  }catch(error){
    console.warn('[zalo-bridge] contact alias sync unavailable',String(error?.message||error));
    return null;
  }finally{contactDirectoryBusy=false;}
}

let runFriendActions=null;
async function refreshIncomingFriendRequests(){
 if(friendSyncBusy||!api||!contactSync||!bridgeToken)return;
 friendSyncBusy=true;
 try{
  const result=await syncIncomingFriendRequests({
   api,endpoint:`${supabaseUrl.replace(/\/$/,'')}/functions/v1/v21-zalo-contacts`,
   bridgeToken
  });
  console.log('[zalo-bridge] incoming friend requests verified',result.count);
 }catch(error){
  console.warn('[zalo-bridge] friend request inbox unavailable',String(error?.message||error));
 }finally{friendSyncBusy=false;}
}
const bridgeStats={outboundSent:0,inboundStored:0,inboundIgnored:0};
function flushBridgeStats(){
  const total=bridgeStats.outboundSent+bridgeStats.inboundStored+bridgeStats.inboundIgnored;
  if(!total)return;
  console.log('[zalo-bridge] summary',JSON.stringify({...bridgeStats}));
  bridgeStats.outboundSent=0;
  bridgeStats.inboundStored=0;
  bridgeStats.inboundIgnored=0;
}

async function sendOutboundRow(row){
  const media=Array.isArray(row?.media)?row.media.filter(Boolean):[];
  const kind=String(media[0]?.kind||'').toLowerCase();
  const threadType=String(row?.threadType||'user').toLowerCase()==='group'?ThreadType.Group:ThreadType.User;
  if(kind==='audio'){
    if(media.length!==1||String(row?.text||'').trim())throw new Error('mixed_audio_outbound_not_supported');
    const voiceUrl=String(media[0]?.signedUrl||'').trim();
    if(!/^https?:\/\//i.test(voiceUrl))throw new Error('invalid_signed_voice_url');
    return api.sendVoice({voiceUrl},row.zaloId,threadType);
  }
  if(media.some(asset=>String(asset?.kind||'').toLowerCase()==='audio'))throw new Error('mixed_audio_outbound_not_supported');
  const outgoing=await buildOutboundMessage(row);
  return api.sendMessage(outgoing,row.zaloId,threadType);
}

async function runOutboundPass(){
  if(!api||!messageGateway)return 0;
  const rows=await messageGateway.listOutbound(20);
  for(const row of rows){
    try{
      const sent=await sendOutboundRow(row);
      const zaloMessageId=sent?.message?.msgId??sent?.attachment?.[0]?.msgId??sent?.msgId??null;
      await messageGateway.markOutboundResult({
        deliveryId:row.deliveryId,
        ok:true,
        zaloMessageId,
      });
      bridgeStats.outboundSent+=1;
    }catch(error){
      const message=String(error?.message||error);
      try{
        await messageGateway.markOutboundResult({
          deliveryId:row.deliveryId,
          ok:false,
          error:message,
        });
      }catch(markError){
        console.warn('[zalo-bridge] outbound result failed',String(markError?.message||markError));
      }
      console.warn('[zalo-bridge] outbound failed',row.deliveryId,message);
    }
  }
  return rows.length;
}

const pollOutbound=createCoalescingRunner(runOutboundPass);

async function legacyInbound(event,options={}){
          if(!messageGateway)return;
          try{
            let bridged;
            if(Array.isArray(event?.media)&&event.media.length){
              // Ask canonical Chat ownership before downloading any Zalo binary.
              // Unlinked Zalo traffic must not consume Render/Supabase media bandwidth.
              const target=await messageGateway.mediaTarget(event);
              if(!target?.needed){
                bridgeStats.inboundIgnored+=1;
                return;
              }
              if(options.history&&target.existing)return;
              const binary=options.history?await options.downloadMedia({api,media:event.media[0],raw:options.raw}):await downloadInboundMedia({api,media:event.media[0]});
              if(!options.history&&options.onLiveMedia)try{options.onLiveMedia(binary)}catch{}
              bridged=await messageGateway.ingestMedia(event,binary);
            }else{
              bridged=await messageGateway.ingestText(event);
            }
            if(event.eventKind==='missed_call')console.info('[callback-01] ingress',bridged?.messageId?'accepted':'not_stored');
            if(bridged?.messageId)bridgeStats.inboundStored+=1;
            else bridgeStats.inboundIgnored+=1;
          }catch(error){
            if(event.eventKind==='missed_call')console.warn('[callback-01] ingress failed');
            console.warn('[zalo-bridge] inbound failed',String(error?.message||error));
            if(options.history)throw error;
          }

}
const sharedChat={normal:legacyInbound,target:event=>messageGateway?messageGateway.mediaTarget(event):null,media:async(event,binary)=>{
  if(!messageGateway)return;
  const bridged=await messageGateway.ingestMedia(event,binary);
  if(bridged?.messageId)bridgeStats.inboundStored+=1;else bridgeStats.inboundIgnored+=1;
}};

const handler=createRequestHandler({
  state,
  qrPath,
  accessToken,
  signalTokenHash,
  outboundNow:pollOutbound,
  listFriends:async()=>{
    if(!api||typeof api.getAllFriends!=='function')throw new Error('zalo_api_not_ready');
    return api.getAllFriends();
  },
});
const server=http.createServer((req,res)=>{
  Promise.resolve(new URL(req.url||'/', 'http://localhost').pathname==='/raven/outbound-now'?ravenRelay.handleWake(req,res,ravenOutbound):handler(req,res)).catch(error=>{
    console.error('[zalo-login] http error',error);
    if(!res.headersSent){res.statusCode=500;res.setHeader('Content-Type','application/json; charset=utf-8');}
    res.end(JSON.stringify({ok:false,error:'internal_error'}));
  });
});

server.listen(port,'0.0.0.0',()=>{
  console.log(`[zalo-login] web ready on :${port}`);
  if(!accessToken)console.warn('[zalo-login] LOGIN_TOKEN is empty; QR page is public');
  console.log(`[zalo-login] persistent session ${sessionStore?'enabled':'disabled'}`);
  console.log(`[zalo-login] contacts sync ${contactSync?'enabled':'disabled'}`);
  console.log(`[zalo-login] message bridge ${messageGateway?'enabled':'disabled'}`);
  void preflightRenderPilot(process.env).then(pilotReady=>startZaloLogin({
    ZaloClass:Zalo,state,qrPath,logger:console,sessionStore,
    beforeListenerStart:activeApi=>{
      api=activeApi;
      readPilot=pilotReady?prepareRenderPilot({env:process.env,api:activeApi,normalize:normalizeIncomingMessage,chat:sharedChat,download:downloadInboundMedia,historyDownload:args=>downloadHistoricalMedia({...args,download:downloadInboundMedia}),historySince:recoverySince,gateway:messageGateway}):null;
      if(readPilot){unbindIncoming=()=>readPilot.stop();return;}
      if(recoverySince&&messageGateway){
        armZaloHistoryRecovery({
          api:activeApi,gateway:messageGateway,since:recoverySince,logger:console,
        });
      }
    },
  }))
    .then(async result=>{
      api=result;
      if(!readPilot)unbindIncoming=bindIncomingMessageListener({
        api,
        logger:console,
        onMessage:async(event,raw)=>{
          if(!ravenRelay.enabled||!raw)return legacyInbound(event);
          const relay=binary=>{void ravenRelay.ingest(event,raw,{binary}).then(ok=>{if(ok)void ravenOutbound().catch(()=>{});}).catch(()=>{});};
          if(!event?.media?.length){const legacy=legacyInbound(event);relay(null);return legacy;}
          // Reuse exactly the bytes already downloaded by the working Chat
          // bridge; keep Chat's own target, upload and error handling intact.
          let forwarded=false;
          const legacy=legacyInbound(event,{onLiveMedia:binary=>{forwarded=true;relay(binary);}});
          // If the contact exists only in Raven, perform its own bounded download.
          void legacy.then(()=>{if(!forwarded)relay(null);}).catch(()=>{if(!forwarded)relay(null);});
          return legacy;
        },
      });
      console.log('[zalo-login] incoming message listener enabled');
      if(!readPilot&&ravenRelay.enabled){
        stopRavenRecovery();
        stopRavenRecovery=startRavenQueueRecovery({run:ravenOutbound,logger:console});
        void ravenRelay.ready();
      }
      if(readPilot)void readPilot.publishProfile().catch(()=>console.warn('[ret-pilot] profile unavailable'));
      if(!bridgeStatsTimer){
        bridgeStatsTimer=setInterval(flushBridgeStats,15*60_000);
        bridgeStatsTimer.unref?.();
      }
      if(contactSync){
        try{
          await refreshContactDirectory();
          if(targetGroupName){
            const groups=await syncApiGroups({api,sync:contactSync,filter:targetGroupName});
            console.log(`[zalo-login] group directory ${Number(groups?.total)||0}; target groups synced ${Number(groups?.matched)||0}: ${(groups?.names||[]).join(' | ')}`);
          }
        }catch(error){
          console.warn('[zalo-login] contacts sync failed',String(error?.message||error));
        }
      }
      // Only the authenticated bridge executes Admin-queued add-friend requests.
      // A claimed job is NEVER retried automatically if a Zalo POST timed out.
      if(contactSync&&bridgeToken){
        runFriendActions=createZaloFriendActionWorker({
          api,endpoint:`${supabaseUrl.replace(/\/$/,'')}/functions/v1/v21-zalo-contacts`,
          bridgeToken,logger:console,
        });
        void runFriendActions();
        friendActionTimer=setInterval(()=>void runFriendActions?.(),10_000);
        friendActionTimer.unref?.();
        const runAcceptMonitor=createZaloFriendAcceptanceMonitor({
          api,endpoint:`${supabaseUrl.replace(/\/$/,'')}/functions/v1/v21-zalo-contacts`,
          bridgeToken,logger:console,
          onConfirmed:()=>refreshContactDirectory(),
        });
        void runAcceptMonitor();
        friendAcceptanceTimer=setInterval(()=>void runAcceptMonitor(),2*60_000);
        friendAcceptanceTimer.unref?.();
      }
      // New Zalo friends and their personal aliases change between logins.
      // Sync both profiles and getAliasList regularly; failed alias reads keep
      // the last known nicknames instead of overwriting them with profiles.
      if(contactSync){
        contactAliasTimer=setInterval(()=>void refreshContactDirectory(),5*60_000);
        contactAliasTimer.unref?.();
      }
      // Use the same authenticated bridge connection; refresh the inbox on
      // startup and every 5 minutes. No Zalo accept/reject is performed here.
      void refreshIncomingFriendRequests();
      friendSyncTimer=setInterval(()=>void refreshIncomingFriendRequests(),5*60_000);
      friendSyncTimer.unref?.();
      if(messageGateway){
        void pollOutbound();
        void messageGateway.cleanupStorage()
          .then(result=>{if(result.deleted)console.log('[zalo-login] storage cleanup',result);})
          .catch(error=>console.warn('[zalo-login] storage cleanup failed',String(error?.message||error)));
        setInterval(()=>{
          void messageGateway.cleanupStorage()
            .then(result=>{if(result.deleted)console.log('[zalo-login] storage cleanup',result);})
            .catch(error=>console.warn('[zalo-login] storage cleanup failed',String(error?.message||error)));
        },6*60*60_000).unref();
        console.log('[zalo-login] outbound event signal enabled; startup catch-up only');
      }
    })
    .catch(()=>{});
});

const shutdown=()=>{
  flushBridgeStats();
  stopRavenRecovery();
  ravenRelay.stop();
  if(bridgeStatsTimer){clearInterval(bridgeStatsTimer);bridgeStatsTimer=0;}
  if(friendSyncTimer){clearInterval(friendSyncTimer);friendSyncTimer=0;}
  if(friendActionTimer){clearInterval(friendActionTimer);friendActionTimer=0;}
  if(friendAcceptanceTimer){clearInterval(friendAcceptanceTimer);friendAcceptanceTimer=0;}
  if(contactAliasTimer){clearInterval(contactAliasTimer);contactAliasTimer=0;}
  try{unbindIncoming();}catch{}
  try{api?.listener?.stop?.();}catch{}
  server.close(()=>process.exit(0));
  setTimeout(()=>process.exit(0),3000).unref();
};
process.on('SIGTERM',shutdown);
process.on('SIGINT',shutdown);
