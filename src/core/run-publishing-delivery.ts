import type Database from "better-sqlite3";
import path from "node:path";
import { assertActiveOperator } from "../operator/api/auth.js";
import { beginDelivery, claimDeliveryRecovery, getAccountToken, getPublishingDelivery, readUploadCheckpoint, readUploadSession, recordFacebookReelStatusCheck, recordRemoteVideoId, recordYoutubeDisclosureRepairExecutionOutcome, recordYoutubeDisclosureRepairPreview, recordYoutubeDisclosureRepairUpdateStarted, recordYoutubePrivateMediaCompletionCheck, reserveYoutubeDisclosureRepairExecution, storeUploadSession, transitionPublishingDelivery, updateUploadCheckpoint } from "./publishing.js";
import { buildYoutubeDisclosureRepairRequest, FacebookPublisher, YouTubePublisher, type FacebookReelStatusObservation, type ProviderMetadata, type YoutubeDisclosureRepairResource, type YoutubeMediaCompletionCheck } from "./publishing-providers.js";
import { checkPublishingAccount } from "./publishing-account-check.js";
import { metaGraphApiVersion } from "./publishing-config.js";
import type { OperatorPrincipal } from "../operator/api/auth.js";

function deliveryInputs(db:Database.Database,id:string){
  const row=db.prepare(`SELECT d.*,a.remote_account_id,a.token_expires_at,m.title,m.description,m.tags_json,m.language,m.category_id,m.audience_json,m.synthetic_media_decision
    FROM publishing_deliveries d JOIN publishing_accounts a ON a.id=d.account_id
    JOIN publishing_metadata_revisions m ON m.id=d.metadata_revision_id WHERE d.id=?`).get(id) as any;
  if(!row)throw new Error("publishing_delivery_missing");
  const meta:ProviderMetadata={title:row.title,description:row.description,tags:JSON.parse(row.tags_json),language:row.language,categoryId:row.category_id,madeForKids:JSON.parse(row.audience_json).madeForKids,syntheticMediaDecision:row.synthetic_media_decision};
  return {row,meta};
}

/** Executes one already reviewed private/draft delivery. Never performs public publishing. */
export async function runPrivatePublishingDelivery(db:Database.Database,id:string,actor:OperatorPrincipal,expectedJobId?:string){
  const {row,meta}=deliveryInputs(db,id);
  if(expectedJobId&&row.job_id!==expectedJobId)throw new Error("publishing_delivery_job_mismatch");
  if(row.status==="ambiguous")throw new Error("publishing_delivery_ambiguous_reconcile_first");
  if(row.visibility!== (row.platform==="youtube"?"private":"draft"))throw new Error("publishing_non_staging_visibility_rejected");
  await checkPublishingAccount(db,row.account_id,actor);
  const tokenRecord=getAccountToken(db,row.account_id,row.platform);
  beginDelivery(db,id,expectedJobId);
  try{
    let result;
    if(row.platform==="youtube"){
      const token=String(tokenRecord.accessToken??"");if(!token)throw new Error("youtube_access_token_missing");
      const artifact=db.prepare("SELECT path FROM artifacts WHERE id=?").get(row.source_artifact_id) as {path:string}|undefined;if(!artifact)throw new Error("publishing_source_artifact_missing");
      const savedSession=readUploadSession(db,id);result=await new YouTubePublisher().upload({token,expectedChannelId:row.remote_account_id,filePath:path.resolve(process.cwd(),artifact.path),expectedSha256:row.source_sha256,metadata:meta,...(savedSession?{uploadUrl:savedSession}:{}),onSession:url=>{storeUploadSession(db,id,url,"youtube");return Promise.resolve();},onAcknowledged:(bytes,total)=>{updateUploadCheckpoint(db,id,{acknowledgedBytes:bytes,totalBytes:total});return Promise.resolve();},onRemoteVideoId:remoteId=>{recordRemoteVideoId(db,id,remoteId,actor);updateUploadCheckpoint(db,id,{remoteVideoId:remoteId});return Promise.resolve();}});
    }else{
      const token=String(tokenRecord.accessToken??"");if(!token)throw new Error("facebook_page_access_token_missing");
      const artifact=db.prepare("SELECT path FROM artifacts WHERE id=?").get(row.source_artifact_id) as {path:string}|undefined;if(!artifact)throw new Error("publishing_source_artifact_missing");
      result=await new FacebookPublisher({graphApiVersion:metaGraphApiVersion()}).uploadDraft({pageId:row.remote_account_id,pageToken:token,filePath:path.resolve(process.cwd(),artifact.path),expectedSha256:row.source_sha256,metadata:meta,onSession:url=>{storeUploadSession(db,id,url,"facebook");return Promise.resolve();},onRemoteVideoId:remoteId=>{recordRemoteVideoId(db,id,remoteId,actor);updateUploadCheckpoint(db,id,{remoteVideoId:remoteId});return Promise.resolve();}});
    }
    return transitionPublishingDelivery(db,id,{status:result.state==="processing"?"processing":"staged",remoteVideoId:result.remoteVideoId,verifiedRemote:result.verified},actor);
  }catch(error){
    const message=error instanceof Error?error.message:"Unknown provider failure";
    // Without a provider-specific proof that no remote object was created, preserve ambiguity.
    try{transitionPublishingDelivery(db,id,{status:"ambiguous",errorCode:"provider_outcome_uncertain",errorMessage:message.slice(0,500)},actor);}catch{/* retain original exception if local state is already terminal */}
    throw error;
  }
}

/** Reconciles one explicitly confirmed orphan. Never creates a replacement provider upload. */
export async function recoverPrivatePublishingDelivery(db:Database.Database,id:string,actor:OperatorPrincipal,expectedJobId:string,confirmedNoActiveWorker:boolean){
  const {row,meta}=deliveryInputs(db,id);
  if(row.job_id!==expectedJobId)throw new Error("publishing_delivery_job_mismatch");
  if(row.visibility!==(row.platform==="youtube"?"private":"draft"))throw new Error("publishing_non_staging_visibility_rejected");
  const leaseId=claimDeliveryRecovery(db,id,expectedJobId,row.platform,confirmedNoActiveWorker,actor);
  if(!leaseId)return getPublishingDelivery(db,id)!;
  try{
    await checkPublishingAccount(db,row.account_id,actor);
    const tokenRecord=getAccountToken(db,row.account_id,row.platform);
    if(row.platform==="youtube"){
      const token=String(tokenRecord.accessToken??"");if(!token)throw new Error("youtube_access_token_missing");
      if(row.remote_video_id){const verified=await new YouTubePublisher().verify({token,expectedChannelId:row.remote_account_id,remoteVideoId:row.remote_video_id,metadata:meta});return transitionPublishingDelivery(db,id,{status:verified.state==="staged"?"staged":"processing",remoteVideoId:row.remote_video_id,verifiedRemote:verified.verified},actor);}
      const artifact=db.prepare("SELECT path FROM artifacts WHERE id=?").get(row.source_artifact_id) as {path:string}|undefined;if(!artifact)throw new Error("publishing_source_artifact_missing");
      const session=readUploadSession(db,id);if(!session)throw new Error("publishing_recovery_session_missing");
      const result=await new YouTubePublisher().upload({token,expectedChannelId:row.remote_account_id,filePath:path.resolve(process.cwd(),artifact.path),expectedSha256:row.source_sha256,metadata:meta,uploadUrl:session,onAcknowledged:async(bytes,total)=>{updateUploadCheckpoint(db,id,{acknowledgedBytes:bytes,totalBytes:total},leaseId);},onRemoteVideoId:async remoteId=>{recordRemoteVideoId(db,id,remoteId,actor,leaseId);updateUploadCheckpoint(db,id,{remoteVideoId:remoteId},leaseId);}});
      return transitionPublishingDelivery(db,id,{status:result.state==="staged"?"staged":"processing",remoteVideoId:result.remoteVideoId,verifiedRemote:result.verified},actor);
    }
    const token=String(tokenRecord.accessToken??"");if(!token)throw new Error("facebook_page_access_token_missing");
    if(!row.remote_video_id)throw new Error("facebook_recovery_remote_id_missing_outcome_unresolved");
    // Meta status can reconcile an existing Reel, but this implementation will not create
    // a new session or infer a byte offset when the provider does not report one reliably.
    const verified=await new FacebookPublisher({graphApiVersion:metaGraphApiVersion()}).recoverDraft({pageId:row.remote_account_id,pageToken:token,remoteVideoId:row.remote_video_id,metadata:meta});
    return transitionPublishingDelivery(db,id,{status:verified.state==="draft"?"staged":"processing",remoteVideoId:row.remote_video_id,verifiedRemote:verified.verified},actor);
  }catch(error){const message=error instanceof Error?error.message:"publishing_recovery_failed";try{transitionPublishingDelivery(db,id,{status:"ambiguous",errorCode:"provider_outcome_unresolved",errorMessage:message.slice(0,500)},actor);}catch{/* preserve original recovery error */}throw error;}
}

/** Rechecks a YouTube private upload without re-uploading bytes. */
export async function verifyPrivatePublishingDelivery(db:Database.Database,id:string,actor:OperatorPrincipal,expectedJobId:string){
  const {row,meta}=deliveryInputs(db,id);
  if(row.job_id!==expectedJobId)throw new Error("publishing_delivery_job_mismatch");
  if(row.status!=="processing"||!row.remote_video_id)throw new Error("publishing_delivery_not_processing");
  if(row.platform==="youtube"&&row.visibility==="private"){
    await checkPublishingAccount(db,row.account_id,actor);
    const token=getAccountToken(db,row.account_id,"youtube");
    const verified=await new YouTubePublisher().verify({token:String(token.accessToken??""),expectedChannelId:row.remote_account_id,remoteVideoId:row.remote_video_id,metadata:meta});
    return transitionPublishingDelivery(db,id,{status:verified.state==="staged"?"staged":"processing",remoteVideoId:row.remote_video_id,verifiedRemote:verified.verified},actor);
  }
  if(row.platform==="facebook"&&row.visibility==="draft"){
    await checkPublishingAccount(db,row.account_id,actor);
    const token=getAccountToken(db,row.account_id,"facebook");
    const verified=await new FacebookPublisher({graphApiVersion:metaGraphApiVersion()}).verifyDraft({pageId:row.remote_account_id,pageToken:String(token.accessToken??""),remoteVideoId:row.remote_video_id});
    return transitionPublishingDelivery(db,id,{status:verified.state==="draft"?"staged":"processing",remoteVideoId:row.remote_video_id,verifiedRemote:verified.verified},actor);
  }
  throw new Error("publishing_processing_verification_platform_unsupported");
}

/** Performs one bounded videos.list read and appends sanitized evidence without changing delivery state. */
export async function verifyYoutubePrivateMediaCompletion(db:Database.Database,id:string,actor:OperatorPrincipal,expectedJobId:string,inspect?:(input:{token:string;expectedChannelId:string;remoteVideoId:string;expectedMadeForKids:false})=>Promise<YoutubeMediaCompletionCheck>){
  const {row,meta}=deliveryInputs(db,id);if(row.job_id!==expectedJobId)throw new Error("publishing_delivery_job_mismatch");
  if(row.platform!=="youtube"||row.visibility!=="private"||row.status!=="ambiguous"||!row.remote_video_id)throw new Error("youtube_private_media_completion_delivery_ineligible");
  const checkpoint=readUploadCheckpoint(db,id);if(checkpoint?.recoveryOwner)throw new Error("youtube_private_media_completion_recovery_active");
  if(meta.madeForKids!==false)throw new Error("youtube_private_media_completion_audience_unverified");
  const tokenRecord=getAccountToken(db,row.account_id,"youtube"),token=String(tokenRecord.accessToken??"");if(!token)throw new Error("youtube_access_token_missing");
  const input={token,expectedChannelId:row.remote_account_id,remoteVideoId:row.remote_video_id,expectedMadeForKids:false as const};
  const check=await (inspect??(value=>new YouTubePublisher().verifyPrivateMediaCompletion(value)))(input);
  const evidence=recordYoutubePrivateMediaCompletionCheck(db,id,actor,check);
  return {...evidence,completionCode:evidence.completionVerified?"PRIVATE_MEDIA_COMPLETION_VERIFIED":"PRIVATE_MEDIA_COMPLETION_UNRESOLVED",deliveryStatusUnchanged:row.status,apiDisclosureLabel:evidence.studioAttestation==="attested"&&evidence.apiDisclosure==="missing"?"STUDIO_ATTESTED_API_UNOBSERVABLE":evidence.studioAttestation==="missing"?"STUDIO_ATTESTATION_MISSING":`API_DISCLOSURE_${String(evidence.apiDisclosure).toUpperCase()}`};
}

/** Read-only, exact-ID status read required before requesting a disclosure-correction review. */
export async function previewYoutubeDisclosureRepair(db:Database.Database,id:string,actor:OperatorPrincipal,expectedJobId:string,inspect?:(input:{token:string;expectedChannelId:string;videoId:string})=>Promise<import("./publishing-providers.js").YoutubeDisclosureRepairResource>){
 assertActiveOperator(db,actor);const {row}=deliveryInputs(db,id);if(row.job_id!==expectedJobId||row.platform!=="youtube"||row.status!=="ambiguous"||row.visibility!=="private"||!row.remote_video_id)throw new Error("youtube_disclosure_repair_delivery_not_eligible");
 const scopes=JSON.parse(String((db.prepare("SELECT scopes_json FROM publishing_accounts WHERE id=?").get(row.account_id) as any)?.scopes_json??"[]"));if(!scopes.includes("https://www.googleapis.com/auth/youtube.readonly"))throw new Error("youtube_readonly_scope_required_for_repair_preview");
 const token=getAccountToken(db,row.account_id,"youtube");if(typeof token.accessToken!=="string"||!token.accessToken)throw new Error("youtube_access_token_unavailable");if(token.expiresAt&&Date.parse(token.expiresAt)<=Date.now())throw new Error("youtube_access_token_expired_verify_account_first");
 const input={token:token.accessToken,expectedChannelId:row.remote_account_id,videoId:row.remote_video_id};const video=await (inspect??(value=>new YouTubePublisher().readDisclosureRepairTarget(value)))(input);return recordYoutubeDisclosureRepairPreview(db,{jobId:expectedJobId,deliveryId:id,videoId:row.remote_video_id,channelId:row.remote_account_id,video},actor);
}

type YoutubeDisclosureRepairOutcome={state:"verified"|"already_satisfied"|"failed"|"ambiguous";intentId:string;operationId:string;providerUpdatePerformed:boolean|null;reason:string|null;verifiedAt:string|null;result?:Record<string,unknown>;idempotent?:boolean};
type YoutubeRepairRunnerOptions={enabled:boolean;read?:(input:{token:string;expectedChannelId:string;videoId:string})=>Promise<YoutubeDisclosureRepairResource&{processingDetails?:{processingStatus?:string}}>;update?:(input:{token:string;request:ReturnType<typeof buildYoutubeDisclosureRepairRequest>})=>Promise<{httpStatus:number;acknowledgement?:Record<string,unknown>}>};
const REPAIR_MUTABLE_STATUS_KEYS=["privacyStatus","license","embeddable","publicStatsViewable","publishAt","selfDeclaredMadeForKids","madeForKids"] as const;
function statusSnapshot(status:Record<string,unknown>){return Object.fromEntries(REPAIR_MUTABLE_STATUS_KEYS.filter(key=>Object.hasOwn(status,key)).map(key=>[key,status[key]]));}
function repairSafeReason(value:unknown){const raw=value instanceof Error?value.message:"youtube_disclosure_repair_provider_failure";return /^[a-z0-9_:-]{1,160}$/iu.test(raw)?raw.split(":")[0]!:"youtube_disclosure_repair_provider_failure";}
function repairReadback(video:YoutubeDisclosureRepairResource&{processingDetails?:{processingStatus?:string}},expectedVideoId:string,expectedChannelId:string){const status=video.status??{},processingStatus=video.processingDetails?.processingStatus,disclosure=status.containsSyntheticMedia;return {videoId:video.id,channelId:video.snippet?.channelId,privacy:status.privacyStatus,selfDeclaredMadeForKids:status.selfDeclaredMadeForKids,madeForKids:status.madeForKids,uploadStatus:status.uploadStatus,processingStatus,apiDisclosure:disclosure===true?"verified_true":disclosure===false?"provider_false":disclosure===null?"null":"missing",valid:video.id===expectedVideoId&&video.snippet?.channelId===expectedChannelId&&status.privacyStatus==="private"&&status.selfDeclaredMadeForKids===false&&(status.madeForKids===undefined||status.madeForKids===false)&&status.uploadStatus==="processed"&&processingStatus==="succeeded"&&disclosure===true};}

/** Executes one separately authorized, exact-video PRIVATE status repair. Any uncertain write is never retried. */
export async function executeYoutubeDisclosureRepair(db:Database.Database,input:{jobId:string;deliveryId:string;intentId:string;videoId:string;channelId:string;confirmedVideoId:string;authorizeProviderWrite:boolean},actor:OperatorPrincipal,options:YoutubeRepairRunnerOptions):Promise<YoutubeDisclosureRepairOutcome>{
 assertActiveOperator(db,actor);if(!options.enabled)throw new Error("youtube_disclosure_repair_execution_disabled");const accountRow=db.prepare("SELECT d.account_id,a.token_expires_at FROM publishing_deliveries d JOIN publishing_accounts a ON a.id=d.account_id WHERE d.id=?").get(input.deliveryId) as {account_id:string;token_expires_at:string|null}|undefined;if(!accountRow)throw new Error("publishing_delivery_missing");if(!accountRow.token_expires_at||!Number.isFinite(Date.parse(accountRow.token_expires_at))||Date.parse(accountRow.token_expires_at)<=Date.now())throw new Error("youtube_access_token_expired_verify_account_first");const tokenRecord=getAccountToken(db,accountRow.account_id,"youtube"),token=String(tokenRecord.accessToken??"");if(!token)throw new Error("youtube_access_token_missing");
 const reservation=reserveYoutubeDisclosureRepairExecution(db,input,actor,options.enabled);if("idempotent" in reservation&&reservation.idempotent)return reservation as YoutubeDisclosureRepairOutcome;
 const operationId=reservation.operationId;
 const finish= (outcome:"verified"|"already_satisfied"|"failed"|"ambiguous",reason:string|null,providerUpdatePerformed:boolean|null,result?:Record<string,unknown>,httpStatus?:number)=>recordYoutubeDisclosureRepairExecutionOutcome(db,{jobId:input.jobId,deliveryId:input.deliveryId,intentId:input.intentId,operationId,videoId:input.videoId,channelId:input.channelId,outcome,...(reason?{reason}:{}),providerUpdatePerformed,...(httpStatus?{httpStatus}:{}),...(result?{result}:{})},actor) as YoutubeDisclosureRepairOutcome;
 const read=options.read??(value=>new YouTubePublisher().readDisclosureRepairExecutionTarget(value));let current:YoutubeDisclosureRepairResource&{processingDetails?:{processingStatus?:string}};
 try{current=await read({token,expectedChannelId:input.channelId,videoId:input.videoId});}catch(error){return finish("failed",repairSafeReason(error),false);}
 const intent=reservation as typeof reservation&{beforeStatus:Record<string,unknown>;proposedRequest:unknown};const approvedBefore=statusSnapshot(intent.beforeStatus),freshBefore=statusSnapshot(current.status??{}),status=current.status??{},processingStatus=current.processingDetails?.processingStatus;
 const stableWithoutDisclosure=JSON.stringify(approvedBefore)===JSON.stringify(freshBefore)&&status.privacyStatus==="private"&&status.selfDeclaredMadeForKids===false&&(status.madeForKids===undefined||status.madeForKids===false)&&status.uploadStatus==="processed"&&processingStatus==="succeeded";
 if(!stableWithoutDisclosure)return finish("failed","youtube_disclosure_repair_preflight_snapshot_changed",false,{videoId:current.id,channelId:current.snippet?.channelId,privacy:status.privacyStatus,selfDeclaredMadeForKids:status.selfDeclaredMadeForKids,madeForKids:status.madeForKids??null,uploadStatus:status.uploadStatus,processingStatus:processingStatus??null,apiDisclosure:status.containsSyntheticMedia===true?"verified_true":status.containsSyntheticMedia===false?"provider_false":"missing"});
 if(status.containsSyntheticMedia===true){const satisfied=repairReadback(current,input.videoId,input.channelId);if(!satisfied.valid)return finish("failed","youtube_disclosure_repair_existing_value_not_fully_verified",false,satisfied);return finish("already_satisfied",null,false,{...satisfied,apiDisclosure:"verified_true"});}
 let request:ReturnType<typeof buildYoutubeDisclosureRepairRequest>;try{request=buildYoutubeDisclosureRepairRequest({video:current,expectedVideoId:input.videoId,expectedChannelId:input.channelId});}catch(error){return finish("failed",repairSafeReason(error),false,{videoId:current.id,channelId:current.snippet?.channelId,privacy:status.privacyStatus,selfDeclaredMadeForKids:status.selfDeclaredMadeForKids,uploadStatus:status.uploadStatus,processingStatus:processingStatus??null});}
 if(JSON.stringify(request)!==JSON.stringify(intent.proposedRequest))return finish("failed","youtube_disclosure_repair_approved_status_snapshot_changed",false,{videoId:current.id,channelId:current.snippet?.channelId,privacy:status.privacyStatus,selfDeclaredMadeForKids:status.selfDeclaredMadeForKids,uploadStatus:status.uploadStatus,processingStatus:processingStatus??null});
  try{recordYoutubeDisclosureRepairUpdateStarted(db,{jobId:input.jobId,deliveryId:input.deliveryId,intentId:input.intentId,operationId,videoId:input.videoId,channelId:input.channelId},actor);}catch(error){return finish("failed",repairSafeReason(error),false);}
 const update=options.update??(value=>new YouTubePublisher().updateDisclosureRepair(value));let updateResult:{httpStatus:number;acknowledgement?:Record<string,unknown>};try{updateResult=await update({token,request});}catch(error){const reason=repairSafeReason(error),statusCode=/youtube_disclosure_repair_update_http_(\d{3})/u.exec(reason)?.[1],code=statusCode?Number(statusCode):null;const rejected=code!==null&&code>=400&&code<500&&code!==408&&code!==429,outcome=rejected?"failed":"ambiguous";return finish(outcome,reason,rejected?false:null,undefined,code??undefined);}
 let after:YoutubeDisclosureRepairResource&{processingDetails?:{processingStatus?:string}};try{after=await read({token,expectedChannelId:input.channelId,videoId:input.videoId});}catch(error){return finish("ambiguous",repairSafeReason(error),true,{updateAcknowledgement:updateResult.acknowledgement??null},updateResult.httpStatus);}
 const verified=repairReadback(after,input.videoId,input.channelId),result={...verified,updateAcknowledgement:updateResult.acknowledgement??null};if(!verified.valid)return finish("ambiguous",verified.apiDisclosure==="missing"?"youtube_disclosure_repair_readback_disclosure_missing":"youtube_disclosure_repair_readback_not_verified",true,result,updateResult.httpStatus);
 return finish("verified",null,true,{...result,apiDisclosure:"verified_true"},updateResult.httpStatus);
}

/** Performs a single read-only Meta status lookup for the exact existing ambiguous Reel. */
export async function inspectAmbiguousFacebookReel(db:Database.Database,id:string,actor:OperatorPrincipal,expectedJobId:string,inspect?:(input:{pageToken:string;remoteVideoId:string})=>Promise<FacebookReelStatusObservation>){
  assertActiveOperator(db,actor);
  const {row}=deliveryInputs(db,id);
  if(row.job_id!==expectedJobId)throw new Error("publishing_delivery_job_mismatch");
  if(row.platform!=="facebook"||row.visibility!=="draft"||row.status!=="ambiguous"||row.remote_account_id!=="1338172732710292"||!row.remote_video_id)throw new Error("facebook_reel_status_check_delivery_ineligible");
  const checkpoint=readUploadCheckpoint(db,id);
  if(!checkpoint||(checkpoint.remoteVideoId!==null&&checkpoint.remoteVideoId!==row.remote_video_id))throw new Error("facebook_reel_status_check_checkpoint_identity_mismatch");
  if(checkpoint?.recoveryOwner)throw new Error("facebook_reel_status_check_recovery_active");
  const tokenRecord=getAccountToken(db,row.account_id,"facebook"),pageToken=String(tokenRecord.accessToken??"");
  if(!pageToken)throw new Error("facebook_page_access_token_missing");
  const observe=inspect??(input=>new FacebookPublisher({graphApiVersion:metaGraphApiVersion()}).inspectReelStatus(input));
  const observation=await observe({pageToken,remoteVideoId:row.remote_video_id});
  return recordFacebookReelStatusCheck(db,id,actor,observation);
}
