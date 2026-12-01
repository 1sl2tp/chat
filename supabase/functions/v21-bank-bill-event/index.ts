import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {createClient} from "npm:@supabase/supabase-js@2.57.4";
import {BILL_READER_VERSION,buildBillVisionPrompt,normalizeVisionMemo} from "./bill-vision-reader.mjs";
import {RULE_VERSION,SYSTEM_PROMPT,validateVisionRead,readV4Fields,requiredAutoCollectEvidence,revalidateAuditedAccountRead,classifyBillRecognition,TEN_FIELD_BILL_GUIDANCE,BILL_LITERAL_MEMO_OCR_GUIDANCE,buildStoredBillTenFields,ACCOUNT_DIGIT_RECHECK_PROMPT,needsAccountDigitRecheck,resolveAccountDigitRecheck,sanitizeJournalRecipientFields,SMALL_TEXT_RECHECK_PROMPT,needsSmallTextRecheck,recoverSmallText} from "./bill-amount-rules.mjs";
import {previewBillSmsMatch,readIncomingAgribankSms} from "./bill-sms-preview.mjs";
import {previewBillAppMatch,previewBillReferenceMatch} from "./bill-app-preview.mjs";
import {compareBillTransferIdentity} from "./bill-transfer-identity.mjs";
import {eligibleForPrintedDateRescan} from "./bill-review-recheck.mjs";
import {recoverStoredNoClockBankCredit} from "./bill-no-clock-worker.mjs";
import {sendMissingClockCustomerReconciliation} from "./bill-no-clock-customer-notice.mjs";
import {requestParsedBillGemini,requestBillGemini,parseBillGeminiResponse,BILL_OCR_FALLBACK_MODEL,BILL_OCR_MAX_MODEL_REQUESTS,focusedReadBudget} from "./bill-gemini-failover.mjs";
import {accountImageParts,normalizeAccountRegion} from "./bill-account-crop.mjs";
import {inspectAccountCohort} from "./bill-account-diagnostic.mjs";
import {runAccountBenchmark} from "./bill-account-benchmark.mjs";
import {runFocusedTick} from "./bill-focused-tick.mjs";
import {vietnamBusinessDayStartUtc} from "./bill-vietnam-day.mjs";
import {isRetryableBillScanReason,describeBillDecision} from "./bill-decision-policy.mjs";

const db=createClient(Deno.env.get("SUPABASE_URL")||"",Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||"",{auth:{persistSession:false,autoRefreshToken:false}});
const response=(body:any,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
// BANK-362: publish the already-verified customer collection receipt immediately
// after financial RPC commit. The two-minute DB cron remains a safe fallback.
// A Chat outage cannot roll back or cause a second financial collection.
async function acknowledgePostedCollection(posted:any):Promise<void>{
 if(posted?.ok!==true||posted?.status!=="received"||
    !Number.isSafeInteger(Number(posted?.ledger_id))||Number(posted.ledger_id)<=0)return;
 try{
  // Service-role-only RPC revalidates receipt, bank credit, ledger, opt-in,
  // and deterministic Chat client_id; concurrent calls are advisory-locked.
  const {data,error}=await db.rpc("chat_bank_auto_collection_ack_drain",{p_limit:30});
  if(error||data?.ok!==true||data?.busy===true)
   console.warn("bank362_collection_ack_deferred");
 }catch(_error){
  // Never fail a verified money transaction to repair a Chat notification.
  console.warn("bank362_collection_ack_deferred");
 }
}

const HEX=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MIN_BYTES=100,MAX_BYTES=4000000;
const model="gemini-3.5-flash-lite";
const sha256=async(bytes:Uint8Array)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))).map(x=>x.toString(16).padStart(2,"0")).join("");
function amountInVnd(v:unknown):number|null{
 if(typeof v==="number")return Number.isSafeInteger(v)&&v>0&&v<1e12?v:null;
 if(typeof v==="string"&&/^\d{1,12}$/.test(v.trim())){
   const n=Number(v.trim());return Number.isSafeInteger(n)&&n>0&&n<1e12?n:null;
 }
 return null;
}
// Different JPEG/WebP crops of one transfer can have different SHA-256 hashes.
// Classify by already-CONSUMED bank notification or confirmed unique transfer
// reference; never create a second collection for the same bank transfer.
async function findAlreadyCollectedTransfer(
  customerId:string, amount:number, transferAt:string|null,
  reference:string|null, appMatch:any, fields:any={}
){
 const ref=String(reference||"").trim();
 const validRef=/^[A-Za-z0-9][A-Za-z0-9._-]{7,79}$/.test(ref);
 let previous:any=null;
 if(appMatch?.source==="agribank_plus_notification" &&
    appMatch?.status==="candidate_unique" &&
    Number.isSafeInteger(appMatch.notification_id)){
   const linked=await db.from("chat_bank_app_collection_links")
     .select("receipt_id").eq("notification_id",appMatch.notification_id).maybeSingle();
   if(linked.error)throw new Error("collection_duplicate_check_unavailable");
   if(linked.data?.receipt_id){
     const earlier=await db.from("chat_bank_bill_receipts")
       .select("id,customer_account_id,status,amount_vnd,transfer_at_vn,ledger_id")
       .eq("id",linked.data.receipt_id).maybeSingle();
     if(earlier.error||!earlier.data)throw new Error("collection_duplicate_link_unavailable");
     previous=earlier.data;
   }
 }
 if(!previous && validRef && transferAt){
   const scan=await db.from("chat_bank_bill_receipts")
     .select("id,customer_account_id,status,amount_vnd,transfer_at_vn,transfer_reference,sending_bank,raw_read,image_sha256,ledger_id")
     .eq("transfer_reference",ref).eq("amount_vnd",amount)
     .eq("status","received").limit(5);
   if(scan.error||!scan.data||scan.data.length>=5)
     throw new Error("collection_reference_check_unavailable");
   const tx=Date.parse(transferAt.replace(" ","T")+"+07:00");
   const times=scan.data.filter(x=>{
     const old=Date.parse(String(x.transfer_at_vn||"").replace(" ","T")+"+07:00");
     return Number.isFinite(tx)&&Number.isFinite(old)&&Math.abs(old-tx)<=5*60000
       &&compareBillTransferIdentity({...fields,amount_vnd:amount,transfer_at_vn:transferAt,
         transfer_reference:ref},x)==="same";
   });
   if(times.length>1)throw new Error("collection_reference_ambiguous");
   if(times.length===1)previous=times[0];
 }
 if(!previous)return null;
 if(previous.status!=="received"||!previous.ledger_id||previous.amount_vnd!==amount)
   throw new Error("collection_duplicate_inconsistent");
 return {
   receipt_id:previous.id,
   same_customer:previous.customer_account_id===customerId
 };
}
// BANK-214: reliable reference + same origin + business date identifies
// reuploaded/cropped bills; never infer duplicate from amount alone.
async function earlierMatchingReceipt(customerId:string,currentId:string,amount:number,fields:any,sentAt:string){
 const reference=String(fields?.transfer_reference||"").trim();
 if(!/^[A-Za-z0-9][A-Za-z0-9._-]{7,79}$/.test(reference)||!fields?.transfer_at_vn)return null;
 const {data,error}=await db.from("chat_bank_bill_receipts")
  .select("id,status,amount_vnd,transfer_at_vn,transfer_reference,sending_bank,raw_read,sent_at")
  .eq("customer_account_id",customerId).eq("amount_vnd",amount)
  .eq("transfer_reference",reference).neq("id",currentId)
  .in("status",["amount_read","review","received","historical_reference","duplicate"])
  .order("sent_at",{ascending:true}).limit(100);
 if(error||!data||data.length>=100)throw Error("transfer_reference_check_unavailable");
 const current={amount_vnd:amount,...fields};
 return data.find(x=>{
  const earlier=Date.parse(x.sent_at||""),nowSent=Date.parse(sentAt||"");
  return Number.isFinite(earlier)&&Number.isFinite(nowSent)
   &&(earlier<nowSent||(earlier===nowSent&&x.id<currentId))
   &&compareBillTransferIdentity(current,x)==="same";
 })||null;
}
async function finish(asset:string,change:Record<string,unknown>){
 const {error}=await db.from("chat_bank_bill_receipts").update({...change,scanned_at:new Date().toISOString(),scan_started_at:null}).eq("media_asset_id",asset).eq("status","scanning");
 if(error)throw new Error("receipt_save_failed");
}
// Visible scan feedback is PILOT-ONLY for test; never notify real customers.
// Uses existing collection-message opt-in enforcement, but never changes debt.
const TEST_ACCOUNT="8c4ac6ec-3178-4661-8696-04e345bf443e";
async function notifyTestScan(asset:string,customer:string,status:string,amount:number|null){
 if(customer!==TEST_ACCOUNT||!["amount_read","review","duplicate","non_bill"].includes(status))return false;
 const {data:receipt}=await db.from("chat_bank_bill_receipts")
   .select("customer_notified_at,ledger_id,status,amount_vnd,duplicate_of,customer_account_id").eq("media_asset_id",asset).maybeSingle();
 if(!receipt||receipt.customer_notified_at||receipt.ledger_id)return false;
 const canonicalStatus=String(receipt.status||"");
 if(!["amount_read","review","duplicate","non_bill"].includes(canonicalStatus))return false;
 const {data:media}=await db.from("v21_media_assets").select("conversation_id").eq("id",asset).maybeSingle();
 if(!media?.conversation_id)return false;
 const {data:conversation}=await db.from("v21_conversations")
   .select("member_a,member_b").eq("id",media.conversation_id).maybeSingle();
 if(!conversation)return false;
 const adminId=conversation.member_a===customer?conversation.member_b:
               conversation.member_b===customer?conversation.member_a:null;
 if(!adminId)return false;
 const {data:admin}=await db.from("v21_accounts").select("role,deleted_at,locked_at").eq("id",adminId).maybeSingle();
 if(admin?.role!=="admin"||admin.deleted_at||admin.locked_at)return false;
 const fmt=(n:number)=>n.toLocaleString("vi-VN")+"đ";
 const money=amountInVnd(amount??receipt.amount_vnd);
 let alreadyCollectedForCustomer=false;
 if(canonicalStatus==="duplicate"&&receipt.duplicate_of){
   const {data:original,error:originalError}=await db.from("chat_bank_bill_receipts")
     .select("status,ledger_id,customer_account_id").eq("id",receipt.duplicate_of).maybeSingle();
   if(originalError)return false;
   alreadyCollectedForCustomer=original?.status==="received"&&
     original?.ledger_id!=null&&original?.customer_account_id===customer;
 }
 const msg=canonicalStatus==="duplicate"
   ?(alreadyCollectedForCustomer
     ?"🔁 Giao dịch "+(money?fmt(money):"này")+" đã được ghi thu trước đó. Không thu thêm."
     :"🔁 Ảnh đã được gửi trước đó. Không ghi thu lần hai; kiểm tra ảnh gốc.")
   :canonicalStatus==="non_bill"
   ?"🖼️ AI không nhận diện đây là bill chuyển khoản thành công."+
    "\nKhông đọc số tiền, CHƯA GHI THU."
   :canonicalStatus==="amount_read"&&money
   ?"🔎 AI đọc số tiền: "+fmt(money)+
    "\nTrạng thái: Đã đọc ảnh · CHƯA GHI THU."+
    "\nChưa xác minh giao dịch."
   :"🔎 AI chưa đọc chắc chắn số tiền trong ảnh."+
    "\nTrạng thái: Cần kiểm tra · CHƯA GHI THU.";
 const {data:messageId,error}=await db.rpc("taphoa_chat_notify_customer",{
   p_customer_id:customer,p_sender_account_id:adminId,
   p_client_id:"taphoa:bill:amount:"+asset+":collection",p_body:msg
 });
 if(error||!messageId){console.warn("bill_amount_test_chat_feedback_skipped",String(error?.message||"opt_in_blocked").slice(0,80));return false;}
 await db.from("chat_bank_bill_receipts").update({customer_notified_at:new Date().toISOString()})
   .eq("media_asset_id",asset).is("customer_notified_at",null);
 return true;
}
Deno.serve(async req=>{
 if(req.method!=="POST")return response({error:"method_not_allowed"},405);
 const {data:cfgRaw,error:cfgError}=await db.rpc("chat_customer_summary_runtime_config");
 const cfg=Array.isArray(cfgRaw)?cfgRaw[0]:cfgRaw;
 if(cfgError||!cfg?.scan_key||req.headers.get("x-internal-dispatch-key")!==cfg.scan_key)return response({error:"not_authorized"},403);
 const body=await req.json().catch(()=>({}));
 if(body.action==="account_crop_diagnostic"){
   try{return response(await inspectAccountCohort({db,digest:sha256,signal:AbortSignal.timeout(40000)}));}
   catch{return response({error:"account_diagnostic_failed",ledger_written:false},502);}
 }
 if(body.action==="account_crop_benchmark"){
   try{return response(await runAccountBenchmark({db,key:Deno.env.get("GEMINI_API_KEY")||"",digest:sha256,signal:AbortSignal.timeout(45000)}));}
   catch{return response({error:"account_benchmark_failed",ledger_written:false},502);}
 }
 if(body.action==="focused_reread"){
   // Separate display-only path. Disabled by default, never falls into collection.
   try{return response(await runFocusedTick({db,key:Deno.env.get("GEMINI_API_KEY")||"",digest:sha256,signal:AbortSignal.timeout(45000)}));}
   catch{return response({error:"focused_reread_failed",ledger_written:false},502);}
 }
 const asset=String(body.asset_id||"").toLowerCase();
 const recheckBankCredit=body.recheck_bank_credit===true;
 const storedOnly=body.stored_only===true;
 const expectedNotice=body.notification_id;
 if(!HEX.test(asset))return response({error:"asset_id_invalid"},400);
 const {data:job,error:jobError}=await db.from("chat_bank_bill_receipts").select("id,status,reason,scanned_at,customer_account_id,sent_at,attempt_count").eq("media_asset_id",asset).maybeSingle();
 if(jobError||!job)return response({error:"not_queued"},404);
 // BANK-368: forward-only policy from the owner's 23/11/2026 instruction.
 // Never process an old customer's bill from this worker, even if a later
 // bank push or a delayed retry wakes it: no rescans, notifications, status
 // mutations, or financial postings. Compare immutable ORIGINAL send time.
 const forwardOnlyCutover=Date.parse("2026-11-23T09:58:11.000Z");
 const originalBillTime=Date.parse(String(job.sent_at||""));
 if(!Number.isFinite(originalBillTime)||originalBillTime<forwardOnlyCutover)
   return response({ok:true,existing:true,status:job.status,
     reason:"bank368_legacy_bill_untouched",ai_called:false,
     ledger_written:false,customer_notified:false},202);
 // BANK-RECONCILE-ROOT-01: strict cron wake, not a scan request.
 if(storedOnly){
  const noClock=job.status==="review"&&job.reason==="bill_printed_time_missing";
  if(!recheckBankCredit||!Number.isSafeInteger(expectedNotice)||
     !(noClock||job.status==="amount_read"))
   return response({ok:true,status:job.status,ai_called:false,ledger_written:false},202);
  const {data:r,error:readError}=await db.from("chat_bank_bill_receipts")
   .select("status,reason,ledger_id,amount_vnd,transfer_at_vn,sent_at,raw_read")
   .eq("id",job.id).maybeSingle();
  const {data:n,error:noticeError}=await db.from("taphoa_agribank_notifications")
   .select("id,amount_vnd,transfer_at,package_name,status,is_own_transfer,bank_credit_account")
   .eq("id",expectedNotice).maybeSingle();
  const bankMs=Date.parse(n?.transfer_at||"");
  const sentMs=Date.parse(r?.sent_at||"");
  const vnDay=ms=>Number.isFinite(ms)?new Date(ms+7*3600000).toISOString().slice(0,10):"";
  const today=vnDay(Date.now());
  const imageMs=Date.parse(String(r?.transfer_at_vn||"").replace(" ","T")+"+07:00");
  if(readError||noticeError||!r||!n||r.status!==job.status||r.reason!==job.reason||
     r.ledger_id!==null||n.package_name!=="com.vnpay.Agribank3g"||
     n.status!=="credit_candidate"||n.is_own_transfer!==false||
     n.bank_credit_account!=="2901181999999"||n.amount_vnd!==r.amount_vnd||
     vnDay(bankMs)!==today||vnDay(sentMs)!==today||bankMs>Date.now()||sentMs>Date.now()||
     (noClock?!(r.transfer_at_vn===null&&r.raw_read?.transfer_date_vn===today&&
        sentMs>=bankMs&&sentMs-bankMs<=120000):
        !(vnDay(imageMs)===today&&Math.abs(imageMs-bankMs)<=60000)))
   return response({ok:true,status:job.status,reason:"stored_recheck_evidence_unavailable",ai_called:false,ledger_written:false},202);
 }
 // BANK-364: only re-evaluate already saved OCR when the official bank
 // event arrives. No new image download or inferred printed OCR clock.
 if(recheckBankCredit&&job.status==="review"&&job.reason==="bill_printed_time_missing"){
  const recovery=await recoverStoredNoClockBankCredit(db,asset,storedOnly?expectedNotice:null);
  if(recovery?.handled){
   if(recovery.posted)await acknowledgePostedCollection(recovery.posted);
   const {posted,...safe}=recovery;
   return response({ok:true,...safe},recovery.status==="received"?200:202);
  }
  // Cron retries must not emit a new customer prompt or call Gemini.
  if(storedOnly)return response({ok:true,status:"review",ai_called:false,ledger_written:false},202);
  // A bank-side wake can leave previously verified OCR in review.
  await sendMissingClockCustomerReconciliation(db,asset);
 }
 // BANK-291: a NEW verified bank event may arrive after AI scanned an
 // otherwise clear Techcombank receipt whose literal comma date was rejected.
 // Permit just one additional pixel OCR read, only on independent bank
 // amount/minute/account/EXACT memo proof. This never posts money by itself.
 let retryPrintedDate=false;
 if(recheckBankCredit&&job.status==="review"&&job.reason==="bill_printed_datetime_conflict"){
  try{
   const {data:r,error:readError}=await db.from("chat_bank_bill_receipts")
     .select("id,raw_read,ledger_id,amount_vnd,receiving_name,receiving_bank,receiving_account,transfer_reference,transfer_at_vn,sent_at,sending_bank")
     .eq("media_asset_id",asset).eq("status","review").maybeSingle();
   if(!readError&&r&&eligibleForPrintedDateRescan(job,r)){
    const transferMs=Date.parse(String(r.transfer_at_vn).replace(" ","T")+"+07:00");
    const lo=new Date(transferMs-5*60000),hi=new Date(transferMs+5*60000);
    const vn=x=>new Date(x.getTime()+7*3600000).toISOString().slice(0,19).replace("T"," ");
    const [credits,others]=await Promise.all([
     db.from("taphoa_agribank_notifications")
       .select("id,package_name,posted_at,status,amount_vnd,body,is_own_transfer")
       .eq("package_name","com.vnpay.Agribank3g").eq("status","credit_candidate")
       .eq("is_own_transfer",false).eq("bank_credit_account","2901181999999")
       .eq("amount_vnd",r.amount_vnd)
       .gte("transfer_at",lo.toISOString()).lte("transfer_at",hi.toISOString()).limit(100),
     db.from("chat_bank_bill_receipts")
       .select("media_asset_id,status,amount_vnd,transfer_at_vn,transfer_reference,sending_bank,image_sha256,raw_read,sent_at")
       .eq("amount_vnd",r.amount_vnd).neq("media_asset_id",asset)
       .gte("transfer_at_vn",vn(lo)).lte("transfer_at_vn",vn(hi)).limit(100)
    ]);
    if(!credits.error&&!others.error&&credits.data&&others.data&&
       credits.data.length<100&&others.data.length<100){
     const candidate={
      media_asset_id:asset,status:"amount_read",amount_vnd:r.amount_vnd,
      sent_at:r.sent_at,receiving_name:r.receiving_name,
      receiving_bank:r.receiving_bank,receiving_account:r.receiving_account,
      receiving_account_last5:r.raw_read?.recipient_account_last5,
      sending_bank:r.sending_bank,transfer_at_vn:r.transfer_at_vn,
      transfer_reference:r.transfer_reference,
      transfer_content:r.raw_read?.transfer_content,
      transaction_nature:r.raw_read?.transaction_nature,
      requires_bank_memo:true,ocr_date_normalization_corrected:true
     };
     const match=previewBillAppMatch(candidate,credits.data,others.data);
     if(match?.status==="candidate_unique"&&Number.isSafeInteger(match.notification_id)){
      const [manual,auto]=await Promise.all([
       db.from("chat_bank_manual_collections").select("notification_id")
         .eq("notification_id",match.notification_id).limit(1),
       db.from("chat_bank_app_collection_links").select("notification_id")
         .eq("notification_id",match.notification_id).limit(1)
      ]);
      if(!manual.error&&!auto.error&&!manual.data?.length&&!auto.data?.length)
       retryPrintedDate=true;
     }
    }
   }
  }catch(_e){console.warn("bank291_review_rescan_check_unavailable");}
 }
 // BANK-348: bounded ORIGINAL OCR-literal recovery. The third bank-backed
 // pixel scan has already saved the exact text ("13 Th11, 2026"), which the
 // former strict parser could not accept. Re-parse that IMMUTABLE image text
 // with the corrected deterministic parser, without a fourth Gemini request.
 // Both the bank proof and financial SQL RPC remain compulsory.
 if(recheckBankCredit&&job.status==="review"&&
    job.reason==="bill_printed_datetime_conflict"&&job.attempt_count===3){
  try{
   const {data:r,error:readError}=await db.from("chat_bank_bill_receipts")
     .select("id,media_asset_id,raw_read,ledger_id,amount_vnd,receiving_name,receiving_bank,receiving_account,sending_bank,transfer_reference,transfer_at_vn,sent_at")
     .eq("media_asset_id",asset).eq("status","review").eq("attempt_count",3).maybeSingle();
   const stored=r?.raw_read||{};
   const literal=String(stored.transfer_date_printed_raw_vn||"").trim();
   if(!readError&&r&&r.ledger_id===null&&
      stored.rule_version==="bank_bill_amount_v5_20261110"&&
      stored.image_type==="successful_transfer_receipt"&&
      stored.transaction_selection==="single_detail"&&
      stored.transaction_nature==="transfer"&&
      stored.transfer_success_visible===true&&stored.amount_clear===true&&
      stored.printed_date_invalid===true&&
      stored.time_date_conflict!==true&&stored.clock_text_conflict!==true&&
      stored.ocr_iso_date_conflict!==true&&
      r.receiving_account==="2901181999999"&&r.receiving_bank==="AGRIBANK"&&
      r.receiving_name==="BUI XUAN TUNG"&&
      Number.isSafeInteger(r.amount_vnd)&&r.amount_vnd>0&&
      literal.length>=8&&literal.length<=64){
     const normalized=readV4Fields({
       recipient_name:r.receiving_name,
       recipient_account_visible:stored.recipient_account_visible,
       recipient_account_last5:stored.recipient_account_last5,
       receiving_bank:r.receiving_bank,sending_bank:r.sending_bank,
       sender_name:stored.sender_name,
       transaction_datetime_vn:stored.transaction_datetime_vn,
       transfer_date_vn:stored.transfer_date_vn,
       transfer_date_printed_vn:literal,
       transfer_time_printed_vn:stored.transfer_time_printed_vn,
       transfer_reference:r.transfer_reference,
       transfer_content:stored.transfer_content,
       transaction_selection:stored.transaction_selection,
       transaction_nature:stored.transaction_nature
     },{sentAt:job.sent_at});
     const evidence=requiredAutoCollectEvidence(normalized);
     // PostgREST serializes timestamp without timezone as ISO "T", while
     // the verified OCR wall-clock uses a space. Compare the SAME VN minute.
     const originalClock=String(r.transfer_at_vn||"").replace("T"," ").slice(0,16);
     const correctedClock=String(normalized.transfer_at_vn||"").replace("T"," ").slice(0,16);
     const day=correctedClock.slice(0,10);
     const vnToday=new Date(Date.now()+7*3600000).toISOString().slice(0,10);
     const sentDay=new Date(Date.parse(job.sent_at)+7*3600000).toISOString().slice(0,10);
     // A literal date correcting ONLY the parsing of the SAME complete
     // transaction must equal the existing AI clock AND today's bank day.
     if(evidence.complete&&normalized.transfer_date_printed_vn&&
        normalized.transfer_date_printed_raw_vn===literal&&
        !normalized.printed_date_invalid&&!normalized.time_date_conflict&&
        !normalized.clock_text_conflict&&!normalized.ocr_iso_date_conflict&&
        originalClock.length===16&&correctedClock===originalClock&&
        day===vnToday&&day===sentDay&&
        normalized.receiving_account==="2901181999999"&&
        String(normalized.transfer_content||"").length>=12){
       const center=Date.parse(correctedClock.replace(" ","T")+":00+07:00");
       if(Number.isFinite(center)){
        const from=new Date(center-5*60000),to=new Date(center+5*60000);
        const vn=x=>new Date(x.getTime()+7*3600000).toISOString().slice(0,19).replace("T"," ");
        const [credits,others]=await Promise.all([
         db.from("taphoa_agribank_notifications")
           .select("id,package_name,posted_at,status,amount_vnd,body,is_own_transfer")
           .eq("package_name","com.vnpay.Agribank3g").eq("status","credit_candidate")
           .eq("is_own_transfer",false).eq("bank_credit_account","2901181999999")
           .eq("amount_vnd",r.amount_vnd)
           .gte("transfer_at",from.toISOString()).lte("transfer_at",to.toISOString()).limit(100),
         db.from("chat_bank_bill_receipts")
           .select("media_asset_id,status,amount_vnd,transfer_at_vn,transfer_reference,sending_bank,image_sha256,raw_read,sent_at")
           .eq("amount_vnd",r.amount_vnd).neq("media_asset_id",asset)
           .gte("transfer_at_vn",vn(from)).lte("transfer_at_vn",vn(to)).limit(100)
        ]);
        if(!credits.error&&!others.error&&credits.data&&others.data&&
           credits.data.length<100&&others.data.length<100){
         const match=previewBillAppMatch({
           media_asset_id:asset,status:"amount_read",amount_vnd:r.amount_vnd,
           sent_at:r.sent_at,...normalized,
           requires_bank_memo:true,
           ocr_date_normalization_corrected:true
         },credits.data,others.data);
         if(match?.status==="candidate_unique"&&Number.isSafeInteger(match.notification_id)){
          const [manual,auto]=await Promise.all([
           db.from("chat_bank_manual_collections").select("notification_id")
             .eq("notification_id",match.notification_id).limit(1),
           db.from("chat_bank_app_collection_links").select("notification_id")
             .eq("notification_id",match.notification_id).limit(1)
          ]);
          if(!manual.error&&!auto.error&&!manual.data?.length&&!auto.data?.length){
           const correctedRead={
             ...stored,
             bill_fields_v1:{...stored.bill_fields_v1,
               transfer_date_printed_vn:normalized.transfer_date_printed_vn},
             transfer_date_printed_vn:normalized.transfer_date_printed_vn,
             transfer_date_printed_raw_vn:literal,
             transfer_date_vn:normalized.transfer_date_vn,
             transaction_datetime_vn:normalized.transfer_at_vn,
             printed_date_invalid:false,time_date_conflict:false,
             clock_text_conflict:false,ocr_iso_date_conflict:false,
             required_fields_complete:true,requires_bank_memo:true,
             manual_review_reason:null,
             recognition_case:"complete_receipt",
             missing_fields:(Array.isArray(stored.missing_fields)?stored.missing_fields:[])
               .filter(x=>x!=="literal_date"&&x!=="date_time_conflict"),
             match_preview:match
           };
           const {data:updated,error:updateError}=await db.from("chat_bank_bill_receipts")
             .update({status:"amount_read",reason:"bank_date_literal_format_corrected",
               raw_read:correctedRead})
             .eq("id",r.id).eq("status","review").eq("attempt_count",3)
             .is("ledger_id",null).select("id");
           if(!updateError&&updated?.length===1){
            const {data:posted,error:postError}=await db.rpc("chat_bank_app_collect",{
             p_asset_id:asset,p_notification_id:match.notification_id
            });
            if(!postError&&posted?.ok===true&&posted?.status==="received"){
             await acknowledgePostedCollection(posted);
             return response({ok:true,status:"received",ai_called:false,
               ledger_written:true,ledger_id:posted.ledger_id,
               recovery:"verified_original_ocr_date_literal"});
            }
            console.warn("bank348_date_recovered_collection_deferred",
             String(posted?.status||postError?.code||"rpc_unavailable").slice(0,80));
            return response({ok:true,status:"amount_read",ai_called:false,
              ledger_written:false,reason:"bank_date_literal_format_corrected"});
           }
          }
         }
        }
       }
     }
   }
  }catch(_e){console.warn("bank348_stored_date_recovery_unavailable");}
 }
 // A previously audited literal account repair can leave the old review flag.
 // Revalidate only this exact failure class, then use the ordinary unique
 // bank matcher and locked financial RPC. Never re-read pixels or post directly.
 if(recheckBankCredit&&job.status==="review"&&job.reason==="bill_recipient_account_normalized_pending_bank_review"){
   try{
     const {data:r,error:readError}=await db.from("chat_bank_bill_receipts")
       .select("id,status,reason,raw_read,ledger_id,amount_vnd,receiving_name,receiving_bank,receiving_account,transfer_at_vn,sent_at")
       .eq("id",job.id).eq("status","review").maybeSingle();
     const next=!readError&&r?revalidateAuditedAccountRead(r):null;
     if(next){
       const {data:updated,error:updateError}=await db.from("chat_bank_bill_receipts")
         .update({status:"amount_read",reason:"verified_bill_evidence_revalidated",raw_read:next})
         .eq("id",r.id).eq("status","review").eq("reason",job.reason)
         .eq("raw_read",JSON.stringify(r.raw_read)).is("ledger_id",null).select("id");
       if(!updateError&&updated?.length===1)job.status="amount_read";
     }
   }catch(_e){console.warn("bill_audited_account_revalidation_unavailable");}
 }
 // A real Agribank Plus credit may arrive after AI already read this bill.
 // Compare the persisted bill without redownloading the image or calling Gemini.
 if(job.status==="amount_read"){
   const {data:r}=await db.from("chat_bank_bill_receipts")
     .select("id,raw_read,amount_vnd,receiving_name,receiving_bank,receiving_account,transfer_reference,transfer_at_vn,sent_at")
     .eq("media_asset_id",asset).eq("status","amount_read").maybeSingle();
   if(["bank_bill_amount_v4_20261018","bank_bill_amount_v5_20261110"].includes(String(r?.raw_read?.rule_version||"")) &&
      Number.isSafeInteger(r.amount_vnd)&&r.amount_vnd>0){
     const correction=r.raw_read?.manual_datetime_correction;
      const bankVerifiedClock=correction?.source===
        "independent_agribank_credit_notification"&&
        correction.bank_time_precision==="minute"&&
        Number.isSafeInteger(correction.bank_notice_id)&&
        correction.bank_time_vn===String(r.transfer_at_vn||"").replace("T"," ");
      const evidence=bankVerifiedClock
        ?{complete:true,requires_bank_memo:true}
        :r.raw_read?.rule_version==="bank_bill_amount_v5_20261110"
        ?requiredAutoCollectEvidence({
         receiving_account:r.receiving_account,
         receiving_account_visible:r.raw_read?.recipient_account_visible,
         receiving_account_last5:r.raw_read?.recipient_account_last5,
         time_date_conflict:r.raw_read?.time_date_conflict,
         clock_text_conflict:r.raw_read?.clock_text_conflict,
         printed_date_invalid:r.raw_read?.printed_date_invalid,
         transfer_date_printed_vn:r.raw_read?.transfer_date_printed_vn,
         transfer_time_printed_vn:r.raw_read?.transfer_time_printed_vn,
         transfer_at_vn:r.transfer_at_vn
       }):{complete:true,requires_bank_memo:false};
     const tx=r.transfer_at_vn?Date.parse(String(r.transfer_at_vn).replace(" ","T")+"+07:00"):NaN;
     const refDay=String(r.raw_read?.transfer_date_vn||"");
     const hasReference=!Number.isFinite(tx)&&/^\d{4}-\d{2}-\d{2}$/.test(refDay)
       &&Boolean(r.transfer_reference&&r.raw_read?.transfer_content);
     if(evidence.complete && !r.raw_read?.time_date_conflict && (Number.isFinite(tx)||hasReference)){
       const center=Number.isFinite(tx)?tx:Date.parse(refDay+"T00:00:00+07:00");
       const lo=new Date(Number.isFinite(tx)?center-5*60000:center);
       const hi=new Date(Number.isFinite(tx)?center+5*60000:center+24*3600000-1);
       const vn=x=>new Date(x.getTime()+7*3600000).toISOString().slice(0,19).replace("T"," ");
       const [app,others]=await Promise.all([
         db.from("taphoa_agribank_notifications")
           .select("id,package_name,posted_at,status,amount_vnd,body,is_own_transfer")
           .eq("package_name","com.vnpay.Agribank3g").eq("status","credit_candidate")
           .eq("is_own_transfer",false).eq("bank_credit_account","2901181999999").eq("amount_vnd",r.amount_vnd)
           .gte("transfer_at",lo.toISOString()).lte("transfer_at",hi.toISOString()).limit(100),
         db.from("chat_bank_bill_receipts")
           .select("media_asset_id,status,amount_vnd,transfer_at_vn,transfer_reference,sending_bank,image_sha256,raw_read,sent_at")
           .eq("amount_vnd",r.amount_vnd).neq("media_asset_id",asset)
           .gte(hasReference?"sent_at":"transfer_at_vn",hasReference?lo.toISOString():vn(lo))
           .lte(hasReference?"sent_at":"transfer_at_vn",hasReference?hi.toISOString():vn(hi)).limit(100)
       ]);
       if(!app.error&&!others.error&&app.data&&others.data&&
          app.data.length<100&&others.data.length<100){
         const candidate={
           media_asset_id:asset,status:"amount_read",amount_vnd:r.amount_vnd,sent_at:r.sent_at,
           receiving_name:r.receiving_name,receiving_bank:r.receiving_bank,
           sender_name:r.raw_read?.sender_name,sending_bank:r.sending_bank,
           receiving_account:r.receiving_account,
           receiving_account_last5:r.raw_read?.recipient_account_last5,
           transfer_at_vn:r.transfer_at_vn,transfer_date_vn:r.raw_read?.transfer_date_vn,
           transfer_content:r.raw_read?.transfer_content,transfer_reference:r.transfer_reference,
           transaction_nature:r.raw_read?.transaction_nature,
           ocr_date_normalization_corrected:r.raw_read?.ocr_date_normalization_corrected===true,
           requires_bank_memo:evidence.requires_bank_memo===true||r.raw_read?.requires_bank_memo===true
         };
         const match=hasReference
           ?previewBillReferenceMatch(candidate,app.data,others.data)
           :previewBillAppMatch(candidate,app.data,others.data);
         if(match?.status==="candidate_unique"&&Number.isSafeInteger(match.notification_id)&&
            (!storedOnly||match.notification_id===expectedNotice)){
           const {error:saveError}=await db.from("chat_bank_bill_receipts")
             .update({raw_read:{...r.raw_read,match_preview:match}})
             .eq("id",r.id).eq("status","amount_read");
           if(!saveError){
             const {data:posted,error:postError}=await db.rpc("chat_bank_app_collect",{
               p_asset_id:asset,p_notification_id:match.notification_id
             });
             if(!postError&&posted?.ok===true&&posted?.status==="received"){
               await acknowledgePostedCollection(posted);
               return response({ok:true,status:"received",ai_called:false,
                 ledger_written:true,ledger_id:posted.ledger_id});
              }
             // A verified pair that did not post is retried by the DB job.
             console.warn("bank_auto_collect_deferred",String(posted?.status||postError?.code||"rpc_unavailable").slice(0,80));
           }
         }
       }
     }
   }
 }
 if(storedOnly)return response({ok:true,status:job.status,ai_called:false,ledger_written:false},202);
 // BANK-185: bounded retry only for transient Gemini failures on today's
 // original customer image. This never bypasses the bank matching RPC.
 const transientError=isRetryableBillScanReason(job.reason);
 const sent=Date.parse(String(job.sent_at||""));
 const inspected=Date.parse(String(job.scanned_at||""));
 const vnDate=stamp=>new Date(stamp+7*3600000).toISOString().slice(0,10);
 const tries=Number(job.attempt_count||0);
 const retryMinutes=tries<=1?3:tries===2?10:tries===3?30:tries===4?60:120;
 // Historic scans may be classified, but no prior-day money is auto-collected.
 const retryFailed=job.status==="failed"&&transientError
   &&tries>=1&&tries<6
   &&Number.isFinite(sent)&&sent>=Date.now()-7*86400000
   &&Number.isFinite(inspected)&&Date.now()-inspected>=retryMinutes*60000
   &&sent<=Date.now()+2*60000;
 if(job.status!=="queued"&&!retryFailed&&!retryPrintedDate){
   if(job.customer_account_id===TEST_ACCOUNT&&["amount_read","review","duplicate","non_bill"].includes(job.status)){
     try{await notifyTestScan(asset,job.customer_account_id,job.status,null);}catch(e){console.warn("bill_scan_feedback_retry_failed",String(e).slice(0,80));}
   }
   return response({ok:true,existing:true,status:job.status,mode:"amount_hash_only"},202);
 }
 // BANK-159: no SMS => no binary download/hash and no Gemini request.
 // Both SMS-first and bill-first wake the same queued job; never interval-poll.
 // Classify bill from its pixels even when the bank notification arrives later.
 const billSentMs=Date.parse(job.sent_at);
 if(!Number.isFinite(billSentMs))return response({ok:false,error:"invalid_bill_timestamp",ai_called:false},409);
 const {data:media,error:mediaError}=await db.from("v21_media_assets").select("id,message_id,owner_account_id,storage_key,mime_type,kind,size_bytes,deleted_at").eq("id",asset).is("deleted_at",null).maybeSingle();
 if(mediaError||!media||media.kind!=="image"||media.owner_account_id!==job.customer_account_id)return response({error:"not_a_customer_image"},403);
 const {data:message}=await db.from("v21_messages").select("sender_account_id,created_at,deleted_at").eq("id",media.message_id).maybeSingle();
 const {data:account}=await db.from("v21_accounts").select("id,role,contact_group,deleted_at,locked_at").eq("id",job.customer_account_id).maybeSingle();
 if(!message||message.deleted_at||message.sender_account_id!==job.customer_account_id||
    !account||account.role!=="user"||account.contact_group!=="customer"||account.deleted_at||account.locked_at)return response({error:"not_customer_submitted"},403);
 if(!Number.isFinite(Date.parse(job.sent_at))||Date.parse(job.sent_at)>Date.now()+2*60000)return response({error:"historical_asset_not_auto_processed"},409);
 // BANK-298: use VN midnight, never reset per-customer/global OCR budgets at 07:00 VN.
 const now=new Date(),todayUTC=vietnamBusinessDayStartUtc(now);
 const [{count:perCustomer,error:customerBudgetError},{count:allCustomers,error:globalBudgetError}]=await Promise.all([
   db.from("chat_bank_bill_receipts").select("*",{head:true,count:"exact"}).eq("customer_account_id",job.customer_account_id).gte("created_at",todayUTC),
   db.from("chat_bank_bill_receipts").select("*",{head:true,count:"exact"}).gte("created_at",todayUTC)
 ]);
 // A failed quota query is a TECHNICAL error, not proof that the budget is zero.
 if(customerBudgetError||globalBudgetError||perCustomer===null||allCustomers===null)
   return response({ok:false,error:"scan_budget_unavailable",ai_called:false},503);
 if(perCustomer>30||allCustomers>200){
   await db.from("chat_bank_bill_receipts").update({status:"review",reason:"daily_scan_limit_no_collection"}).eq("media_asset_id",asset).eq("status","queued");
   return response({ok:true,status:"review",reason:"daily_scan_limit"},200);
 }
 const {data:claimed,error:claimError}=await db.from("chat_bank_bill_receipts").update({status:"scanning",reason:"reading_amount_and_hash",scan_started_at:new Date().toISOString(),attempt_count:(job.attempt_count||0)+1}).eq("media_asset_id",asset).eq("status",retryPrintedDate?"review":retryFailed?"failed":"queued").eq("attempt_count",job.attempt_count||0).select("id");
 if(claimError)return response({error:"claim_failed"},500);
 if(!claimed?.length)return response({ok:true,status:"already_claimed"},202);
 let digest="";
 try{
   if(!media.size_bytes||media.size_bytes<MIN_BYTES||media.size_bytes>MAX_BYTES)throw new Error("unsupported_image_size");
   const {data:file,error:downloadError}=await db.storage.from("v21-media").download(media.storage_key);
   if(downloadError||!file)throw new Error("storage_download_failed");
   const bytes=new Uint8Array(await file.arrayBuffer());
   if(bytes.length<MIN_BYTES||bytes.length>MAX_BYTES)throw new Error("actual_image_size_invalid");
   digest=await sha256(bytes);
   // Global PRIMARY KEY is an atomic single-scan reservation. One byte-identical
   // image can be owned by only one first receipt, regardless of customer.
   const {data:inserted,error:insertError}=await db.from("chat_bank_bill_image_hashes").insert({
     image_sha256:digest,first_asset_id:asset,customer_account_id:job.customer_account_id,scan_status:"pending"
   }).select("image_sha256");
   if(insertError&&insertError.code!=="23505")throw new Error("hash_registry_unavailable");
   if(!inserted?.length){
     const {data:existing,error:existingError}=await db.from("chat_bank_bill_image_hashes").select("first_asset_id,amount_vnd,scan_status").eq("image_sha256",digest).maybeSingle();
     if(existingError||!existing)throw new Error("hash_registry_lookup_failed");
     if(existing.first_asset_id!==asset){
       // BANK-345: byte-identical customer photos are NOT automatically duplicate
       // bills. The canonical first receipt may already be a confirmed non_bill
       // (e.g. a carton photo), regardless of the hash registry's "unreadable".
       const {data:firstReceipt,error:firstError}=await db.from("chat_bank_bill_receipts")
         .select("id,status,amount_vnd").eq("media_asset_id",existing.first_asset_id).maybeSingle();
       if(firstError||!firstReceipt)throw new Error("hash_registry_lookup_failed");
       if(firstReceipt.status==="non_bill"){
         await finish(asset,{status:"non_bill",reason:"same_image_as_confirmed_non_bill",
           image_sha256:digest,duplicate_of:firstReceipt.id,amount_vnd:null,
           raw_read:{read_mode:"amount_hash_only",same_image_sha256:true,
             first_scan_state:existing.scan_status,first_receipt_status:"non_bill"}});
         return response({ok:true,status:"non_bill",reason:"same_image_as_confirmed_non_bill",ai_called:false,ledger_written:false});
       }
       const verifiedBill=["amount_read","review","received","historical_reference","duplicate"].includes(firstReceipt.status)
         && Number.isSafeInteger(Number(firstReceipt.amount_vnd))&&Number(firstReceipt.amount_vnd)>0;
       if(!verifiedBill){
         await finish(asset,{status:"review",reason:"duplicate_origin_bill_unverified",
           image_sha256:digest,duplicate_of:firstReceipt.id,amount_vnd:null,
           raw_read:{read_mode:"amount_hash_only",same_image_sha256:true,
             first_scan_state:existing.scan_status,first_receipt_status:firstReceipt.status}});
         return response({ok:true,status:"review",reason:"duplicate_origin_bill_unverified",ai_called:false,ledger_written:false});
       }
       await finish(asset,{status:"duplicate",reason:"duplicate_exact_image_sha256_no_ai",
         image_sha256:digest,duplicate_of:firstReceipt.id,amount_vnd:firstReceipt.amount_vnd,
         raw_read:{read_mode:"amount_hash_only",same_image_sha256:true,first_scan_state:existing.scan_status}});
       try{await notifyTestScan(asset,job.customer_account_id,"duplicate",firstReceipt.amount_vnd);}catch(e){console.warn("bill_scan_duplicate_feedback_failed",String(e).slice(0,80));}
       return response({ok:true,status:"duplicate",reason:"same_exact_bill",amount_vnd:firstReceipt.amount_vnd,ai_called:false});
     }
   }
   const geminiKey=Deno.env.get("GEMINI_API_KEY")||"";
   if(!geminiKey)throw new Error("gemini_key_missing");
   let b64="";
   for(let n=0;n<bytes.length;n+=16000)b64+=String.fromCharCode(...bytes.subarray(n,Math.min(bytes.length,n+16000)));
   // BANK-348: On a bounded, bank-backed re-read of a Techcombank bill
   // whose first two AI passes omitted the visible execution date, direct
   // attention to the ORIGINAL image's "Ngày thực hiện" label. This is
   // image transcription only: never use bank, Chat or server date as proof.
   const executionDateGuide=retryPrintedDate?[
     "BANK-348. KIỂM TRA LẠI NGÀY THỰC HIỆN TRÊN CHÍNH ẢNH:",
     "Trước tiên nhìn kỹ vùng thông tin chi tiết giao dịch TECHCOMBANK,",
     "đặc biệt nhãn 'Ngày thực hiện', 'Thời gian thực hiện', 'Ngày giao dịch'",
     "hoặc 'Thời điểm chuyển tiền' và giá trị in ngay bên phải hay dòng dưới.",
     "Ngày có thể nằm CÙNG DÒNG với giờ hoặc ở dòng kế; chép nguyên văn",
     "giá trị ngày THỰC SỰ nhìn thấy vào transfer_date_printed_vn.",
     "Khi có nguyên văn ngày đủ năm và giờ 21:08 ngay trên ảnh, chuẩn hóa",
     "theo DD/MM/YYYY; điền transfer_date_vn và transaction_datetime_vn",
     "chỉ khi chúng KHỚP CHÍNH CHỮ IN. Đừng chỉ đọc giờ rồi bỏ qua ngày.",
     "KHÔNG lấy ngày từ thông báo Agribank, giờ Chat, thanh trạng thái,",
     "mã giao dịch, ngày hạch toán khác ngày thực hiện hay ngày máy chủ.",
     "Nếu ngày thật sự khuất/mờ/không có năm thì để cả ngày nguyên văn",
     "và ngày chuẩn hóa là null; không suy đoán dù ngân hàng có giao dịch.",
     "Các trường khác vẫn phải đọc/kiểm tra đúng, trả nguyên JSON ban đầu."
   ].join("\n"):"";
   const prompt=buildBillVisionPrompt(SYSTEM_PROMPT,TEN_FIELD_BILL_GUIDANCE,executionDateGuide);
   const ocrStarted=Date.now();const ctl=new AbortController();const timeout=setTimeout(()=>ctl.abort(),30000);
   let usedModel=model;
   let parsed:any;
   let accountDigitRecheck:any=null;
   let accountRegion:any=null;
   let accountDigitRecheckState='not_required';
   let smallTextRecheckState='not_required';
   try{
     // BANK-303: HTTP 200 may carry truncated or malformed AI JSON.
     // Validate the ENTIRE candidate and allow at most one alternate model
     // under the same 30-second deadline, before DB retry fallback.
     const vision=await requestParsedBillGemini({
       key:geminiKey,model,
       payload:{contents:[{role:"user",parts:[{text:prompt},{inlineData:{mimeType:media.mime_type||"image/jpeg",data:btoa(b64)}}]}],
         generationConfig:{temperature:0,responseMimeType:"application/json",maxOutputTokens:1800}},
       signal:ctl.signal
     });
     usedModel=vision.usedModel;
     let modelRequests=vision.modelRequestCount;
     parsed=sanitizeJournalRecipientFields(normalizeVisionMemo(vision.parsed));
     accountRegion=needsAccountDigitRecheck(parsed)?normalizeAccountRegion(parsed.recipient_account_region):null;
     // One focused read, same original pixels and total request/time ceiling.
     // No financial action uses this separate display-only evidence.
     if(needsAccountDigitRecheck(parsed))accountDigitRecheckState='budget_exhausted';
     if(needsAccountDigitRecheck(parsed)&&focusedReadBudget({started:ocrStarted,now:Date.now(),requests:modelRequests,signal:ctl.signal}).allowed){
       try{
         modelRequests++;
         const accountParts=await accountImageParts({bytes,mime:media.mime_type||"image/jpeg",region:accountRegion,signal:ctl.signal,encode:(data:Uint8Array)=>{if(data===bytes)return btoa(b64);let s="";for(let i=0;i<data.length;i+=8192)s+=String.fromCharCode(...data.subarray(i,i+8192));return btoa(s);}});
         const focused=await requestBillGemini({key:geminiKey,model,maxRequests:1,
           payload:{contents:[{role:"user",parts:[{text:ACCOUNT_DIGIT_RECHECK_PROMPT},...accountParts]}],
             generationConfig:{temperature:0,responseMimeType:"application/json",maxOutputTokens:2048}},
           signal:ctl.signal});
         const second=await parseBillGeminiResponse(focused.response,{signal:ctl.signal});
         accountDigitRecheck=resolveAccountDigitRecheck(parsed,second);
         accountDigitRecheckState=accountDigitRecheck?"confirmed":"digit_evidence_disagrees";
       }catch(e){ const msg=String((e as Error)?.message||"");accountDigitRecheckState=ctl.signal.aborted?"timeout":msg==="gemini_invalid_json"?"invalid_json":/^gemini_http_\d{3}$/.test(msg)?msg:"request_failed"; }
     }
     if(needsSmallTextRecheck(parsed))smallTextRecheckState='budget_exhausted';
     if(needsSmallTextRecheck(parsed)&&focusedReadBudget({started:ocrStarted,now:Date.now(),requests:modelRequests,signal:ctl.signal}).allowed){
       try{
         modelRequests++;
         const focused=await requestBillGemini({key:geminiKey,model,maxRequests:1,
           payload:{contents:[{role:"user",parts:[{text:SMALL_TEXT_RECHECK_PROMPT},{inlineData:{mimeType:media.mime_type||"image/jpeg",data:btoa(b64)}}]}],
             generationConfig:{temperature:0,responseMimeType:"application/json",maxOutputTokens:1024}},signal:ctl.signal});
         const second=await parseBillGeminiResponse(focused.response,{signal:ctl.signal});
         const recovered=recoverSmallText(parsed,second);
         smallTextRecheckState=recovered.transfer_content!==parsed.transfer_content||recovered.transfer_date_printed_vn!==parsed.transfer_date_printed_vn||recovered.transfer_time_printed_vn!==parsed.transfer_time_printed_vn?'recovered':'no_clear_evidence';
         parsed=recovered;
       }catch(_e){smallTextRecheckState=ctl.signal.aborted?'timeout':'request_failed';}
     }
   }finally{clearTimeout(timeout);}
   const fields=readV4Fields(parsed,{sentAt:job.sent_at});
   const verdict=validateVisionRead(parsed);
   const recognition=classifyBillRecognition(parsed,fields,verdict);
   // BANK-284: missing account/printed date/printed time is manual-only,
   // even when the model reads the amount and a bank credit later appears.
   const evidence=requiredAutoCollectEvidence(fields);
   const status=verdict.status==="amount_read"&&!evidence.complete?"review":verdict.status;
   const reason=verdict.status==="amount_read"&&!evidence.complete?evidence.reason:verdict.reason;
   const amount=verdict.amount_vnd;
   const tenFields=buildStoredBillTenFields(parsed,fields,amount);
   let matchPreview:any={status:"review",reason:evidence.complete?"bill_time_unreadable":evidence.reason};
   const tx=fields.transfer_at_vn?Date.parse(String(fields.transfer_at_vn).replace(" ","T")+"+07:00"):NaN;
   const hasReference=status==="amount_read"&&amount&&!Number.isFinite(tx)
     &&!fields.time_date_conflict
     &&Boolean(fields.transfer_date_vn&&fields.transfer_reference&&fields.transfer_content);
   if(status==="amount_read"&&amount&&(Number.isFinite(tx)||hasReference)){
     try{
       const center=Number.isFinite(tx)?tx:Date.parse(fields.transfer_date_vn+"T00:00:00+07:00");
       if(!Number.isFinite(center))throw Error("invalid_bill_reference_day");
       const lo=new Date(Number.isFinite(tx)?center-5*60000:center);
       const hi=new Date(Number.isFinite(tx)?center+5*60000:center+24*3600000-1);
       const vn=x=>new Date(x.getTime()+7*3600000).toISOString().slice(0,19).replace("T"," ");
       const [otherRes,appRes]=await Promise.all([
         db.from("chat_bank_bill_receipts")
           .select("media_asset_id,status,amount_vnd,transfer_at_vn,transfer_reference,sending_bank,image_sha256,raw_read,sent_at")
           .eq("amount_vnd",amount).neq("media_asset_id",asset)
           .gte(hasReference?"sent_at":"transfer_at_vn",hasReference?lo.toISOString():vn(lo))
           .lte(hasReference?"sent_at":"transfer_at_vn",hasReference?hi.toISOString():vn(hi)).limit(100),
         db.from("taphoa_agribank_notifications")
           .select("id,package_name,posted_at,status,amount_vnd,body,is_own_transfer")
           .eq("package_name","com.vnpay.Agribank3g").eq("status","credit_candidate")
           .eq("is_own_transfer",false).eq("bank_credit_account","2901181999999").eq("amount_vnd",amount)
           .gte("transfer_at",lo.toISOString()).lte("transfer_at",hi.toISOString()).limit(100)
       ]);
       if(otherRes.error||appRes.error||otherRes.data?.length===100||appRes.data?.length===100)
         matchPreview={status:"review",reason:"matching_data_incomplete"};
       else matchPreview=hasReference
         ?previewBillReferenceMatch({
            media_asset_id:asset,status,amount_vnd:amount,sent_at:job.sent_at,...fields,
            requires_bank_memo:evidence.requires_bank_memo===true
           },appRes.data||[],otherRes.data||[])
         :previewBillAppMatch({
            media_asset_id:asset,status,amount_vnd:amount,sent_at:job.sent_at,...fields,
            requires_bank_memo:evidence.requires_bank_memo===true
           },appRes.data||[],otherRes.data||[]);
     }catch(_e){matchPreview={status:"review",reason:"matching_preview_unavailable"};}
   }
   const prior= status==="amount_read"&&amount
      ?await findAlreadyCollectedTransfer(job.customer_account_id,amount,
        fields.transfer_at_vn,fields.transfer_reference,matchPreview,fields):null;
   const earlier=status==="amount_read"&&amount
      ?await earlierMatchingReceipt(job.customer_account_id,job.id,amount,fields,job.sent_at):null;
   const settledDuplicate=!!prior?.same_customer||!!earlier;
   const repeatedReceiptId=prior?.same_customer?prior.receipt_id:earlier?.id;
   const classification=settledDuplicate?"duplicate":prior?"review":status;
   const classificationReason=prior?.same_customer?"duplicate_transfer_already_collected":
     earlier?"duplicate_verified_transfer_reference":
     prior?"bank_transfer_already_used_by_other_customer":reason;
   const storedPreview=settledDuplicate?{status:"review",reason:classificationReason,
      prior_receipt_id:repeatedReceiptId}:prior?{status:"review",reason:classificationReason,
      prior_receipt_id:prior.receipt_id}:matchPreview;
   await finish(asset,{status:classification,reason:classificationReason,
     duplicate_of:settledDuplicate?repeatedReceiptId:null,
     image_sha256:digest,amount_vnd:amount,model_name:usedModel,
     receiving_name:fields.receiving_name,receiving_account:fields.receiving_account,
     receiving_bank:fields.receiving_bank,sending_bank:fields.sending_bank,
     transfer_reference:fields.transfer_reference,transfer_at_vn:fields.transfer_at_vn,
     raw_read:{read_mode:"amount_hash_only",rule_version:RULE_VERSION,reader_version:BILL_READER_VERSION,
       memo_lines:parsed.memo_lines??null,memo_raw:parsed.memo_raw??null,memo_line_state:parsed.memo_line_state??null,
      bill_fields_v1:tenFields,
      trace_code:tenFields.trace_code,transfer_method:tenFields.transfer_method,
      bill_evidence_policy:"safe_memo_tier_v2",
      image_layout:recognition.image_layout,
      recognition_case:recognition.recognition_case,
      missing_fields:recognition.missing_fields,
      requires_bank_memo:evidence.requires_bank_memo===true,
      required_fields_complete:evidence.complete,
      manual_review_reason:!evidence.complete?evidence.reason:null,
      image_type:String(parsed?.image_type||"").slice(0,48),
      amount_role:String(parsed?.amount_role||"").slice(0,40),
      transfer_success_visible:parsed?.transfer_success_visible===true,
      amount_vnd:amount,amount_text:String(parsed?.amount_text||"").slice(0,80),
      amount_clear:parsed?.amount_clear===true,uncertainty:String(parsed?.uncertainty||"").slice(0,160),
      recipient_account_last5:fields.receiving_account_last5,
      sender_name:fields.sender_name,sending_bank:fields.sending_bank,
      recipient_account_visible:fields.receiving_account_visible,
      recipient_account_region:accountRegion,
      account_digit_recheck:accountDigitRecheck,
      account_digit_recheck_state:accountDigitRecheckState,
      small_text_recheck_state:smallTextRecheckState,
      transaction_selection:fields.transaction_selection,
      transaction_nature:fields.transaction_nature,
      transaction_datetime_vn:fields.transfer_at_vn,
      transfer_date_vn:fields.transfer_date_vn,
      transfer_date_printed_vn:fields.transfer_date_printed_vn,
      transfer_date_printed_raw_vn:fields.transfer_date_printed_raw_vn,
      transfer_time_printed_vn:fields.transfer_time_printed_vn,
      time_date_conflict:fields.time_date_conflict,
      clock_text_conflict:fields.clock_text_conflict,
      printed_date_invalid:fields.printed_date_invalid,
      date_swap_suspected:fields.date_swap_suspected,
      ocr_date_normalization_corrected:fields.ocr_date_normalization_corrected,
      ocr_iso_date_conflict:fields.ocr_iso_date_conflict,
      transfer_content:fields.transfer_content,
      transaction_time_precision:fields.transaction_time_precision,
      recipient_name:fields.receiving_name,
      recipient_name_printed:typeof parsed?.recipient_name==="string"?parsed.recipient_name.trim().slice(0,120):null,
      receiving_bank:fields.receiving_bank,
      sender_name:fields.sender_name,sending_bank:fields.sending_bank,
      match_preview:storedPreview}});
   await db.from("chat_bank_bill_image_hashes").update({amount_vnd:amount,scan_status:classification==="non_bill"?"non_bill":amount===null?"unreadable":"amount_read"})
     .eq("image_sha256",digest).eq("first_asset_id",asset);
   if(prior||earlier){
     if(settledDuplicate)
       try{await notifyTestScan(asset,job.customer_account_id,"duplicate",amount);}catch(e){console.warn("transfer_duplicate_feedback_failed",String(e).slice(0,80));}
     return response({ok:true,status:classification,reason:classificationReason,
       ai_called:true,ledger_written:false,duplicate_of:repeatedReceiptId||prior?.receipt_id,
       decision:describeBillDecision({status:classification,reason:classificationReason,match_preview:storedPreview})});
   }
   // BANK-164: only the service-role RPC may authorize a TAPHOA collection.
   // DB independently verifies the Agribank notification, bill and Admin state.
   let receiptPosted:any=null;
   if(status==="amount_read"&&matchPreview?.source==="agribank_plus_notification"
      &&matchPreview?.status==="candidate_unique"
      &&Number.isSafeInteger(matchPreview.notification_id)){
     const {data:posted,error:postError}=await db.rpc("chat_bank_app_collect",{
       p_asset_id:asset,p_notification_id:matchPreview.notification_id
     });
     if(!postError&&posted?.ok===true&&posted?.status==="received")
       receiptPosted=posted;
     else console.warn("bank_auto_collect_deferred",String(posted?.status||postError?.code||"rpc_unavailable").slice(0,80));
   }
   if(receiptPosted){
     await acknowledgePostedCollection(receiptPosted);
     return response({ok:true,status:"received",amount_vnd:amount,
       ai_called:true,ledger_written:true,ledger_id:receiptPosted.ledger_id,
       decision:describeBillDecision({status:"received",ledger_id:receiptPosted.ledger_id})});
   }
   // BANK-366: one opt-in, auditable customer request per identified transfer;
   // no new scan, no financial post and no repeat for another crop.
   if(classification==="review"&&classificationReason==="bill_printed_time_missing"){
    const recovery=await recoverStoredNoClockBankCredit(db,asset);
    if(recovery?.handled&&recovery.status==="received"&&recovery.posted){
     await acknowledgePostedCollection(recovery.posted);
     return response({ok:true,status:"received",amount_vnd:amount,ai_called:true,ledger_written:true,ledger_id:recovery.ledger_id});
    }
    if(recovery?.handled)return response({ok:true,status:recovery.status,amount_vnd:amount,ai_called:true,ledger_written:false},202);
    await sendMissingClockCustomerReconciliation(db,asset);
   }
   try{await notifyTestScan(asset,job.customer_account_id,status,amount);}catch(e){console.warn("bill_scan_feedback_failed",String(e).slice(0,80));}
   return response({ok:true,status,amount_vnd:amount,duplicate:false,ai_called:true,ledger_written:false,
     decision:describeBillDecision({status,reason,match_preview:storedPreview})});
 }catch(error){
   const reason=String(error instanceof Error?error.message:error).slice(0,90);
   const retryable=isRetryableBillScanReason(reason);
   // Key expiry/configuration problems are never classified as "non-bills".
   await finish(asset,{status:retryable?"failed":"review",reason:"amount_scan_"+reason,image_sha256:digest||null}).catch(()=>{});
   if(digest)await db.from("chat_bank_bill_image_hashes").update({scan_status:"failed"})
     .eq("image_sha256",digest).eq("first_asset_id",asset).then(()=>{});
   return response({ok:false,error:"amount_scan_failed",reason},502);
 }
});