// E6 trusted host. One server RPC, no client proof or second writer.
import { PNG } from "npm:pngjs@7.0.0";
import { Buffer } from "node:buffer";
import jpeg from "npm:jpeg-js@0.4.4";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA=/^[0-9a-f]{64}$/;
const MAX=15728640;
const exact=(v,keys)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uuid=v=>typeof v==="string"&&UUID.test(v);
const int=(v,a,b)=>Number.isInteger(v)&&v>=a&&v<=b;
const dim=(w,h)=>int(w,1,4096)&&int(h,1,4096)&&w*h<=4000000;
const validImage=(v)=>uuid(v.id)&&int(v.size,1,MAX)&&["image/png","image/jpeg"].includes(v.mime)&&dim(v.width,v.height)&&typeof v.sha256==="string"&&SHA.test(v.sha256);
const bad=(status=400)=>{throw Object.assign(Error("media_request"),{status});};
const crcTable=Uint32Array.from({length:256},(_,i)=>{let c=i;for(let j=0;j<8;j++)c=(c&1)?0xedb88320^(c>>>1):c>>>1;return c>>>0});
function pngStructure(b){
 if([137,80,78,71,13,10,26,10].some((v,i)=>b[i]!==v))bad();
 const d=new DataView(b.buffer,b.byteOffset,b.byteLength);let at=8,count=0,w,h,seen=false;
 while(at<b.length){
  if(++count>4096||at+12>b.length)bad();const n=d.getUint32(at),end=at+12+n;
  if(end>b.length)bad();const type=String.fromCharCode(...b.subarray(at+4,at+8));
  let crc=0xffffffff;for(let i=at+4;i<end-4;i++)crc=crcTable[(crc^b[i])&255]^(crc>>>8);
  if(((crc^0xffffffff)>>>0)!==d.getUint32(end-4))bad();
  if(count===1){if(type!=="IHDR"||n!==13)bad();w=d.getUint32(at+8);h=d.getUint32(at+12);if(!dim(w,h))bad();}
  else if(type==="IHDR")bad();
  if(["acTL","fcTL","fdAT"].includes(type))bad();
  if(type==="IDAT")seen=true;
  if(type==="IEND"){if(n||!seen||end!==b.length)bad();return [w,h];}
  at=end;
 }bad();
}
function jpegStructure(b){
 if(b[0]!==255||b[1]!==216)bad();
 const d=new DataView(b.buffer,b.byteOffset,b.byteLength);let at=2,scan=false,seen=false,w,h,count=0;
 while(at<b.length){
  if(scan){at=b.indexOf(255,at);if(at<0)break;}else if(b[at]!==255)bad();
  while(at<b.length&&b[at]===255)at++;if(at>=b.length)break;
  const m=b[at++];if(scan&&(m===0||(m>=208&&m<=215)))continue;
  scan=false;if(++count>4096)bad();
  if(m===217){if(at!==b.length||!seen||!dim(w,h))bad();return [w,h];}
  if([0,1,216].includes(m)||(m>=208&&m<=215)||at+2>b.length)bad();
  const n=d.getUint16(at);if(n<2||at+n>b.length)bad();
  if([192,193,194].includes(m)){if(w!==undefined||n<8||b[at+2]!==8)bad();h=d.getUint16(at+3);w=d.getUint16(at+5);if(!dim(w,h))bad();}
  else if([195,197,198,199,201,202,203,205,206,207].includes(m))bad();
  if(m===218){if(!dim(w,h))bad();seen=true;scan=true;}
  at+=n;
 }bad();
}
export async function verifyImage(bytes,meta){
 if(!(bytes instanceof Uint8Array)||bytes.length!==meta.size||!validImage(meta))bad();
 const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");
 if(digest!==meta.sha256)bad();
 const [w,h]=meta.mime==="image/png"?pngStructure(bytes):jpegStructure(bytes);
 if(w!==meta.width||h!==meta.height)bad();
 try{
  const image=meta.mime==="image/png"?PNG.sync.read(Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength),{checkCRC:true}):jpeg.decode(bytes,{useTArray:true,tolerantDecoding:false,maxResolutionInMP:4,maxMemoryUsageInMB:96});
  if(image.width!==w||image.height!==h||image.data.length!==4*w*h)bad();
 }catch{bad();}
}
async function readBounded(res,limit,exactSize=false){
 const reader=res.body?.getReader();if(!reader)bad();
 const out=new Uint8Array(limit);let n=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;if(n+value.length>limit)bad();out.set(value,n);n+=value.length;}}
 finally{await reader.cancel().catch(()=>{});}
 if(exactSize&&n!==limit)bad();return out.subarray(0,n);
}
export function createHandler({base,service,origin,bucket="v21-media",rpcName="v21_media_owner_e6"}){
 if(!base||!service||!origin)throw Error("host config");
 const authHeaders={apikey:service,Authorization:"Bearer "+service};
 const fetchSafe=(url,init)=>fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(15000)});
 async function call(action,claims,room,client=null,extra={}){
  const r=await fetchSafe(base+"/rest/v1/rpc/"+rpcName,{method:"POST",headers:{...authHeaders,"Content-Type":"application/json"},body:JSON.stringify({p_action:action,p_verified_claims:claims,p_room:room,p_client_id:client,...extra})});
  if(!r.ok){if([400,401,403,404,409].includes(r.status))bad(403);bad(503);}
  return await r.json();
 }
 async function authorize(token){
  // Auth server must accept the ORIGINAL bearer before claims are read.
  const r=await fetchSafe(base+"/auth/v1/user",{headers:{apikey:service,Authorization:"Bearer "+token}});
  if(!r.ok)bad(r.status>=500?503:401);
  const user=await r.json();
  let claims;try{const s=token.split(".")[1].replaceAll("-","+").replaceAll("_","/");claims=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.from(atob(s),c=>c.charCodeAt(0))));}catch{bad(401);}
  if(!uuid(user.id)||claims.sub!==user.id||claims.role!=="authenticated"||claims.aal!=="aal2"||!uuid(claims.session_id)||!Number.isInteger(claims.exp)||claims.exp<=Date.now()/1000)bad(403);
  return claims;
 }
 return async req=>{
  const from=req.headers.get("Origin"),headers={"Content-Type":"application/json","Cache-Control":"no-store","Vary":"Origin","X-Content-Type-Options":"nosniff"};
  if(from===origin)Object.assign(headers,{"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Allow-Headers":"Authorization, Content-Type, apikey, x-client-info"});
  const reply=(status,body)=>new Response(JSON.stringify(body),{status,headers});
  try{
   if(from&&from!==origin)bad(403);
   const url=new URL(req.url),route=url.pathname.split("/").at(-1);
   if(url.search||!["prepare","finish"].includes(route))bad(404);
   if(req.method==="OPTIONS"&&from===origin)return reply(200,{ok:true});
   if(req.method!=="POST")bad(405);
   const auth=req.headers.get("Authorization")||"";
   if(auth.length>16391||!/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(auth))bad(401);
   if(req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase()!=="application/json")bad(415);
   const raw=new TextDecoder("utf-8",{fatal:true}).decode(await readBounded(req,65536));let body;try{body=JSON.parse(raw);}catch{bad();}
   // Canonical compact JSON is the wire contract. Reject duplicates,
   // ambiguous escaping, trailing text and noncanonical numbers.
   if(raw!==JSON.stringify(body))bad();
   if(!exact(body,route==="prepare"?["room","client_id","body","images"]:["room","client_id"])||!uuid(body.room)||typeof body.client_id!=="string"||!body.client_id.startsWith("0v:")||!uuid(body.client_id.slice(3)))bad();
   const {room,client_id:client}=body,claims=await authorize(auth.slice(7)),scope=await call("scope",claims,room);
   if(!uuid(scope.account))bad(403);
   if(route==="prepare"){
    if(typeof body.body!=="string"||[...body.body].length>8000||body.body.replace(/^ +| +$/g,"")!==body.body||!Array.isArray(body.images)||!int(body.images.length,1,8))bad();
    const seen=new Set(),manifest=body.images.map((v,i)=>{
     if(!exact(v,["id","sha256","size","mime","width","height"])||!validImage(v)||seen.has(v.id))bad();seen.add(v.id);
     return {id:v.id,kind:"image",storage_key:scope.account+"/"+room+"/"+v.id,mime_type:v.mime,size_bytes:v.size,content_hash:v.sha256,width_px:v.width,height_px:v.height,sort_index:i};
    });
    const reserved=await call("prepare",claims,room,client,{p_body:body.body,p_manifest:manifest});
    return reply(200,{ok:true,state:reserved.state,expires_at:reserved.expires_at,paths:manifest.map(v=>v.storage_key)});
   }
   const ticket=await call("read",claims,room,client);
   if(ticket.actor!==scope.account||ticket.room!==room||ticket.client_id!==client||!Array.isArray(ticket.manifest)||!int(ticket.manifest.length,1,8))bad(403);
   let proof=null;
   if(ticket.proof===null){
    proof=[];const seen=new Set();
    for(const [i,a] of ticket.manifest.entries()){
     const meta={id:a.id,sha256:a.content_hash,size:a.size_bytes,mime:a.mime_type,width:a.width_px,height:a.height_px},path=scope.account+"/"+room+"/"+a.id;
     if(!validImage(meta)||a.kind!=="image"||a.storage_key!==path||a.sort_index!==i||seen.has(a.id))bad(403);seen.add(a.id);
     const identity=await call("identity",claims,room,client,{p_path:path});
     if(!uuid(identity.object_id)||typeof identity.object_version!=="string"||["","pending"].includes(identity.object_version))bad(403);
     const res=await fetchSafe(base+"/storage/v1/object/authenticated/"+bucket+"/"+path,{headers:authHeaders});
     if(!res.ok)bad(res.status>=500?503:403);
     await verifyImage(await readBounded(res,meta.size,true),meta);
     const after=await call("identity",claims,room,client,{p_path:path});
     if(after.object_id!==identity.object_id||after.object_version!==identity.object_version)bad(403);
     proof.push({...identity,storage_key:path,content_hash:a.content_hash,size_bytes:a.size_bytes,mime_type:a.mime_type,width_px:a.width_px,height_px:a.height_px});
    }
   }
   // Reverify caller; the owner locks the ticket and atomically commits.
   const fresh=await authorize(auth.slice(7));
   const ack=await call("finish",fresh,room,client,{p_proof:proof});
   if(!ack?.message?.id||!Array.isArray(ack.media))bad(503);
   return reply(200,{ok:true,ack});
  }catch(e){const status=[400,401,403,404,405,415,503].includes(e?.status)?e.status:503;return reply(status,{ok:false,code:status===503?"media_unavailable":status===400?"media_invalid":"media_denied"});}
 };
}
