import test from 'node:test';
import assert from 'node:assert/strict';
import {createRavenD1Relay,credential,readRavenRelayConfig} from '../src/raven-d1-relay.mjs';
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
