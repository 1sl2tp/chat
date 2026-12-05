// Server-to-server candidate: HMAC over method, audience, path, nonce, time,
// key id and exact body; signed response bound to the same request nonce.
// No native app embeds these keys. TLS and fixed origins are mandatory.
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true}),hex=/^[a-f0-9]{64}$/,noncePattern=/^[a-f0-9]{32}$/,ident=/^[A-Za-z0-9_.:-]{1,128}$/;
const toHex=x=>Array.from(new Uint8Array(x),b=>b.toString(16).padStart(2,'0')).join('');
const fromHex=x=>Uint8Array.from(x.match(/../g),b=>parseInt(b,16));
const key=async secret=>{if(!hex.test(secret||''))throw Error('key_invalid');return crypto.subtle.importKey('raw',fromHex(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify'])};
const mac=async(secret,data)=>toHex(await crypto.subtle.sign('HMAC',await key(secret),enc.encode(JSON.stringify(data))));
const verify=async(secret,data,sig)=>hex.test(sig||'')&&await crypto.subtle.verify('HMAC',await key(secret),fromHex(sig),enc.encode(JSON.stringify(data)));
const hash=async body=>toHex(await crypto.subtle.digest('SHA-256',body));
const random=()=>toHex(crypto.getRandomValues(new Uint8Array(16)));
const H={'Cache-Control':'no-store','Content-Type':'application/json','X-Content-Type-Options':'nosniff'};
export const unsigned=(status=401)=>Response.json({error:'transport_denied'},{status,headers:H});
async function bounded(obj,max=65536){
 if(!obj.body||Number(obj.headers.get('content-length')||0)>max)throw Error('body_limit');
 const r=obj.body.getReader(),parts=[];let n=0;
 while(true){const {done,value}=await r.read();if(done)break;n+=value.length;if(n>max){await r.cancel();throw Error('body_limit')}parts.push(value)}
 const a=new Uint8Array(n);let off=0;for(const p of parts){a.set(p,off);off+=p.length}return a;
}
function urlPath(url){const u=new URL(url);if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw Error('invalid_url');return u.pathname}
const requestFields=(a,p,k,t,n,h)=>['RET2','request',a,'POST',p,k,t,n,h];
const responseFields=(a,p,k,t,n,status,h)=>['RET2','response',a,p,k,t,n,status,h];
export async function signedRequest({url,audience,keyId,secret,body,clock=Date.now,nonce=random(),signal}){
 const path=urlPath(url),ts=String(clock()),raw=enc.encode(JSON.stringify(body??{}));
 if(raw.length>65536||!ident.test(keyId)||!noncePattern.test(nonce))throw Error('invalid_request');
 const sig=await mac(secret,requestFields(audience,path,keyId,ts,nonce,await hash(raw)));
 const request=new Request(url,{method:'POST',headers:{...H,'X-Ret-Key':keyId,'X-Ret-Time':ts,'X-Ret-Nonce':nonce,'X-Ret-Signature':sig},body:raw,redirect:'manual',signal});
 return {request,context:{audience,path,keyId,secret,ts,nonce}};
}
export async function authenticate(req,{audience,origin,lookup,consume,clock=Date.now}){
 const u=new URL(req.url),path=urlPath(req.url);
 if(req.method!=='POST'||u.origin!==origin||req.headers.get('Content-Type')!=='application/json')throw Error('request_denied');
 const keyId=req.headers.get('X-Ret-Key'),ts=req.headers.get('X-Ret-Time'),nonce=req.headers.get('X-Ret-Nonce'),sig=req.headers.get('X-Ret-Signature');
 if(!ident.test(keyId||'')||!/^\d{1,16}$/.test(ts||'')||!noncePattern.test(nonce||'')||Math.abs(clock()-Number(ts))>60000)throw Error('request_denied');
 const entry=lookup(keyId);if(!entry)throw Error('request_denied');
 const raw=await bounded(req);
 if(!await verify(entry.secret,requestFields(audience,path,keyId,ts,nonce,await hash(raw)),sig))throw Error('request_denied');
 if(!await consume(keyId,nonce,Number(ts)+60001))throw Error('replay_denied');
 const body=JSON.parse(dec.decode(raw));if(!body||typeof body!=='object'||Array.isArray(body))throw Error('invalid_body');
 return {body,entry,context:{audience,path,keyId,secret:entry.secret,ts,nonce}};
}
export async function signedResponse(c,body,status=200){
 const raw=enc.encode(JSON.stringify(body));if(raw.length>262144)throw Error('response_limit');
 const sig=await mac(c.secret,responseFields(c.audience,c.path,c.keyId,c.ts,c.nonce,status,await hash(raw)));
 return new Response(raw,{status,headers:{...H,'X-Ret-Response':sig}});
}
export async function readSignedResponse(c,res){
 const raw=await bounded(res,262144);
 if(!await verify(c.secret,responseFields(c.audience,c.path,c.keyId,c.ts,c.nonce,res.status,await hash(raw)),res.headers.get('X-Ret-Response')))throw Error('response_auth_failed');
 const body=JSON.parse(dec.decode(raw));if(!res.ok)throw Error(typeof body.error==='string'?body.error:'remote_error');return body;
}
export function transportClient({origin,audience,keyId,secret,fetcher=fetch,clock=Date.now,timeoutMs=5000}){
 if(new URL(origin).origin!==origin||!origin.startsWith('https://')||!hex.test(secret||''))throw Error('invalid_transport_config');
 return async(path,body={},options={})=>{
  if(!/^\/ret\/v2\/[a-z-]+$/.test(path))throw Error('invalid_path');
  const controller=new AbortController(),outer=options.signal;let timer;
  const abort=()=>controller.abort();outer?.addEventListener('abort',abort,{once:true});if(outer?.aborted)abort();
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('transport_timeout'))},timeoutMs)});
  try{
   const operation=(async()=>{const {request,context}=await signedRequest({url:origin+path,audience,keyId,secret,body,clock,signal:controller.signal});return readSignedResponse(context,await fetcher(request))})();
   return await Promise.race([operation,timeout]);
  }finally{clearTimeout(timer);outer?.removeEventListener('abort',abort)}
 };
}
// Durable replay protection for cloud requests, one atomic insert per nonce.
// Expired records are cleaned in bounded chunks, no idle polling.
export function d1NonceStore(db,clock=Date.now){
 return async(k,n,expires)=>{
  const now=clock();
  const r=await db.batch([
   db.prepare('DELETE FROM ret_nonces WHERE rowid IN (SELECT rowid FROM ret_nonces WHERE expires_at<=? LIMIT 64)').bind(now),
   db.prepare('INSERT INTO ret_nonces(key_id,nonce,expires_at) VALUES(?,?,?) ON CONFLICT DO NOTHING RETURNING nonce').bind(k,n,expires)
  ]);return r[1].results.length===1;
 };
}
// Wake is a hint only. Restart clears this cache; durable command claim/dispatch
// prevents duplicate provider calls even if a wake is repeated after restart.
export function memoryNonceStore(clock=Date.now,cap=1024){
 const m=new Map();return async(k,n,e)=>{for(const [x,v] of m)if(v<=clock())m.delete(x);const x=k+':'+n;if(m.has(x)||m.size>=cap)return false;m.set(x,e);return true};
}
