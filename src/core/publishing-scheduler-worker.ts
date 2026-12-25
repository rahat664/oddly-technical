import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { hasFacebookNewReelDeliverySchema, hasFacebookNewReelQueueSchema, hasPublishingQueueSchema, hasPublishingSchedulerWorkerSchema } from "../db/publishing-queue-schema.js";
import { assertProductionApproved, checkedArtifact, getPublicReleaseReadiness, getQueueBoundReleaseIntent } from "./publishing.js";
import { getFacebookNewReelAuthorization } from "./facebook-reel-queue.js";

export type SchedulerWorkerConfig = {
  enabled: boolean;
  pollIntervalSeconds: number;
  maxConcurrentClaims: number;
  leaseDurationSeconds: number;
  readOnlyRetryLimit: number;
  missedSchedulePolicy: "hold_for_review" | "dry_run_catch_up";
  providerExecutionAuthorized: boolean;
};
export type SchedulerCycleResult = { polledAt: string; claimed: number; simulated: number; blocked: number; skipped: number; recovered: number; warnings: string[] };
const iso=(date:Date)=>date.toISOString();
const id=()=>crypto.randomUUID();
const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));

function boundedInt(raw:string|undefined,fallback:number,min:number,max:number,name:string){
  if(raw===undefined||raw==="")return fallback;
  const value=Number(raw);if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error(`scheduler_config_invalid:${name}`);return value;
}
export function schedulerWorkerConfigFromEnv(env:NodeJS.ProcessEnv=process.env):SchedulerWorkerConfig{
  const enabled=env.SCHEDULER_ENABLED==="true";
  const policy=env.SCHEDULER_MISSED_POLICY??"hold_for_review";
  if(policy!=="hold_for_review"&&policy!=="dry_run_catch_up")throw new Error("scheduler_config_invalid:SCHEDULER_MISSED_POLICY");
  const pollIntervalSeconds=boundedInt(env.SCHEDULER_POLL_INTERVAL_SECONDS,30,5,300,"SCHEDULER_POLL_INTERVAL_SECONDS"),leaseDurationSeconds=boundedInt(env.SCHEDULER_LEASE_DURATION_SECONDS,90,30,600,"SCHEDULER_LEASE_DURATION_SECONDS");
  if(leaseDurationSeconds<pollIntervalSeconds*2)throw new Error("scheduler_config_invalid:lease_must_cover_two_poll_intervals");
  return {enabled,pollIntervalSeconds,maxConcurrentClaims:boundedInt(env.SCHEDULER_MAX_CONCURRENT_CLAIMS,1,1,8,"SCHEDULER_MAX_CONCURRENT_CLAIMS"),leaseDurationSeconds,readOnlyRetryLimit:boundedInt(env.SCHEDULER_READ_ONLY_RETRY_LIMIT,1,0,3,"SCHEDULER_READ_ONLY_RETRY_LIMIT"),missedSchedulePolicy:policy,providerExecutionAuthorized:env.OPERATOR_ACTIONS_ENABLED==="true"&&env.OPERATOR_EXECUTION_ENABLED==="true"&&env.PUBLISHING_PROVIDER_EXECUTION_ENABLED==="true"&&env.HARNESS_PUBLIC_PUBLISHING_ENABLED==="true"};
}
function globalAudit(db:Database.Database,type:string,payload:unknown,at:string){db.prepare("INSERT INTO publishing_audit_events(id,event_type,payload_json,created_at) VALUES(?,?,?,?)").run(id(),type,JSON.stringify(payload),at);}
function queueEvent(db:Database.Database,row:any,type:string,payload:unknown,at:string){db.prepare("INSERT INTO publishing_queue_events(id,queue_item_id,job_id,delivery_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?,?,?)").run(id(),row.id,row.job_id,row.delivery_id,type,JSON.stringify(payload),at);}

/** Acquires one fenced, durable local-worker lease. A second process cannot share it. */
export function acquireSchedulerWorkerLease(db:Database.Database,input:{workerId:string;processId:number;now:Date;leaseDurationSeconds:number;config:SchedulerWorkerConfig}){
  if(!hasPublishingSchedulerWorkerSchema(db))throw new Error("publishing_scheduler_worker_schema_unavailable");
  const tx=db.transaction(()=>{
    const row=db.prepare("SELECT * FROM publishing_scheduler_worker_state WHERE id='local'").get() as any;
    if(!row)throw new Error("publishing_scheduler_worker_state_missing");
    const expiry=row.lease_expires_at?Date.parse(row.lease_expires_at):0;
    if(row.worker_id&&row.worker_id!==input.workerId&&expiry>input.now.getTime())return {acquired:false as const,workerId:row.worker_id,leaseExpiresAt:row.lease_expires_at};
    const takeover=Boolean(row.worker_id&&row.worker_id!==input.workerId);
    const generation=Number(row.generation)+(takeover?1:row.worker_id===input.workerId?0:1);
    const at=iso(input.now),until=iso(new Date(input.now.getTime()+input.leaseDurationSeconds*1000));
    db.prepare("UPDATE publishing_scheduler_worker_state SET worker_id=?,process_id=?,generation=?,lease_expires_at=?,heartbeat_at=?,poll_interval_seconds=?,max_concurrent_claims=?,lease_duration_seconds=?,read_only_retry_limit=?,missed_schedule_policy=?,updated_at=? WHERE id='local'").run(input.workerId,input.processId,generation,until,at,input.config.pollIntervalSeconds,input.config.maxConcurrentClaims,input.leaseDurationSeconds,input.config.readOnlyRetryLimit,input.config.missedSchedulePolicy,at);
    globalAudit(db,takeover?"publishing_scheduler_worker_lease_recovered":"publishing_scheduler_worker_started",{workerId:input.workerId,processId:input.processId,generation,previousWorkerId:takeover?row.worker_id:null,previousHeartbeatAt:takeover?row.heartbeat_at:null,providerWritesEnabled:false},at);
    return {acquired:true as const,workerId:input.workerId,generation,leaseExpiresAt:until,previousWorkerId:takeover?String(row.worker_id):null,lastPollAt:row.last_poll_at?String(row.last_poll_at):null};
  });
  return tx.immediate();
}

export function heartbeatSchedulerWorker(db:Database.Database,input:{workerId:string;generation:number;now:Date;leaseDurationSeconds:number;lastPollAt?:string|null;cycleResult?:SchedulerCycleResult|null;errorCode?:string|null}){
  const at=iso(input.now),until=iso(new Date(input.now.getTime()+input.leaseDurationSeconds*1000));
  const changed=db.prepare("UPDATE publishing_scheduler_worker_state SET lease_expires_at=?,heartbeat_at=?,last_poll_at=COALESCE(?,last_poll_at),last_cycle_at=COALESCE(?,last_cycle_at),last_cycle_result=COALESCE(?,last_cycle_result),last_error_code=?,updated_at=? WHERE id='local' AND worker_id=? AND generation=?").run(until,at,input.lastPollAt??null,input.cycleResult?.polledAt??null,input.cycleResult?JSON.stringify(input.cycleResult):null,input.errorCode??null,at,input.workerId,input.generation).changes;
  if(changed!==1)throw new Error("publishing_scheduler_worker_lease_lost");return until;
}

export function releaseSchedulerWorkerLease(db:Database.Database,input:{workerId:string;generation:number;now:Date;result?:SchedulerCycleResult|null}){
  const at=iso(input.now);const tx=db.transaction(()=>{const changed=db.prepare("UPDATE publishing_scheduler_worker_state SET worker_id=NULL,process_id=NULL,lease_expires_at=NULL,heartbeat_at=?,last_cycle_at=COALESCE(?,last_cycle_at),last_cycle_result=COALESCE(?,last_cycle_result),updated_at=? WHERE id='local' AND worker_id=? AND generation=?").run(at,input.result?.polledAt??null,input.result?JSON.stringify(input.result):null,at,input.workerId,input.generation).changes;if(changed!==1)return false;globalAudit(db,"publishing_scheduler_worker_stopped",{workerId:input.workerId,generation:input.generation,providerWritesEnabled:false},at);return true;});return tx.immediate();
}

function dispatchKey(row:any){return crypto.createHash("sha256").update([row.id,row.scheduled_at,row.source_sha256,row.metadata_revision_id].join("\0")).digest("hex");}
function hasSameScheduleDryRun(db:Database.Database,row:any,key:string){const events=db.prepare("SELECT payload_json FROM publishing_queue_events WHERE queue_item_id=? AND event_type='publishing_queue_dry_run_result' ORDER BY created_at DESC").all(row.id) as {payload_json:string}[];return events.some(event=>{try{return JSON.parse(event.payload_json).dispatchKey===key;}catch{return false;}});}

/** Atomically recovers only known dry-run leases and claims one due scheduled row. */
export function claimDueDryRunQueueItem(db:Database.Database,input:{workerId:string;generation:number;now:Date;leaseDurationSeconds:number;maxConcurrentClaims:number;providerExecutionEnabled?:boolean}){
  if(!hasPublishingSchedulerWorkerSchema(db))throw new Error("publishing_scheduler_worker_schema_unavailable");
  const tx=db.transaction(()=>{
    const workerLease=db.prepare("SELECT worker_id,generation,lease_expires_at FROM publishing_scheduler_worker_state WHERE id='local'").get() as any;
    if(!workerLease||workerLease.worker_id!==input.workerId||workerLease.generation!==input.generation||Date.parse(workerLease.lease_expires_at)<=input.now.getTime())return null;
    const cfg=db.prepare("SELECT mode,scheduler_enabled,public_execution_enabled FROM publishing_scheduler_config WHERE id='local'").get() as any;
    if(!cfg||cfg.scheduler_enabled!==1||cfg.public_execution_enabled!==(input.providerExecutionEnabled?1:0)||!(["DRY_RUN","REVIEW_REQUIRED"].includes(cfg.mode))||(input.providerExecutionEnabled&&cfg.mode!=="REVIEW_REQUIRED"))return null;
    const active=(db.prepare("SELECT count(*) n FROM publishing_queue_items WHERE state='preflight_verification' AND lease_expires_at>? AND lease_owner LIKE 'scheduler-dry-run:%'").get(iso(input.now)) as any).n as number;
    if(active>=input.maxConcurrentClaims)return null;
    const rowsSql=hasFacebookNewReelDeliverySchema(db)?`SELECT * FROM publishing_queue_items WHERE scheduled_at<=? AND (
      state='scheduled' OR
      (platform='facebook' AND reel_delivery_state IN ('UPLOAD_PENDING','UPLOAD_RESERVED','UPLOADING','UPLOAD_CONFIRMED','FINISH_RESERVED','PROCESSING','VERIFY_PENDING') AND state IN ('uploading','processing'))
    ) ORDER BY scheduled_at,sequence_number,platform,id LIMIT 200`:`SELECT * FROM publishing_queue_items WHERE state='scheduled' AND scheduled_at<=? ORDER BY scheduled_at,sequence_number,platform,id LIMIT 200`;
    const rows=db.prepare(rowsSql).all(iso(input.now)) as any[];
    const row=rows.find(candidate=>!hasSameScheduleDryRun(db,candidate,dispatchKey(candidate)));
    if(!row)return null;
    const owner=`scheduler-dry-run:${input.workerId}`;const until=iso(new Date(input.now.getTime()+input.leaseDurationSeconds*1000));
    const reelSchema=hasFacebookNewReelQueueSchema(db),localReel=reelSchema&&row.platform==="facebook"&&["AUTHORIZED_AND_SCHEDULED","REMOTE_SESSION_CREATED","UPLOAD_PENDING","FINISH_PENDING"].includes(row.reel_lifecycle_state),startsNewSession=localReel&&row.reel_lifecycle_state==="AUTHORIZED_AND_SCHEDULED";
    const claimSql=reelSchema?"UPDATE publishing_queue_items SET state='preflight_verification',reel_lifecycle_state=CASE WHEN ? THEN 'PREFLIGHT' ELSE reel_lifecycle_state END,lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=? AND state='scheduled'":"UPDATE publishing_queue_items SET state='preflight_verification',lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=? AND state='scheduled'";
    const changed=(reelSchema?db.prepare(claimSql).run(startsNewSession?1:0,owner,until,iso(input.now),row.id):db.prepare(claimSql).run(owner,until,iso(input.now),row.id)).changes;if(changed!==1)return null;
    const claimed={...row,state:"preflight_verification",...(startsNewSession?{reel_lifecycle_state:"PREFLIGHT"}:{}),lease_owner:owner,lease_expires_at:until};queueEvent(db,claimed,"publishing_scheduler_dry_run_claimed",{workerId:input.workerId,leaseExpiresAt:until,providerWriteStarted:false,dispatchKey:dispatchKey(row),facebookReelContinuation:localReel&&!startsNewSession},iso(input.now));return claimed;
  });return tx.immediate();
}

export function recoverExpiredDryRunQueueClaims(db:Database.Database,now:Date){
  const tx=db.transaction(()=>{const expired=db.prepare("SELECT q.* FROM publishing_queue_items q WHERE q.state='preflight_verification' AND q.lease_expires_at<=?").all(iso(now)) as any[];let recovered=0,ambiguous=0;
    for(const row of expired){const last=db.prepare("SELECT event_type,payload_json FROM publishing_queue_events WHERE queue_item_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(row.id) as any;let dryRunLease=false;try{dryRunLease=last?.event_type==="publishing_scheduler_dry_run_claimed"&&JSON.parse(last.payload_json).providerWriteStarted===false;}catch{/* conservative */}
      if(dryRunLease){const reelSchema=hasFacebookNewReelQueueSchema(db),localPreflight=reelSchema&&row.platform==="facebook"&&row.reel_lifecycle_state==="PREFLIGHT";if(reelSchema)db.prepare("UPDATE publishing_queue_items SET state='scheduled',reel_lifecycle_state=CASE WHEN ? THEN 'AUTHORIZED_AND_SCHEDULED' ELSE reel_lifecycle_state END,lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=? AND state='preflight_verification'").run(localPreflight?1:0,iso(now),row.id);else db.prepare("UPDATE publishing_queue_items SET state='scheduled',lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=? AND state='preflight_verification'").run(iso(now),row.id);queueEvent(db,row,"publishing_scheduler_dry_run_lease_recovered",{priorWorkerId:row.lease_owner,expiredAt:row.lease_expires_at,providerWriteStarted:false,facebookLifecycleRecovered:localPreflight},iso(now));recovered++;}
      else{const reelSchema=hasFacebookNewReelQueueSchema(db),reelStartReserved=reelSchema&&row.platform==="facebook"&&row.reel_lifecycle_state==="START_RESERVED";if(reelSchema)db.prepare("UPDATE publishing_queue_items SET state='ambiguous',reel_lifecycle_state=CASE WHEN ? THEN 'START_AMBIGUOUS' ELSE reel_lifecycle_state END,lease_owner=NULL,lease_expires_at=NULL,last_error_code=?,updated_at=? WHERE id=? AND state='preflight_verification'").run(reelStartReserved?1:0,reelStartReserved?"facebook_reel_start_response_unknown":"unrecognized_expired_scheduler_lease",iso(now),row.id);else db.prepare("UPDATE publishing_queue_items SET state='ambiguous',lease_owner=NULL,lease_expires_at=NULL,last_error_code=?,updated_at=? WHERE id=? AND state='preflight_verification'").run("unrecognized_expired_scheduler_lease",iso(now),row.id);if(reelStartReserved)db.prepare("UPDATE publishing_deliveries SET status='ambiguous',error_code='facebook_reel_start_response_unknown',error_message='facebook_reel_start_response_unknown',updated_at=? WHERE id=? AND status='uploading' AND remote_video_id IS NULL").run(iso(now),row.delivery_id);queueEvent(db,row,reelStartReserved?"facebook_reel_start_ambiguous":"publishing_scheduler_lease_ambiguous",{priorWorkerId:row.lease_owner,expiredAt:row.lease_expires_at,reason:reelStartReserved?"facebook_reel_start_response_unknown":"lease_owner_not_verified_as_dry_run",providerWriteMayHaveOccurred:reelStartReserved,providerWriteStarted:reelStartReserved?"unknown":"unknown",retryAllowed:false},iso(now));ambiguous++;}}
    return{recovered,ambiguous};});return tx.immediate();
}

function preflightDryRun(db:Database.Database,row:any,now:Date,mode:string,providerDispatcher=false){
  const blockers=new Set<string>();
  try{
    const current=db.prepare("SELECT d.id,d.job_id,d.source_artifact_id,d.source_sha256,d.platform,d.account_id,d.metadata_revision_id,d.status,d.visibility,d.remote_video_id,a.remote_account_id,a.status account_status,a.tasks_json,m.status metadata_status,m.audience_json,m.synthetic_media_decision,j.content_type FROM publishing_deliveries d JOIN publishing_accounts a ON a.id=d.account_id JOIN publishing_metadata_revisions m ON m.id=d.metadata_revision_id JOIN jobs j ON j.id=d.job_id WHERE d.id=?").get(row.delivery_id) as any;
    if(!current){blockers.add("delivery_missing");return [...blockers];}
    const newFacebookReel=providerDispatcher&&row.platform==="facebook"&&["PREFLIGHT","REMOTE_SESSION_CREATED","UPLOAD_PENDING","FINISH_PENDING"].includes(row.reel_lifecycle_state),continuingFacebookReel=newFacebookReel&&Boolean(row.remote_video_id)&&row.remote_video_id===current.remote_video_id&&["uploading","processing"].includes(current.status);
    if(current.job_id!==row.job_id||current.platform!==row.platform||current.account_id!==row.account_id||current.remote_account_id!==row.destination_id||current.source_artifact_id!==row.source_artifact_id||current.source_sha256!==row.source_sha256||current.metadata_revision_id!==row.metadata_revision_id||current.account_status!=="connected"||!current.remote_account_id||current.remote_video_id!==row.remote_video_id)blockers.add("delivery_or_destination_binding_mismatch");
    if(current.status!=="staged"&&!(newFacebookReel&&current.status==="prepared"&&current.remote_video_id===null&&current.visibility==="draft")&&!continuingFacebookReel)blockers.add(current.status==="ambiguous"?"existing_delivery_ambiguous":"delivery_not_staged");
    const publicAfterFinish=continuingFacebookReel&&["FINISH_RESERVED","PROCESSING","VERIFY_PENDING","FINISH_AMBIGUOUS"].includes(row.reel_delivery_state);
    if(current.visibility!==(current.platform==="youtube"?"private":"draft")&&!(publicAfterFinish&&current.visibility==="public"))blockers.add("non_public_staging_visibility_mismatch");
    if(current.metadata_status!=="reviewed")blockers.add("reviewed_metadata_missing");
    if(row.content_mode==="long_form_documentary"&&current.content_type!=="long_form"||row.content_mode==="standalone_short"&&current.content_type!=="short"||row.content_mode==="repurposed_short"&&current.content_type!=="short")blockers.add("content_mode_job_mismatch");
    try{assertProductionApproved(db,current.job_id,current.source_artifact_id);checkedArtifact(db,current.job_id,current.source_artifact_id,current.source_sha256);}catch{blockers.add("production_approval_or_artifact_integrity_failed");}
    let audience:any=null;try{audience=JSON.parse(current.audience_json);}catch{/* fail closed */}if(audience?.madeForKids!==false)blockers.add("audience_declaration_unverified");
    const tasks=JSON.parse(current.tasks_json||"[]");if(newFacebookReel){if(!hasFacebookNewReelQueueSchema(db))blockers.add("facebook_new_reel_schema_unavailable");if(current.platform!=="facebook"||row.account_id!==current.account_id||(continuingFacebookReel?(current.remote_video_id===null||row.remote_video_id!==current.remote_video_id):(current.remote_video_id!==null||row.remote_video_id!==null)))blockers.add("facebook_new_reel_local_binding_invalid");if(!Array.isArray(tasks)||!tasks.some((x:string)=>["CREATE_CONTENT","PROFILE_PLUS_CREATE_CONTENT"].includes(x)))blockers.add("facebook_create_content_task_not_verified");const auth=getFacebookNewReelAuthorization(db,row.id,now);if(!auth?.intent?.exactBinding||auth.intent.state!=="approved"||Date.parse(auth.intent.expiresAt)<=now.getTime())blockers.add("facebook_new_reel_authorization_missing_expired_or_stale");}
    else {const readiness=getPublicReleaseReadiness(db,current.job_id).find(entry=>entry.deliveryId===current.id);const frameworkOnly=new Set(["public_release_executor_not_implemented","durable_release_intent_and_single_flight_not_implemented","post_publication_identity_and_visibility_readback_not_implemented"]);for(const reason of readiness?.reasons??[])if(!(providerDispatcher&&frameworkOnly.has(reason)))blockers.add(reason);
      const boundIntent=getQueueBoundReleaseIntent(db,row.id);if(!boundIntent||!boundIntent.exactBinding||boundIntent.state!=="approved"||Date.parse(boundIntent.expiresAt)<=now.getTime()){blockers.add("queue_release_authorization_missing_expired_or_stale");blockers.add("active_public_release_authorization_missing_or_expired");}}
    if(mode==="REVIEW_REQUIRED"&&!providerDispatcher)blockers.add("review_required_mode_does_not_dispatch_publicly");
    if(row.content_mode==="repurposed_short"){
      const parent=row.parent_delivery_id?db.prepare("SELECT d.platform,d.status,d.remote_video_id,d.verified_at,j.content_type FROM publishing_deliveries d JOIN jobs j ON j.id=d.job_id WHERE d.id=?").get(row.parent_delivery_id) as any:null;
      const scheduler=db.prepare("SELECT series_delay_minutes FROM publishing_scheduler_config WHERE id='local'").get() as any;
      if(!parent||parent.platform!==row.platform||parent.content_type!=="long_form"||parent.status!=="published"||!parent.remote_video_id||!parent.verified_at)blockers.add("parent_long_form_publication_not_verified");
      else if(parent.remote_video_id!==row.parent_remote_video_id)blockers.add("parent_remote_media_binding_changed");
      else if(Date.parse(row.scheduled_at)<Date.parse(parent.verified_at)+Number(scheduler?.series_delay_minutes??0)*60_000)blockers.add("parent_series_delay_not_met");
      if(parent&&row.parent_delivery_id===row.delivery_id)blockers.add("parent_delivery_identity_mismatch");
      const siblings=db.prepare("SELECT id,sequence_number,scheduled_at FROM publishing_queue_items WHERE parent_delivery_id=? AND state<>'cancelled' AND id<>?").all(row.parent_delivery_id,row.id) as any[];
      const delayMs=Number(scheduler?.series_delay_minutes??0)*60_000;
      if(siblings.some(sibling=>sibling.sequence_number===row.sequence_number||sibling.sequence_number<row.sequence_number&&Date.parse(row.scheduled_at)-Date.parse(sibling.scheduled_at)<delayMs||sibling.sequence_number>row.sequence_number&&Date.parse(sibling.scheduled_at)-Date.parse(row.scheduled_at)<delayMs))blockers.add("repurposed_series_sequence_order_invalid");
    }
  }catch(error){blockers.add("dry_run_preflight_check_failed");const detail=error instanceof Error?error.message:"unknown";const safeDetail=detail.toLowerCase().replace(/[^a-z0-9_:-]+/gu,"_").slice(0,120);if(safeDetail)blockers.add(`preflight_detail:${safeDetail}`);}
  return [...blockers].sort();
}

export function finishDryRunQueueClaim(db:Database.Database,input:{queueItemId:string;workerId:string;now:Date;mode:"DRY_RUN"|"REVIEW_REQUIRED";blockers:string[]}){
  const tx=db.transaction(()=>{
    const row=db.prepare("SELECT * FROM publishing_queue_items WHERE id=?").get(input.queueItemId) as any;
    const expectedOwner=`scheduler-dry-run:${input.workerId}`;
    if(!row||row.state!=="preflight_verification"||row.lease_owner!==expectedOwner||Date.parse(row.lease_expires_at)<=input.now.getTime())throw new Error("publishing_scheduler_queue_lease_lost");
    const key=dispatchKey(row);if(hasSameScheduleDryRun(db,row,key))throw new Error("publishing_scheduler_dry_run_already_recorded");
    const state=input.blockers.length?"blocked":"scheduled",error=input.blockers[0]??null,at=iso(input.now);
    const reelSchema=hasFacebookNewReelQueueSchema(db),localReel=reelSchema&&row.platform==="facebook"&&row.reel_lifecycle_state==="PREFLIGHT";
    if(reelSchema)db.prepare("UPDATE publishing_queue_items SET state=?,reel_lifecycle_state=CASE WHEN ? AND ? THEN 'BLOCKED' WHEN ? THEN 'AUTHORIZED_AND_SCHEDULED' ELSE reel_lifecycle_state END,lease_owner=NULL,lease_expires_at=NULL,last_error_code=?,updated_at=? WHERE id=? AND lease_owner=? AND state='preflight_verification'").run(state,localReel?1:0,input.blockers.length?1:0,localReel?1:0,error,at,row.id,expectedOwner);else db.prepare("UPDATE publishing_queue_items SET state=?,lease_owner=NULL,lease_expires_at=NULL,last_error_code=?,updated_at=? WHERE id=? AND lease_owner=? AND state='preflight_verification'").run(state,error,at,row.id,expectedOwner);
    const payload={dispatchKey:key,mode:input.mode,disposition:input.blockers.length?"blocked":"preflight_passed_provider_executor_disabled",blockers:input.blockers,wouldCallProvider:false,providerCalls:0,providerExecutor:"disabled",remoteWritePerformed:false,deliveryStatusUnchanged:true,scheduledAt:row.scheduled_at,checkedAt:at};
    queueEvent(db,row,"publishing_queue_dry_run_result",payload,at);return{queueItemId:row.id,state, ...payload};
  });return tx.immediate();
}

export function holdMissedSchedulerItems(db:Database.Database,input:{now:Date;policy:SchedulerWorkerConfig["missedSchedulePolicy"];isRestart:boolean;pollIntervalSeconds:number}){
  if(input.policy==="dry_run_catch_up")return 0;
  const threshold=input.now.getTime()-input.pollIntervalSeconds*1000;
  const tx=db.transaction(()=>{
    const rows=db.prepare("SELECT * FROM publishing_queue_items WHERE state='scheduled' AND scheduled_at<=? ORDER BY scheduled_at").all(iso(input.now)) as any[];let changed=0;
    for(const row of rows){const overdue=Date.parse(row.scheduled_at)<=threshold;if(!overdue)continue;if(input.policy==="dry_run_catch_up")continue;
      const result=db.prepare("UPDATE publishing_queue_items SET state='blocked',last_error_code='missed_schedule_hold_for_review',updated_at=? WHERE id=? AND state='scheduled'").run(iso(input.now),row.id);if(result.changes){queueEvent(db,row,"publishing_scheduler_missed_schedule_held",{scheduledAt:row.scheduled_at,heldAt:iso(input.now),policy:input.policy,providerWriteStarted:false,operatorReviewRequired:true},iso(input.now));changed++;}}
    return changed;
  });return tx.immediate();
}

export async function runPublishingSchedulerCycle(db:Database.Database,input:{workerId:string;generation:number;now:Date;config:SchedulerWorkerConfig;mode:"DRY_RUN"|"REVIEW_REQUIRED";isRestart?:boolean;providerExecutionEnabled?:boolean;dispatcher?:(queueItemId:string,workerLeaseOwner:string,now:Date)=>Promise<{state:"verified"|"blocked"|"ambiguous";reason?:string}>}) : Promise<SchedulerCycleResult> {
  const warnings:string[]=[];const now=iso(input.now);
  const recovery=recoverExpiredDryRunQueueClaims(db,input.now);if(recovery.ambiguous)warnings.push("unrecognized_expired_claims_held_ambiguous");
  const recovered=recovery.recovered+holdMissedSchedulerItems(db,{now:input.now,policy:input.config.missedSchedulePolicy,isRestart:input.isRestart===true,pollIntervalSeconds:input.config.pollIntervalSeconds});
  let claimed=0,simulated=0,blocked=0,skipped=0;
  for(let i=0;i<input.config.maxConcurrentClaims;i++){
    let row:any;
    try{row=claimDueDryRunQueueItem(db,{workerId:input.workerId,generation:input.generation,now:input.now,leaseDurationSeconds:input.config.leaseDurationSeconds,maxConcurrentClaims:input.config.maxConcurrentClaims,providerExecutionEnabled:input.providerExecutionEnabled===true});}
    catch(error){const detail=error instanceof Error?error.message:"unknown";const safe=detail.toLowerCase().replace(/[^a-z0-9_:-]+/gu,"_").slice(0,120);warnings.push(safe?`queue_claim_failed:${safe}`:"queue_claim_failed");break;}
    if(!row)break;claimed++;
    try{
      const providerDispatch=input.providerExecutionEnabled===true&&input.mode==="REVIEW_REQUIRED"&&typeof input.dispatcher==="function"&&(row.platform==="youtube"||row.platform==="facebook"&&row.reel_lifecycle_state!=="LEGACY_STAGED");
      const reasons=preflightDryRun(db,row,input.now,input.mode,providerDispatch);
      if(providerDispatch&&reasons.length===0){const dispatch=await input.dispatcher!(row.id,String(row.lease_owner),input.now);simulated++;if(dispatch.state!=="verified")blocked++;continue;}
      const result=finishDryRunQueueClaim(db,{queueItemId:row.id,workerId:input.workerId,now:input.now,mode:input.mode,blockers:reasons});
      simulated++;if(result.state==="blocked")blocked++;
    }catch(error){skipped++;const reason=error instanceof Error&&/^[a-z][a-z0-9_:-]{0,120}$/iu.test(error.message)?error.message:null;warnings.push(error instanceof Error&&error.message==="publishing_scheduler_queue_lease_lost"?"queue_lease_lost":reason?`scheduler_dispatch_failed:${reason}`:"dry_run_dispatch_record_failed");}
  }
  const cycle={polledAt:now,claimed,simulated,blocked,skipped,recovered,warnings};
  heartbeatSchedulerWorker(db,{workerId:input.workerId,generation:input.generation,now:input.now,leaseDurationSeconds:input.config.leaseDurationSeconds,lastPollAt:now,cycleResult:cycle,errorCode:warnings[0]??null});
  return cycle;
}

export function getSchedulerWorkerStatus(db:Database.Database,now=new Date()){
  if(!hasPublishingSchedulerWorkerSchema(db))return{schemaReady:false,running:false,stale:false,providerExecution:"DISABLED" as const};
  const worker=db.prepare("SELECT worker_id,process_id,generation,lease_expires_at,heartbeat_at,last_poll_at,last_cycle_at,last_cycle_result,last_error_code,poll_interval_seconds,max_concurrent_claims,lease_duration_seconds,read_only_retry_limit,missed_schedule_policy FROM publishing_scheduler_worker_state WHERE id='local'").get() as any;
  let processAlive:boolean|null=null;
  if(worker?.worker_id&&Number.isInteger(worker.process_id)&&worker.process_id>0){try{process.kill(worker.process_id,0);processAlive=true;}catch(error){processAlive=(error as NodeJS.ErrnoException).code==="EPERM"?null:false;}}
  const expiry=worker?.lease_expires_at?Date.parse(worker.lease_expires_at):0,heartbeat=worker?.heartbeat_at?Date.parse(worker.heartbeat_at):0,leaseStale=Boolean(worker?.worker_id&&(expiry<=now.getTime()||heartbeat<=now.getTime()-Number(worker.lease_duration_seconds??90)*1000)),stale=Boolean(worker?.worker_id&&(leaseStale||processAlive===false));
  const dueCount=(db.prepare("SELECT count(*) n FROM publishing_queue_items WHERE state='scheduled' AND scheduled_at<=?").get(iso(now)) as any).n;
  const counts=db.prepare("SELECT state,count(*) count FROM publishing_queue_items GROUP BY state").all() as any[];
  const next=db.prepare("SELECT id,delivery_id,platform,scheduled_at FROM publishing_queue_items WHERE state='scheduled' AND scheduled_at>? ORDER BY scheduled_at LIMIT 1").get(iso(now)) as any;
  const latestDryRun=db.prepare("SELECT e.payload_json,e.created_at FROM publishing_queue_events e WHERE e.event_type='publishing_queue_dry_run_result' ORDER BY e.created_at DESC LIMIT 1").get() as any;
  const expiredLeaseCount=(db.prepare("SELECT count(*) n FROM publishing_queue_items WHERE state='preflight_verification' AND lease_expires_at<=?").get(iso(now)) as any).n;
  const missedCount=(db.prepare("SELECT count(*) n FROM publishing_queue_items WHERE state='blocked' AND last_error_code='missed_schedule_hold_for_review'").get() as any).n;
  let cycleResult:any=null,dryRun:any=null;try{cycleResult=JSON.parse(worker?.last_cycle_result??"null");}catch{/* sanitized invalid */}try{dryRun=JSON.parse(latestDryRun?.payload_json??"null");}catch{/* sanitized invalid */}
  return{schemaReady:true,running:Boolean(worker?.worker_id&&!stale&&processAlive!==false),stale,processAlive,workerId:worker?.worker_id??null,processId:worker?.process_id??null,leaseExpiresAt:worker?.lease_expires_at??null,heartbeatAt:worker?.heartbeat_at??null,lastPollAt:worker?.last_poll_at??null,lastCycleAt:worker?.last_cycle_at??null,lastCycleResult:cycleResult,lastErrorCode:worker?.last_error_code??null,pollIntervalSeconds:worker?.poll_interval_seconds??30,maxConcurrentClaims:worker?.max_concurrent_claims??1,leaseDurationSeconds:worker?.lease_duration_seconds??90,readOnlyRetryLimit:worker?.read_only_retry_limit??1,missedSchedulePolicy:worker?.missed_schedule_policy??"hold_for_review",providerExecution:"DISABLED" as const,queueCounts:Object.fromEntries(counts.map(row=>[row.state,row.count])),dueCount,blockedCount:counts.find(row=>row.state==="blocked")?.count??0,missedCount,nextScheduled:next??null,latestDryRun:dryRun?{...dryRun,createdAt:latestDryRun.created_at}:null,expiredLeaseCount,missedScheduleWarning:missedCount?`${missedCount} missed schedule(s) are held for operator review.`:null};
}

export class PublishingSchedulerWorker {
  readonly workerId=`${process.pid}-${crypto.randomUUID()}`;
  private generation:number|null=null;
  private lastResult:SchedulerCycleResult|null=null;
  private started=false;
  constructor(private readonly db:Database.Database,private readonly config:SchedulerWorkerConfig,private readonly now:()=>Date=()=>new Date(),private readonly dispatcher?:(queueItemId:string,workerLeaseOwner:string,now:Date)=>Promise<{state:"verified"|"blocked"|"ambiguous";reason?:string}>){ }
  async start(){
    if(!this.config.enabled)throw new Error("scheduler_process_disabled_set_SCHEDULER_ENABLED_true");
    if(!hasPublishingQueueSchema(this.db)||!hasPublishingSchedulerWorkerSchema(this.db))throw new Error("publishing_scheduler_schema_unavailable_run_audited_migration");
    const state=this.db.prepare("SELECT mode,scheduler_enabled,public_execution_enabled FROM publishing_scheduler_config WHERE id='local'").get() as any;
    if(!state||state.scheduler_enabled!==1)throw new Error("publishing_scheduler_disabled_in_operator_policy");
    if(!["DRY_RUN","REVIEW_REQUIRED"].includes(state.mode))throw new Error("publishing_scheduler_mode_not_safe_for_worker");
    if(state.public_execution_enabled===1&&(!this.config.providerExecutionAuthorized||state.mode!=="REVIEW_REQUIRED"||!this.dispatcher))throw new Error("publishing_provider_execution_gates_not_satisfied");
    if(state.public_execution_enabled!==0&&state.public_execution_enabled!==1)throw new Error("publishing_public_execution_policy_invalid");
    const lease=acquireSchedulerWorkerLease(this.db,{workerId:this.workerId,processId:process.pid,now:this.now(),leaseDurationSeconds:this.config.leaseDurationSeconds,config:this.config});
    if(!lease.acquired)throw new Error("publishing_scheduler_worker_already_running");this.generation=lease.generation;this.started=true;
    this.lastResult=await this.tick();
    return this.status();
  }
  async tick(){if(!this.started||this.generation===null)throw new Error("publishing_scheduler_worker_not_started");for(let attempt=0;;attempt++){try{const mode=(this.db.prepare("SELECT mode,scheduler_enabled,public_execution_enabled FROM publishing_scheduler_config WHERE id='local'").get() as any);if(!mode||mode.scheduler_enabled!==1||!["DRY_RUN","REVIEW_REQUIRED"].includes(mode.mode))throw new Error("publishing_scheduler_policy_changed");if(mode.public_execution_enabled===1&&(!this.config.providerExecutionAuthorized||mode.mode!=="REVIEW_REQUIRED"||!this.dispatcher))throw new Error("publishing_provider_execution_gates_not_satisfied");if(mode.public_execution_enabled!==0&&mode.public_execution_enabled!==1)throw new Error("publishing_public_execution_policy_invalid");this.lastResult=await runPublishingSchedulerCycle(this.db,{workerId:this.workerId,generation:this.generation,now:this.now(),config:this.config,mode:mode.mode,isRestart:false,providerExecutionEnabled:mode.public_execution_enabled===1,...(this.dispatcher?{dispatcher:this.dispatcher}:{})});return this.lastResult;}catch(error){const code=(error as NodeJS.ErrnoException)?.code;if(!["SQLITE_BUSY","SQLITE_LOCKED"].includes(String(code))||attempt>=this.config.readOnlyRetryLimit)throw error;await wait(Math.min(100*2**attempt,1000));}}}
  stop(){if(!this.started||this.generation===null)return false;const released=releaseSchedulerWorkerLease(this.db,{workerId:this.workerId,generation:this.generation,now:this.now(),result:this.lastResult});this.started=false;return released;}
  status(){return getSchedulerWorkerStatus(this.db,this.now());}
}
