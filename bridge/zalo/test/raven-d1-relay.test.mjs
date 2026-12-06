import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,access} from 'node:fs/promises';
import {startRavenQueueRecovery,createRavenD1Relay,credential,readRavenRelayConfig} from '../src/raven-d1-relay.mjs';
const cfg={providerAccount:'123',bridgeKey:'a'.repeat(64)},env={RET_RENDER_CONFIG:JSON.stringify(cfg),RAVEN_D1_TEXT_ENABLED:'yes',RET_RENDER_ENABLED:'no'};
test('existing credentials, exact live directory routing, text ingestion and one claim per send',async()=>{
 const sent=[],calls=[];let jobs=[{id:'rv-out-'+'a'.repeat(43),claim:'b'.repeat(64),zaloId:'100',text:'user'},{id:'rv-out-'+'c'.repeat(43),claim:'d'.repeat(64),zaloId:'200',text:'group'},{id:'rv-out-'+'e'.repeat(43),claim:'f'.repeat(64),zaloId:'300',text:'unknown'}];
 const api={getContext:()=>({uid:'123'}),getAllFriends:async()=>[{userId:'100'}],getAllGroups:async()=>({gridVerMap:{'200':1}}),sendMessage:async(m,id,type)=>{sent.push([m.msg,id,type]);return {message:{msgId:'m-'+id}}}};
 const fetcher=async(url,init)=>{const lane=url.split('/').at(-1),x=JSON.parse(init.body);assert.equal(x.providerAccount,'123');assert.equal(init.headers.Authorization,'Bearer '+credential({key:cfg.bridgeKey},'bridge'));calls.push([lane,x]);return Response.json(lane==='ready'?{ok:true,text:true}:lane==='target'?{linked:x.zaloId==='100'}:lane==='claim'?{job:jobs.shift()||null}:{committed:true})};
 const relay=createRavenD1Relay({env,getApi:()=>api,fetcher,logger:{}});
 assert.equal(relay.enabled,true);assert.equal(await relay.ready(),true);
 const e={zaloId:'100',messageId:'in-1',text:'hi',eventAt:new Date().toISOString()};assert.equal(await relay.ingest(e,{threadId:'100',type:0}),true);assert.equal(await relay.ingest({...e,zaloId:'999'},{threadId:'999',type:0}),false);assert.equal(calls.filter(([lane])=>lane==='ingest').length,1);assert.equal(await relay.ingest({...e,media:[{}]},{threadId:'100',type:0}),false);assert.equal(await relay.ingest(e,{threadId:'100',type:0,isSelf:true}),false);
 assert.equal(await relay.drain(),3);assert.deepEqual(sent,[['user','100',0],['group','200',1]]);
 assert.deepEqual(calls.filter(x=>x[0]==='result').map(x=>x[1].state),['sent','sent','failed']);
 relay.stop();assert.equal(await relay.drain(),0);assert.equal(readRavenRelayConfig({...env,RET_RENDER_ENABLED:'yes'}),null);
});
test('uncertain provider result is not resent',async()=>{let n=0,j=0;const results=[];const api={getContext:()=>({uid:'123'}),getAllFriends:async()=>[{userId:'100'}],getAllGroups:async()=>({gridVerMap:{}}),sendMessage:async()=>{n++;throw Error('timeout')}};const r=createRavenD1Relay({env,getApi:()=>api,logger:{},fetcher:async(url,init)=>{const lane=url.split('/').at(-1);if(lane==='claim')return Response.json({job:j++?null:{id:'rv-out-'+'a'.repeat(43),claim:'b'.repeat(64),zaloId:'100',text:'test'}});results.push(JSON.parse(init.body));return Response.json({committed:true})}});assert.equal(await r.drain(),1);assert.equal(n,1);assert.equal(results[0].state,'uncertain')});

test('media >64KB downloads exactly once per claim, passes private temp path to Zalo and cleans up',async()=>{
 const data=Buffer.alloc(220000,7);data[0]=255;data[1]=216;data[2]=255;
 let n=0,temp;const seen=[];
 const media={id:'rv-'+'f'.repeat(64),file_name:'photo.jpg',mime:'image/jpeg',byte_size:data.length,sha256:createHash('sha256').update(data).digest('hex')};
 const job={id:'rv-out-'+'a'.repeat(43),claim:'b'.repeat(64),zaloId:'100',text:'',media};
 const api={getContext:()=>({uid:'123'}),getAllFriends:async()=>[{userId:'100'}],getAllGroups:async()=>({gridVerMap:{}}),sendMessage:async(m,id,type)=>{assert.equal(id,'100');assert.equal(type,0);temp=m.attachments[0];assert.deepEqual(await readFile(temp),data);return {attachment:[{msgId:'media-1'}]}}};
 const relay=createRavenD1Relay({env,getApi:()=>api,logger:{},fetcher:async(url,init)=>{
  const lane=url.split('/').at(-1);
  if(lane==='media-download'){const x=JSON.parse(init.body);assert.equal(x.claim,job.claim);return new Response(data,{headers:{'Content-Type':'image/jpeg'}})}
  if(lane==='claim'){assert.equal(JSON.parse(init.body).media,true);return Response.json({job:n++?null:job})}
  seen.push(JSON.parse(init.body));return Response.json({committed:true});
 }});
 assert.equal(await relay.drain(),1);assert.equal(seen[0].state,'sent');assert.equal(seen[0].providerMessageId,'media-1');await assert.rejects(access(temp));
});
test('incoming media checks link before private download and sends multipart bytes only to Raven',async()=>{
 const data=Buffer.alloc(220000,1);let downloaded=0,uploads=0;
 const relay=createRavenD1Relay({env,getApi:()=>({getContext:()=>({uid:'123'})}),logger:{},download:async()=>{downloaded++;return{data,filename:'photo.jpg',mimeType:'image/jpg'}},fetcher:async(url,init)=>{
  const lane=url.split('/').at(-1);if(lane==='target')return Response.json({linked:JSON.parse(init.body).zaloId==='100'});
  assert.equal(lane,'media-ingest');assert.equal(init.body.get('file').type,'image/jpeg');assert.equal(JSON.parse(init.body.get('meta')).zaloId,'100');assert.deepEqual(Buffer.from(await init.body.get('file').arrayBuffer()),data);uploads++;return Response.json({committed:true});
 }});
 const e={zaloId:'100',messageId:'in-media',text:'',eventAt:new Date().toISOString(),media:[{kind:'image',sourceUrl:'https://example.invalid/photo.jpg'}]};
 assert.equal(await relay.ingest({...e,zaloId:'999'},{threadId:'999',type:0}),false);assert.equal(downloaded,0);
 assert.equal(await relay.ingest(e,{threadId:'100',type:0}),true);assert.equal(downloaded,1);assert.equal(uploads,1);
});

test('local Raven recovery drains without a wake signal, waits for pass completion, and stops cleanly',async()=>{
 let passes=0,release,scheduled=[],canceled=[];
 const stop=startRavenQueueRecovery({run:()=>{passes++;return new Promise(resolve=>{release=resolve})},logger:{},schedule:(fn,ms)=>{const handle={fn,ms,unref(){}};scheduled.push(handle);return handle},cancel:h=>canceled.push(h)});
 assert.equal(passes,1);assert.equal(scheduled.length,0);
 release();await new Promise(setImmediate);assert.equal(scheduled.length,1);assert.equal(scheduled[0].ms,10000);
 const second=scheduled[0].fn();assert.equal(passes,2);assert.equal(scheduled.length,1);
 release();await second;assert.equal(scheduled.length,2);
 stop();assert.equal(canceled[0],scheduled[1]);await scheduled[1].fn();assert.equal(passes,2);
});

test('Raven reuses bytes already downloaded by Chat and never performs a second CDN request',async()=>{
 const data=Buffer.alloc(213206,1);let downloaded=0,uploads=0;
 const relay=createRavenD1Relay({env,getApi:()=>({getContext:()=>({uid:'123'})}),logger:{},download:async()=>{downloaded++;throw Error('unexpected download')},fetcher:async(url,init)=>{
  const lane=url.split('/').at(-1);if(lane==='target')return Response.json({linked:true});
  assert.equal(lane,'media-ingest');assert.equal(init.body.get('file').type,'image/jpeg');assert.deepEqual(Buffer.from(await init.body.get('file').arrayBuffer()),data);uploads++;return Response.json({committed:true});
 }});
 const e={zaloId:'100',messageId:'in-shared',text:'',eventAt:new Date().toISOString(),media:[{kind:'image',sourceUrl:'https://example.invalid/photo.jpg'}]};
 assert.equal(await relay.ingest(e,{threadId:'100',type:0},{binary:{data,filename:'photo.jpg',mimeType:'image/jpg'}}),true);assert.equal(downloaded,0);assert.equal(uploads,1);
});
