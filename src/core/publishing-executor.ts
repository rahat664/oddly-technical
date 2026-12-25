import type { PublicReleaseExecutionIdentity } from "./publishing.js";
import type Database from "better-sqlite3";
import type { OperatorPrincipal } from "../operator/api/auth.js";
import { getQueueBoundReleaseIntent, markPublicReleaseExecutionStarted, recordPublicReleaseExecutionOutcome, reservePublicReleaseExecution, transitionPublishingDelivery } from "./publishing.js";
import { recordQueueProviderOutcome } from "./publishing-queue.js";

export type PublishingExecutionMode = "DRY_RUN" | "REVIEW_REQUIRED" | "PREAPPROVED_AUTOMATION";
export type ProviderExecutionResult = { remoteVideoId: string; destinationId: string; visibility: "public"; url?: string };
export interface PublicationExecutorAdapter {
  readonly platform: "youtube" | "facebook";
  execute(input: PublicReleaseExecutionIdentity): Promise<ProviderExecutionResult>;
  verify(input: PublicReleaseExecutionIdentity, result: ProviderExecutionResult): Promise<ProviderExecutionResult>;
}
export interface PublicationExecutionStore {
  /** Must atomically persist the exact binding and single-flight intent before provider effects. */
  reserve(input: PublicReleaseExecutionIdentity): Promise<{ operationId: string; expiresAt: string }>;
  /** Durable write-start audit immediately before entering a provider adapter. */
  start(input:{jobId:string;deliveryId:string;operationId:string}):Promise<void>;
  /** Append-only outcome; ambiguous reservations must never be released for a blind retry. */
  finish(input: { operationId: string; outcome: "verified" | "failed_before_write" | "ambiguous"; reason: string; evidence?: ProviderExecutionResult }): Promise<void>;
}
/** Uses the existing append-only publishing audit and audited release-intent checks. */
export function createSqlitePublicationExecutionStore(db:Database.Database,actor:OperatorPrincipal):PublicationExecutionStore {
  return {
    async reserve(input){
      const approval=db.prepare("SELECT payload_json FROM publishing_audit_events WHERE delivery_id=? AND event_type='publishing_release_intent_approved' ORDER BY created_at DESC,rowid DESC LIMIT 1").get(input.deliveryId) as {payload_json:string}|undefined;let expiresAt:string|undefined;try{const payload=approval?JSON.parse(approval.payload_json):null;if(payload?.intentId===input.intentId&&typeof payload.expiresAt==="string")expiresAt=payload.expiresAt;}catch{/* reject malformed immutable authorization */}
      if(!expiresAt||Date.parse(expiresAt)<=Date.now())throw new Error("publishing_release_approval_expired");
      const reservation=reservePublicReleaseExecution(db,input,actor);
      return{operationId:reservation.operationId,expiresAt};
    },
    async start(input){markPublicReleaseExecutionStarted(db,input,actor);},
    async finish(input){
      const event=db.prepare("SELECT delivery_id,payload_json FROM publishing_audit_events WHERE event_type='publishing_release_execution_reserved' AND payload_json LIKE ? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(`%${input.operationId}%`) as {delivery_id:string;payload_json:string}|undefined;let reservation:any;try{reservation=event?JSON.parse(event.payload_json):null}catch{reservation=null;}
      if(!reservation||reservation.operationId!==input.operationId)throw new Error("publishing_release_execution_reservation_missing");
      recordPublicReleaseExecutionOutcome(db,{jobId:reservation.jobId,deliveryId:reservation.deliveryId,operationId:input.operationId,outcome:input.outcome==="verified"?"completed":input.outcome==="ambiguous"?"ambiguous":"failed",remoteVideoId:input.evidence?.remoteVideoId??null,destinationId:input.evidence?.destinationId??null,visibility:input.evidence?.visibility??null,reason:input.reason},actor);
    }
  };
}
export type PublicationExecutorConfig = { mode: PublishingExecutionMode; liveDispatchEnabled: boolean; store: PublicationExecutionStore; adapters: Partial<Record<"youtube" | "facebook", PublicationExecutorAdapter>>; now?: () => Date };

const validIdentity = (x: PublicReleaseExecutionIdentity) => Boolean(x.jobId && x.deliveryId && x.intentId && x.remoteVideoId && x.destinationId && x.artifactId && /^[a-f\d]{64}$/iu.test(x.artifactSha256) && x.metadataRevisionId && (Boolean(x.queueItemId)===Boolean(x.scheduledAt)));

/** Dependency-injected release coordinator. Production callers keep liveDispatchEnabled=false. */
export async function executeAuthorizedPublication(input: PublicReleaseExecutionIdentity, config: PublicationExecutorConfig): Promise<{ state: "dry_run" | "verified" | "blocked" | "ambiguous"; operationId?: string; reason?: string; evidence?: ProviderExecutionResult }> {
  if (!validIdentity(input)) return { state: "blocked", reason: "publication_binding_invalid" };
  if (config.mode === "DRY_RUN") return { state: "dry_run", reason: "provider_execution_disabled_in_dry_run" };
  if (!config.liveDispatchEnabled) return { state: "blocked", reason: "provider_execution_disabled" };
  const adapter = config.adapters[input.platform];
  if (!adapter || adapter.platform !== input.platform) return { state: "blocked", reason: "provider_adapter_unavailable" };
  const now = config.now?.() ?? new Date();
  const reservation = await config.store.reserve(input);
  if (!reservation.operationId || Date.parse(reservation.expiresAt) <= now.getTime()) return { state: "blocked", reason: "publication_reservation_expired" };
  let writeStarted = false;
  try {
    await config.store.start({jobId:input.jobId,deliveryId:input.deliveryId,operationId:reservation.operationId});
    writeStarted = true;
    const result = await adapter.execute(input);
    if (result.remoteVideoId !== input.remoteVideoId || result.destinationId !== input.destinationId || result.visibility !== "public") throw new Error("publication_provider_identity_or_visibility_mismatch");
    const verified = await adapter.verify(input, result);
    if (verified.remoteVideoId !== input.remoteVideoId || verified.destinationId !== input.destinationId || verified.visibility !== "public") throw new Error("publication_provider_readback_not_verified");
    await config.store.finish({ operationId: reservation.operationId, outcome: "verified", reason: "provider_readback_verified", evidence: verified });
    return { state: "verified", operationId: reservation.operationId, evidence: verified };
  } catch (error) {
    const reason = error instanceof Error && /^[a-z0-9_:-]{1,160}$/iu.test(error.message) ? error.message : "provider_outcome_unknown";
    const outcome = writeStarted ? "ambiguous" : "failed_before_write";
    await config.store.finish({ operationId: reservation.operationId, outcome, reason });
    return { state: outcome === "ambiguous" ? "ambiguous" : "blocked", operationId: reservation.operationId, reason };
  }
}

export type QueueReleaseDispatchResult={state:"verified"|"blocked"|"ambiguous";reason?:string;operationId?:string;remoteVideoId?:string;destinationId?:string;visibility?:string;url?:string};
/** Explicitly injected queue dispatch seam. Production scheduler construction never creates this dispatcher. */
export function createQueuePublicationDispatcher(db:Database.Database,config:{actor:OperatorPrincipal;adapters:PublicationExecutorConfig["adapters"];liveDispatchEnabled:boolean;now?:()=>Date}) {
  return async (queueItemId:string,workerId:string,now:Date):Promise<QueueReleaseDispatchResult>=>{
    const row=db.prepare("SELECT q.*,d.status delivery_status,d.visibility delivery_visibility,d.remote_video_id delivery_remote_id,d.source_sha256 delivery_sha256,a.remote_account_id,d.account_id FROM publishing_queue_items q JOIN publishing_deliveries d ON d.id=q.delivery_id JOIN publishing_accounts a ON a.id=d.account_id WHERE q.id=?").get(queueItemId) as any;
    if(!row||row.state!=="preflight_verification"||row.lease_owner!==workerId||Date.parse(row.lease_expires_at)<=now.getTime()||Date.parse(row.scheduled_at)>now.getTime())return{state:"blocked",reason:"publishing_queue_binding_or_due_state_invalid"};
    const authorization=getQueueBoundReleaseIntent(db,queueItemId);
    if(!authorization||!authorization.exactBinding||authorization.state!=="approved"||Date.parse(authorization.expiresAt)<=now.getTime())return{state:"blocked",reason:"queue_release_authorization_missing_expired_or_stale"};
    if(row.delivery_status!=="staged"||row.delivery_remote_id!==row.remote_video_id||row.delivery_visibility!==(row.platform==="youtube"?"private":"draft")||row.delivery_sha256!==row.source_sha256||row.remote_account_id!==row.destination_id)return{state:"blocked",reason:"publishing_queue_delivery_binding_changed"};
    if(row.content_mode==="repurposed_short"){
      const parent=db.prepare("SELECT d.status,d.remote_video_id,d.verified_at,j.content_type FROM publishing_deliveries d JOIN jobs j ON j.id=d.job_id WHERE d.id=?").get(row.parent_delivery_id) as any;
      if(!parent||parent.content_type!=="long_form"||parent.status!=="published"||!parent.verified_at||parent.remote_video_id!==row.parent_remote_video_id)return{state:"blocked",reason:"repurposed_short_parent_not_verified_public"};
    }
    const identity:PublicReleaseExecutionIdentity={jobId:row.job_id,deliveryId:row.delivery_id,intentId:authorization.id,platform:row.platform,remoteVideoId:row.remote_video_id,destinationId:row.destination_id,artifactId:row.source_artifact_id,artifactSha256:row.source_sha256,metadataRevisionId:row.metadata_revision_id,contentMode:row.content_mode,queueItemId:row.id,scheduledAt:row.scheduled_at};
    const store=createSqlitePublicationExecutionStore(db,config.actor);
    store.start=async(input)=>{const tx=db.transaction(()=>{markPublicReleaseExecutionStarted(db,input,config.actor);db.prepare("INSERT INTO publishing_queue_events(id,queue_item_id,job_id,delivery_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?,?,?)").run(crypto.randomUUID(),queueItemId,row.job_id,row.delivery_id,"publishing_queue_provider_write_started",JSON.stringify({operationId:input.operationId,workerId,providerWriteStarted:true,remoteVideoId:row.remote_video_id,destinationId:row.destination_id}),now.toISOString());});tx.immediate();};
    const result=await executeAuthorizedPublication(identity,{mode:"REVIEW_REQUIRED",liveDispatchEnabled:config.liveDispatchEnabled,store,adapters:config.adapters,now:config.now??(()=>now)});
    if(result.state==="verified"&&result.evidence){const tx=db.transaction(()=>{transitionPublishingDelivery(db,row.delivery_id,{status:"published",remoteVideoId:result.evidence!.remoteVideoId,visibility:"public",verifiedRemote:{id:result.evidence!.remoteVideoId,destinationId:result.evidence!.destinationId,visibility:"public",source:"queue_release_readback"}},config.actor);recordQueueProviderOutcome(db,{id:queueItemId,workerId,outcome:"verified_published",remoteVideoId:result.evidence!.remoteVideoId,destinationId:result.evidence!.destinationId,visibility:"public",publicationUrl:result.evidence!.url??null},now);});tx.immediate();return{state:"verified",...(result.operationId?{operationId:result.operationId}:{}),remoteVideoId:result.evidence.remoteVideoId,destinationId:result.evidence.destinationId,visibility:"public",...(result.evidence.url?{url:result.evidence.url}:{})};}
    if(result.state==="ambiguous"){const reason=result.reason??"provider_outcome_unknown";const tx=db.transaction(()=>{transitionPublishingDelivery(db,row.delivery_id,{status:"ambiguous",errorCode:reason,errorMessage:reason},config.actor);recordQueueProviderOutcome(db,{id:queueItemId,workerId,outcome:"ambiguous",errorCode:reason},now);});tx.immediate();return{state:"ambiguous",reason,...(result.operationId?{operationId:result.operationId}:{})};}
    const reason=result.reason??"publication_dispatch_blocked";recordQueueProviderOutcome(db,{id:queueItemId,workerId,outcome:"blocked",errorCode:reason},now);return{state:"blocked",reason,...(result.operationId?{operationId:result.operationId}:{})};
  };
}
