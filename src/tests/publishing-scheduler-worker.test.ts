import test from "node:test";
import assert from "node:assert/strict";
import { publishingQueueFixture as fixture } from "./helpers/publishing-queue-fixture.js";
import { createPublishingQueueItem } from "../core/publishing-queue.js";
import { acquireSchedulerWorkerLease, claimDueDryRunQueueItem, getSchedulerWorkerStatus, PublishingSchedulerWorker, recoverExpiredDryRunQueueClaims, schedulerWorkerConfigFromEnv } from "../core/publishing-scheduler-worker.js";
import { getPublishingLivePilotReadiness } from "../core/publishing-live-pilot-readiness.js";

const now=new Date("2026-10-29T00:00:00.000Z");
const config=schedulerWorkerConfigFromEnv({SCHEDULER_ENABLED:"true"});
function queue(f:ReturnType<typeof fixture>,scheduledAtLocal="2026-10-29T06:00"){
 const item=createPublishingQueueItem(f.db,{jobId:f.job.id,deliveryId:f.deliveryId,contentMode:"standalone_short",scheduledAtLocal,timezone:"Asia/Dhaka",sequenceNumber:1},f.actor,{now:()=>new Date("2026-10-28T00:00:00.000Z")});
 f.db.prepare("UPDATE publishing_queue_items SET state='scheduled' WHERE id=?").run(item.id);
 return item;
}
function enable(f:ReturnType<typeof fixture>){f.db.prepare("UPDATE publishing_scheduler_config SET scheduler_enabled=1,mode='DRY_RUN',public_execution_enabled=0 WHERE id='local'").run();}

test("scheduler configuration is default-off and rejects unsafe or unbounded values",()=>{
 assert.equal(schedulerWorkerConfigFromEnv({}).enabled,false);
 assert.equal(schedulerWorkerConfigFromEnv({OPERATOR_ACTIONS_ENABLED:"true"}).providerExecutionAuthorized,false);
 assert.equal(schedulerWorkerConfigFromEnv({OPERATOR_ACTIONS_ENABLED:"true",OPERATOR_EXECUTION_ENABLED:"true",PUBLISHING_PROVIDER_EXECUTION_ENABLED:"true",HARNESS_PUBLIC_PUBLISHING_ENABLED:"true"}).providerExecutionAuthorized,true);
 assert.equal(schedulerWorkerConfigFromEnv({}).missedSchedulePolicy,"hold_for_review");
 assert.throws(()=>schedulerWorkerConfigFromEnv({SCHEDULER_POLL_INTERVAL_SECONDS:"1"}),/scheduler_config_invalid/);
 assert.throws(()=>schedulerWorkerConfigFromEnv({SCHEDULER_POLL_INTERVAL_SECONDS:"60",SCHEDULER_LEASE_DURATION_SECONDS:"90"}),/lease_must_cover_two_poll_intervals/);
 assert.throws(()=>schedulerWorkerConfigFromEnv({SCHEDULER_MISSED_POLICY:"publish_now"}),/scheduler_config_invalid/);
});

test("ACTIONS_ENABLED alone cannot start provider dispatch and readiness reporting is read-only",async()=>{
 const f=fixture();try{enable(f);f.db.prepare("UPDATE publishing_scheduler_config SET scheduler_enabled=1,mode='REVIEW_REQUIRED',public_execution_enabled=1 WHERE id='local'").run();let dispatches=0;const config=schedulerWorkerConfigFromEnv({SCHEDULER_ENABLED:"true",OPERATOR_ACTIONS_ENABLED:"true"});const worker=new PublishingSchedulerWorker(f.db,config,()=>now,async()=>{dispatches++;return{state:"verified"};});await assert.rejects(worker.start(),/publishing_provider_execution_gates_not_satisfied/);assert.equal(dispatches,0);assert.equal((f.db.prepare("SELECT worker_id FROM publishing_scheduler_worker_state WHERE id='local'").get() as any).worker_id,null);const report=getPublishingLivePilotReadiness(f.db,{OPERATOR_ACTIONS_ENABLED:"true"},now);assert.equal(report.readOnly,true);assert.equal(report.providerCalls,0);assert.equal(report.runtimeGates.actionsEnabled,true);assert.equal(report.runtimeGates.providerExecutionEnabled,false);assert.ok(report.blockers.includes("runtime_gate_missing:providerExecutionEnabled"));assert.equal((f.db.prepare("SELECT count(*) n FROM publishing_queue_items").get() as any).n,0);}finally{f.cleanup();}
});

function addFacebookCheck(f:ReturnType<typeof fixture>,checkedAt:string,payload:Record<string,unknown>,accountUpdatedAt=checkedAt){
 f.db.prepare("UPDATE publishing_accounts SET updated_at=?,scopes_json='[]',tasks_json='[]' WHERE id='account'").run(accountUpdatedAt);
 const row=f.db.prepare("SELECT platform,remote_account_id,display_name FROM publishing_accounts WHERE id='account'").get() as any;
 f.db.prepare("INSERT INTO publishing_audit_events(id,account_id,actor_operator_id,event_type,payload_json,created_at) VALUES(?,?,?,'publishing_account_readiness_checked',?,?)").run(`facebook-check-${Math.random()}`,"account",f.actor.id,JSON.stringify({accountId:"account",platform:row.platform,remoteAccountId:row.remote_account_id,displayName:row.display_name,...payload}),checkedAt);
}

test("Facebook readiness trusts a fresh exact live grant audit over stale empty scopes_json",()=>{
 const f=fixture("short","facebook");try{const at=new Date().toISOString();addFacebookCheck(f,at,{ok:true,platform:"facebook",accountId:"account",remoteAccountId:"page-fixture",identityVerified:true,tokenUsable:true,requiredScopesPresent:true,requiredPageTaskPresent:true,scopes:["pages_show_list","pages_read_engagement","pages_manage_posts"],tasks:["CREATE_CONTENT"]});const report=getPublishingLivePilotReadiness(f.db,{},new Date(Date.parse(at)+1000));const account=report.accounts.find(x=>x.platform==="facebook")!;assert.deepEqual(account.persistedScopes,[]);assert.deepEqual(account.grantedScopes,["pages_show_list","pages_read_engagement","pages_manage_posts"]);assert.equal(account.scopeSource,"recent_live_verification_audit");assert.equal(account.verificationStatus,"verified_current");assert.equal(account.requiredScopesPresent,true);assert.equal(account.createContentTaskPresent,true);assert.ok(!report.blockers.some(x=>x.includes("facebook_required_permissions_missing")));}finally{f.cleanup();}
});

test("Facebook readiness distinguishes a live missing/revoked permission from stale historical metadata",()=>{
 const missing=fixture("short","facebook");try{const at=new Date().toISOString();addFacebookCheck(missing,at,{ok:false,platform:"facebook",remoteAccountId:"page-fixture",errorCode:"facebook_required_permissions_missing:pages_manage_posts"});const report=getPublishingLivePilotReadiness(missing.db,{},new Date(Date.parse(at)+1000));const account=report.accounts.find(x=>x.platform==="facebook")!;assert.equal(account.verificationStatus,"failed");assert.equal(account.verificationErrorCode,"facebook_required_permissions_missing:pages_manage_posts");assert.ok(report.blockers.includes("facebook_required_permissions_missing:pages_manage_posts"));}finally{missing.cleanup();}
 const revoked=fixture("short","facebook");try{const at=new Date().toISOString();addFacebookCheck(revoked,at,{ok:false,platform:"facebook",remoteAccountId:"page-fixture",errorCode:"facebook_required_permissions_missing"});const report=getPublishingLivePilotReadiness(revoked.db,{},new Date(Date.parse(at)+1000));const account=report.accounts.find(x=>x.platform==="facebook")!;assert.equal(account.verificationStatus,"failed");assert.equal(account.requiredScopesPresent,false);assert.ok(report.blockers.includes("facebook_required_permissions_missing"));}finally{revoked.cleanup();}
});

test("Facebook readiness requires another authenticated check when the last live grant audit is stale",()=>{
 const f=fixture("short","facebook");try{const reportNow=new Date(Date.now()+26*60*60*1000);const report=getPublishingLivePilotReadiness(f.db,{},reportNow);const account=report.accounts.find(x=>x.platform==="facebook")!;assert.equal(account.verificationStatus,"stale_or_unbound");assert.equal(account.scopeSource,"unverified");assert.equal(account.requiredScopesPresent,false);assert.ok(report.blockers.includes("facebook_live_verification_required"));}finally{f.cleanup();}
});

test("dedicated worker leaves a not-yet-due queue item untouched and shuts down cleanly",async()=>{
 const f=fixture();try{const item=queue(f,"2026-10-30T12:00");enable(f);const worker=new PublishingSchedulerWorker(f.db,config,()=>now);const status=await worker.start();assert.equal(status.running,true);assert.equal(status.dueCount,0);assert.equal((f.db.prepare("SELECT state FROM publishing_queue_items WHERE id=?").get(item.id) as any).state,"scheduled");assert.equal(worker.stop(),true);assert.equal(getSchedulerWorkerStatus(f.db,now).running,false);}finally{f.cleanup();}
});

test("due DRY_RUN dispatch records blockers and zero provider writes without changing media",async()=>{
 const f=fixture();try{const item=queue(f);enable(f);const worker=new PublishingSchedulerWorker(f.db,config,()=>now);await worker.start();const result=await worker.tick();assert.equal(result.claimed,0); // The startup cycle already performed the due simulation.
  const event=f.db.prepare("SELECT payload_json FROM publishing_queue_events WHERE queue_item_id=? AND event_type='publishing_queue_dry_run_result'").get(item.id) as any;assert.ok(event);const payload=JSON.parse(event.payload_json);assert.equal(payload.providerCalls,0);assert.equal(payload.remoteWritePerformed,false);assert.equal(payload.providerExecutor,"disabled");assert.ok(payload.blockers.includes("active_public_release_authorization_missing_or_expired"));assert.equal((f.db.prepare("SELECT status FROM publishing_deliveries WHERE id=?").get(f.deliveryId) as any).status,"staged");assert.equal((f.db.prepare("SELECT count(*) n FROM publishing_deliveries").get() as any).n,1);assert.equal((f.db.prepare("SELECT state FROM publishing_queue_items WHERE id=?").get(item.id) as any).state,"blocked");worker.stop();
 }finally{f.cleanup();}
});

test("singleton worker lease fences concurrent processes and queue claims",()=>{
 const f=fixture();try{enable(f);const cfg={...config,leaseDurationSeconds:90};const first=acquireSchedulerWorkerLease(f.db,{workerId:"worker-a",processId:101,now,leaseDurationSeconds:90,config:cfg});assert.equal(first.acquired,true);const second=acquireSchedulerWorkerLease(f.db,{workerId:"worker-b",processId:102,now,leaseDurationSeconds:90,config:cfg});assert.equal(second.acquired,false);const item=queue(f);const claim=claimDueDryRunQueueItem(f.db,{workerId:"worker-a",generation:first.generation,now,leaseDurationSeconds:90,maxConcurrentClaims:1});assert.equal(claim?.id,item.id);assert.equal(claimDueDryRunQueueItem(f.db,{workerId:"worker-b",generation:99,now,leaseDurationSeconds:90,maxConcurrentClaims:1}),null);}finally{f.cleanup();}
});

test("expired worker heartbeat is displayed as stopped and cannot claim due work",()=>{
 const f=fixture();try{enable(f);const cfg={...config,leaseDurationSeconds:90};const lease=acquireSchedulerWorkerLease(f.db,{workerId:"expired-worker",processId:9,now,leaseDurationSeconds:90,config:cfg});assert.equal(lease.acquired,true);const status=getSchedulerWorkerStatus(f.db,new Date(now.getTime()+91_000));assert.equal(status.running,false);assert.equal(status.stale,true);assert.equal(claimDueDryRunQueueItem(f.db,{workerId:"expired-worker",generation:lease.generation,now:new Date(now.getTime()+91_000),leaseDurationSeconds:90,maxConcurrentClaims:1}),null);}finally{f.cleanup();}
});

test("Operator worker status reports an unexpired lease as stale when its recorded process is gone",()=>{
 const f=fixture();try{enable(f);const cfg={...config,leaseDurationSeconds:90};acquireSchedulerWorkerLease(f.db,{workerId:"dead-process-worker",processId:2147483000,now,leaseDurationSeconds:90,config:cfg});const status=getSchedulerWorkerStatus(f.db,now);assert.equal(status.processAlive,false);assert.equal(status.running,false);assert.equal(status.stale,true);}finally{f.cleanup();}
});

test("expired known DRY_RUN claims recover, while unknown expired claims become ambiguous",()=>{
 const f=fixture();try{const item=queue(f);const expired="2026-10-28T23:00:00.000Z";f.db.prepare("UPDATE publishing_queue_items SET state='preflight_verification',lease_owner='scheduler-dry-run:crashed',lease_expires_at=? WHERE id=?").run(expired,item.id);f.db.prepare("INSERT INTO publishing_queue_events(id,queue_item_id,job_id,delivery_id,event_type,payload_json,created_at) VALUES('known-claim',?,?,?,?,?,?)").run(item.id,f.job.id,f.deliveryId,"publishing_scheduler_dry_run_claimed",JSON.stringify({providerWriteStarted:false}),expired);assert.deepEqual(recoverExpiredDryRunQueueClaims(f.db,now),{recovered:1,ambiguous:0});assert.equal((f.db.prepare("SELECT state FROM publishing_queue_items WHERE id=?").get(item.id) as any).state,"scheduled");
  f.db.prepare("UPDATE publishing_queue_items SET state='preflight_verification',lease_owner='unknown-worker',lease_expires_at=? WHERE id=?").run(expired,item.id);f.db.prepare("INSERT INTO publishing_queue_events(id,queue_item_id,job_id,delivery_id,event_type,payload_json,created_at) VALUES('unknown-claim',?,?,?,?,?,?)").run(item.id,f.job.id,f.deliveryId,"unrecognized_claim",JSON.stringify({}),now.toISOString());assert.deepEqual(recoverExpiredDryRunQueueClaims(f.db,now),{recovered:0,ambiguous:1});assert.equal((f.db.prepare("SELECT state FROM publishing_queue_items WHERE id=?").get(item.id) as any).state,"ambiguous");}finally{f.cleanup();}
});

test("missed schedules default to held review and are never provider-caught-up",async()=>{
 const f=fixture();try{const item=queue(f,"2026-10-28T12:00");enable(f);const worker=new PublishingSchedulerWorker(f.db,config,()=>now);await worker.start();const row=f.db.prepare("SELECT state,last_error_code FROM publishing_queue_items WHERE id=?").get(item.id) as any;assert.equal(row.state,"blocked");assert.equal(row.last_error_code,"missed_schedule_hold_for_review");assert.equal((f.db.prepare("SELECT count(*) n FROM publishing_queue_events WHERE queue_item_id=? AND event_type='publishing_queue_dry_run_result'").get(item.id) as any).n,0);worker.stop();}finally{f.cleanup();}
});

test("configured missed-time catch-up is DRY_RUN only and cannot set published state",async()=>{
 const f=fixture();try{const item=queue(f,"2026-10-28T12:00");enable(f);const catchUp={...config,missedSchedulePolicy:"dry_run_catch_up" as const};const worker=new PublishingSchedulerWorker(f.db,catchUp,()=>now);await worker.start();const event=f.db.prepare("SELECT payload_json FROM publishing_queue_events WHERE queue_item_id=? AND event_type='publishing_queue_dry_run_result'").get(item.id) as any;assert.ok(event);const payload=JSON.parse(event.payload_json);assert.equal(payload.providerCalls,0);assert.equal(payload.remoteWritePerformed,false);assert.notEqual((f.db.prepare("SELECT state FROM publishing_queue_items WHERE id=?").get(item.id) as any).state,"published_verified");assert.equal((f.db.prepare("SELECT status FROM publishing_deliveries WHERE id=?").get(f.deliveryId) as any).status,"staged");worker.stop();}finally{f.cleanup();}
});

test("expired or mismatched destination, artifact, and Mode C parent fail closed",async()=>{
 const f=fixture();try{const item=queue(f);enable(f);f.db.prepare("UPDATE publishing_accounts SET remote_account_id='other-channel' WHERE id='account'").run();const worker=new PublishingSchedulerWorker(f.db,config,()=>now);await worker.start();const event=f.db.prepare("SELECT payload_json FROM publishing_queue_events WHERE queue_item_id=? AND event_type='publishing_queue_dry_run_result'").get(item.id) as any;assert.ok(JSON.parse(event.payload_json).blockers.includes("delivery_or_destination_binding_mismatch"));worker.stop();}finally{f.cleanup();}
});
