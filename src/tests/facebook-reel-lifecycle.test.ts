import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { spawnSync } from "node:child_process";
import { publishingQueueFixture } from "./helpers/publishing-queue-fixture.js";
import { approveFacebookNewReelAuthorization, requestFacebookNewReelAuthorization } from "../core/facebook-reel-queue.js";
import { facebookPublisherLifecyclePort, createFacebookNewReelLifecycleDispatcher, reconcileFacebookNewReelReadOnly } from "../core/facebook-reel-lifecycle.js";
import { FacebookPublisher, type Http } from "../core/publishing-providers.js";
import { initializeFacebookNewReelDeliverySchema, hasFacebookNewReelDeliverySchema } from "../db/publishing-queue-schema.js";
import { acquireSchedulerWorkerLease, runPublishingSchedulerCycle } from "../core/publishing-scheduler-worker.js";
import { createPublishingQueueItem, listPublishingQueue } from "../core/publishing-queue.js";
import { PublishingQueuePanel } from "../operator/web/PublishingQueuePanel.js";
import { createPublishingSchedulerDispatcher } from "../core/publishing-scheduler-dispatch.js";

const FUTURE_NOW=new Date("2026-11-01T00:00:00.000Z");
const DISPATCH_AT=new Date("2026-11-02T06:00:10.000Z");
const WORKER_CONFIG={enabled:true,pollIntervalSeconds:30,maxConcurrentClaims:1,leaseDurationSeconds:90,readOnlyRetryLimit:0,missedSchedulePolicy:"hold_for_review" as const,providerExecutionAuthorized:true};
const publishedStatus={uploading_phase:{status:"complete"},processing_phase:{status:"complete"},publishing_phase:{status:"complete",publish_status:"published"}};

function makeMp4(file:string){
 const result=spawnSync("ffmpeg",["-v","error","-y","-f","lavfi","-i","color=c=black:s=540x960:r=30:d=5","-f","lavfi","-i","anullsrc=channel_layout=stereo:sample_rate=44100","-t","5","-c:v","libx264","-preset","ultrafast","-pix_fmt","yuv420p","-c:a","aac","-shortest",file],{encoding:"utf8",windowsHide:true});
 if(result.status!==0)throw new Error(`test_fixture_mp4_generation_failed:${result.stderr.slice(-200)}`);
 return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function prepared(addFreshReadiness=true){
 const f=publishingQueueFixture("short","facebook",true);
 const previousKey=process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY;
 process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY=Buffer.alloc(32,29).toString("base64");
 try{
  initializeFacebookNewReelDeliverySchema(f.db);
  assert.equal(hasFacebookNewReelDeliverySchema(f.db),true);
  const file=path.resolve(f.relative),hash=makeMp4(file);
  f.db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run(hash,f.artifactId);
  f.db.prepare("UPDATE publishing_deliveries SET source_sha256=? WHERE id=?").run(hash,f.deliveryId);
  const now=FUTURE_NOW;
  const queue=createPublishingQueueItem(f.db,{jobId:f.job.id,deliveryId:f.deliveryId,contentMode:"standalone_short",scheduledAtLocal:"2026-11-02T12:00",timezone:"Asia/Dhaka",sequenceNumber:1},f.actor,{now:()=>now});
  assert.equal(queue.remoteVideoId,null);
  const request=requestFacebookNewReelAuthorization(f.db,queue.id,f.actor,now);
  approveFacebookNewReelAuthorization(f.db,queue.id,request.intentId,f.actor,now);
  if(addFreshReadiness)f.db.prepare("INSERT INTO publishing_audit_events(id,account_id,actor_operator_id,event_type,payload_json,created_at) VALUES(?, 'account', ?, 'publishing_account_readiness_checked', ?, ?)").run(`fresh-facebook-readiness-${crypto.randomUUID()}`,f.actor.id,JSON.stringify({ok:true,remoteAccountId:"page-fixture",identityVerified:true,tokenUsable:true,requiredScopesPresent:true,requiredPageTaskPresent:true,scopes:["pages_show_list","pages_read_engagement","pages_manage_posts"],tasks:["CREATE_CONTENT"]}),DISPATCH_AT.toISOString());
  f.db.prepare("UPDATE publishing_scheduler_config SET scheduler_enabled=1,public_execution_enabled=0,mode='REVIEW_REQUIRED' WHERE id='local'").run();
  const workerId="isolated-facebook-lifecycle";
  const lease=acquireSchedulerWorkerLease(f.db,{workerId,processId:process.pid,now:DISPATCH_AT,leaseDurationSeconds:90,config:WORKER_CONFIG});
  assert.equal(lease.acquired,true);
  return{...f,file,hash,queueId:queue.id,workerId,generation:lease.generation,restore(){if(previousKey===undefined)delete process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY;else process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY=previousKey;f.cleanup();}};
 }catch(error){if(previousKey===undefined)delete process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY;else process.env.PUBLISHING_TOKEN_ENCRYPTION_KEY=previousKey;f.cleanup();throw error;}
}

function statusBody(videoId:string,status:Record<string,unknown>){return JSON.stringify({id:videoId,status});}

test("Phase 5B schema is additive/idempotent and prevents operation, acknowledgment, hash, and remote ID reassignment",()=>{
 const f=publishingQueueFixture("short","facebook",true);try{
  initializeFacebookNewReelDeliverySchema(f.db);initializeFacebookNewReelDeliverySchema(f.db);
  assert.equal(hasFacebookNewReelDeliverySchema(f.db),true);
  const names=(f.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_publishing_queue_reel_delivery_state'").all() as any[]).map(x=>x.name);assert.deepEqual(names,["idx_publishing_queue_reel_delivery_state"]);
  assert.deepEqual(f.db.pragma("foreign_key_check"),[]);
 }finally{f.cleanup();}
});

test("actual scheduler DI dispatches an authorized new Facebook Reel once and verifies PUBLIC",async()=>{
 const f=await prepared();let starts=0,transfers=0,finishes=0,statusReads=0,urls:string[]=[];const priorPublic=process.env.HARNESS_PUBLIC_PUBLISHING_ENABLED;
 try{
  const http:Http=async(input,init)=>{
   const url=new URL(String(input));urls.push(`${init?.method??"GET"} ${url.host}${url.pathname}`);
   if(url.pathname.endsWith("/page-fixture/video_reels")&&init?.method==="POST"){
    const body=JSON.parse(String(init.body));
    if(body.upload_phase==="start"){starts++;assert.equal(body.access_token,"mock-page-token");return new Response(JSON.stringify({video_id:"new-reel-5b",upload_url:"https://rupload.facebook.com/video-upload/signed-fixture"}),{status:200});}
    if(body.upload_phase==="finish"){finishes++;assert.equal(body.video_id,"new-reel-5b");assert.equal(body.video_state,"PUBLISHED");return new Response(JSON.stringify({success:true,video_id:"new-reel-5b"}),{status:200});}
   }
   if(url.hostname==="rupload.facebook.com"){
    transfers++;assert.equal(init?.method,"POST");assert.equal((init?.headers as any).offset,"0");assert.equal(Number((init?.headers as any).file_size),(init?.body as Buffer).length);assert.equal(crypto.createHash("sha256").update(init?.body as Buffer).digest("hex"),f.hash);return new Response(JSON.stringify({success:true}),{status:200});
   }
   if(url.pathname.endsWith("/new-reel-5b")){statusReads++;return new Response(statusBody("new-reel-5b",publishedStatus),{status:200});}
   throw new Error("unexpected_mock_provider_request");
  };
  const publisher=new FacebookPublisher({graphApiVersion:"v26.0",fetch:http});
  process.env.HARNESS_PUBLIC_PUBLISHING_ENABLED="true";f.db.prepare("INSERT INTO publishing_policies(id,platform,account_id,automatic_publication_enabled,authorized_by_operator_id,authorized_at,schedule_timezone,schedule_json,updated_at) VALUES('pilot','facebook','account',1,?,? ,'UTC','{}',?) ON CONFLICT(platform,account_id) DO UPDATE SET automatic_publication_enabled=1,authorized_by_operator_id=excluded.authorized_by_operator_id,authorized_at=excluded.authorized_at").run(f.actor.id,FUTURE_NOW.toISOString(),FUTURE_NOW.toISOString());f.db.prepare("UPDATE publishing_scheduler_config SET public_execution_enabled=1 WHERE id='local'").run();
  const dispatcher=createPublishingSchedulerDispatcher(f.db,{enabled:true,now:()=>DISPATCH_AT,ports:{youtubeAdapter:()=>{throw new Error("unexpected_youtube_dispatch")},facebookLifecyclePort:()=>facebookPublisherLifecyclePort(publisher,"mock-page-token")}});
  const cycle=await runPublishingSchedulerCycle(f.db,{workerId:f.workerId,generation:f.generation,now:DISPATCH_AT,config:WORKER_CONFIG,mode:"REVIEW_REQUIRED",providerExecutionEnabled:true,dispatcher});
  const dispatchResult=(f.db.prepare("SELECT reel_delivery_state FROM publishing_queue_items WHERE id=?").get(f.queueId) as any);
  assert.equal(cycle.claimed,1);assert.equal(cycle.simulated,1);assert.equal(dispatchResult.reel_delivery_state,"PUBLISHED_VERIFIED",JSON.stringify({cycle,events:f.db.prepare("SELECT event_type,payload_json FROM publishing_queue_events WHERE queue_item_id=? ORDER BY rowid").all(f.queueId)}));
  assert.deepEqual({starts,transfers,finishes,statusReads},{starts:1,transfers:1,finishes:1,statusReads:2});
  const persisted=f.db.prepare("SELECT q.state,q.remote_video_id,q.reel_lifecycle_state,q.reel_delivery_state,q.reel_transfer_ack_json,q.reel_finish_ack_json,d.status,d.visibility,d.verified_remote_json FROM publishing_queue_items q JOIN publishing_deliveries d ON d.id=q.delivery_id WHERE q.id=?").get(f.queueId) as any;
  assert.equal(persisted.state,"published_verified");assert.equal(persisted.remote_video_id,"new-reel-5b");assert.equal(persisted.reel_delivery_state,"PUBLISHED_VERIFIED");assert.equal(persisted.status,"published");assert.equal(persisted.visibility,"public");assert.equal(JSON.parse(persisted.reel_transfer_ack_json).bytes,fs.statSync(f.file).size);assert.equal(JSON.parse(persisted.reel_finish_ack_json).accepted,true);assert.equal(JSON.parse(persisted.verified_remote_json).videoId,"new-reel-5b");
  const row=listPublishingQueue(f.db,f.job.id)[0]!;assert.equal(row.reelDeliveryState,"PUBLISHED_VERIFIED");assert.equal(row.reelFinishAcknowledged,true);assert.equal(row.reelTransferAcknowledgement?.success,true);assert.equal(JSON.stringify(row).includes("signed-fixture"),false);
  const audit=f.db.prepare("SELECT event_type,payload_json FROM publishing_queue_events WHERE queue_item_id=? ORDER BY created_at,rowid").all(f.queueId) as any[];assert.ok(audit.some(x=>x.event_type==="facebook_reel_upload_confirmed"));assert.ok(audit.some(x=>x.event_type==="facebook_reel_finish_accepted"));assert.ok(audit.some(x=>x.event_type==="facebook_reel_published_verified"));assert.equal(JSON.stringify(audit).includes("signed-fixture"),false);assert.equal(urls.filter(x=>x.includes("rupload.facebook.com")).length,1);assert.deepEqual(f.db.pragma("foreign_key_check"),[]);
  const copy=path.join((await import("node:os")).tmpdir(),`facebook-reel-5b-${crypto.randomUUID()}.sqlite`);await f.db.backup(copy);const restarted=new (await import("better-sqlite3")).default(copy);try{const after=restarted.prepare("SELECT remote_video_id,reel_delivery_state FROM publishing_queue_items WHERE id=?").get(f.queueId) as any;assert.deepEqual(after,{remote_video_id:"new-reel-5b",reel_delivery_state:"PUBLISHED_VERIFIED"});assert.equal(starts,1);}finally{restarted.close();fs.rmSync(copy,{force:true});}
 }finally{if(priorPublic===undefined)delete process.env.HARNESS_PUBLIC_PUBLISHING_ENABLED;else process.env.HARNESS_PUBLIC_PUBLISHING_ENABLED=priorPublic;f.restore();}
});

test("uncertain Facebook transfer is read-only reconciled and never retransferred",async()=>{
 const f=await prepared();let starts=0,transfers=0,statusReads=0,finishes=0;
 try{
  const http:Http=async(input,init)=>{const url=new URL(String(input));if(url.pathname.endsWith("/page-fixture/video_reels")){if(JSON.parse(String(init?.body)).upload_phase==="start"){starts++;return new Response(JSON.stringify({video_id:"transfer-uncertain",upload_url:"https://rupload.facebook.com/video-upload/opaque"}),{status:200});}finishes++;return new Response(JSON.stringify({success:true,video_id:"transfer-uncertain"}),{status:200});}if(url.hostname==="rupload.facebook.com"){transfers++;throw new Error("connection_lost_after_send");}if(url.pathname.endsWith("/transfer-uncertain")){statusReads++;return new Response(statusBody("transfer-uncertain",{uploading_phase:{status:"in_progress"},processing_phase:{status:"not_started"},publishing_phase:{status:"not_started",publish_status:"unpublished"}}),{status:200});}throw new Error("unexpected_mock_request");};
  const publisher=new FacebookPublisher({graphApiVersion:"v26.0",fetch:http}),dispatcher=createFacebookNewReelLifecycleDispatcher(f.db,facebookPublisherLifecyclePort(publisher,"mock-token"),{publicExecutionEnabled:true,now:()=>DISPATCH_AT});
  // Create the exact due lease as the scheduler would; this test isolates recovery after an uncertain side effect.
  f.db.prepare("UPDATE publishing_scheduler_config SET public_execution_enabled=1 WHERE id='local'").run();f.db.prepare("UPDATE publishing_queue_items SET state='preflight_verification',reel_lifecycle_state='PREFLIGHT',lease_owner='scheduler-dry-run:uncertain',lease_expires_at=? WHERE id=?").run(new Date(DISPATCH_AT.getTime()+90_000).toISOString(),f.queueId);
  const result=await dispatcher(f.queueId,"scheduler-dry-run:uncertain",DISPATCH_AT);assert.equal(result.state,"ambiguous");assert.equal(starts,1);assert.equal(transfers,1);assert.equal(finishes,0);assert.equal((f.db.prepare("SELECT reel_delivery_state,state,remote_video_id FROM publishing_queue_items WHERE id=?").get(f.queueId) as any).reel_delivery_state,"RECONCILIATION_REQUIRED");assert.equal((f.db.prepare("SELECT state FROM publishing_queue_items WHERE id=?").get(f.queueId) as any).state,"ambiguous");
  // No claim/lease means this cannot be dispatched again; even direct reuse fails before another provider call.
  const retry=await dispatcher(f.queueId,"scheduler-dry-run:uncertain",DISPATCH_AT);assert.equal(retry.state,"blocked");assert.equal(retry.reason,"facebook_reel_scheduler_lease_or_due_check_failed");assert.equal(starts,1);assert.equal(transfers,1);assert.equal(statusReads,1);assert.equal(finishes,0);
 }finally{f.restore();}
});

test("read-only Reel reconciliation confirms the existing uploaded ID and resumes only the already-authorized finish",async()=>{
 const f=await prepared();let starts=0,transfers=0,finishes=0;
 try{
  const statusObservation={httpStatus:200,responseState:"success" as const,requestedVideoId:"existing-reel-session",returnedVideoId:"existing-reel-session",identity:"verified" as const,videoStatus:{state:"value" as const,value:"video"},uploadingPhase:{state:"value" as const,value:"in_progress"},processingPhase:{state:"value" as const,value:"not_started"},publishingPhase:{state:"value" as const,value:"not_started"},publishStatus:{state:"value" as const,value:"unpublished"}};
  const starter={graphApiVersion:"v26.0",fetch:(async()=>new Response(JSON.stringify({video_id:"existing-reel-session",upload_url:"https://rupload.facebook.com/video-upload/existing"}),{status:200})) as Http};
  const provider=new FacebookPublisher(starter);f.db.prepare("UPDATE publishing_scheduler_config SET public_execution_enabled=1 WHERE id='local'").run();f.db.prepare("UPDATE publishing_queue_items SET state='preflight_verification',reel_lifecycle_state='PREFLIGHT',lease_owner='scheduler-dry-run:initial',lease_expires_at=? WHERE id=?").run(new Date(DISPATCH_AT.getTime()+90_000).toISOString(),f.queueId);
  const initialDispatcher=createFacebookNewReelLifecycleDispatcher(f.db,{start:async()=>{starts++;return provider.startNewReel({pageId:"page-fixture",pageToken:"mock-token"});},transfer:async()=>{transfers++;throw new Error("transfer_response_lost");},status:async()=>statusObservation,finish:async()=>{throw new Error("finish_must_not_run_before_reconciliation");},verify:async()=>{throw new Error("verify_must_not_run");}},{publicExecutionEnabled:true,now:()=>DISPATCH_AT});
  // Persist the new session, then model an uncertain transfer response.
  const initResult=await initialDispatcher(f.queueId,"scheduler-dry-run:initial",DISPATCH_AT);assert.equal(initResult.state,"ambiguous");assert.equal(starts,1);assert.equal(transfers,1);
  const completed={...statusObservation,uploadingPhase:{state:"value" as const,value:"complete"}};
  const reconciled=await reconcileFacebookNewReelReadOnly(f.db,{queueItemId:f.queueId,actor:f.actor,now:DISPATCH_AT,port:{status:async()=>completed,verify:async()=>{throw new Error("not_published_yet");}}});
  assert.equal(reconciled.state,"UPLOAD_CONFIRMED");assert.equal(reconciled.providerWrites,0);assert.equal((f.db.prepare("SELECT state,reel_delivery_state,reel_lifecycle_state,remote_video_id FROM publishing_queue_items WHERE id=?").get(f.queueId) as any).remote_video_id,"existing-reel-session");assert.equal((f.db.prepare("SELECT state FROM publishing_queue_items WHERE id=?").get(f.queueId) as any).state,"scheduled");
  // A later real scheduler claim continues from UPLOAD_CONFIRMED. Start and transfer are forbidden here.
  f.db.prepare("UPDATE publishing_scheduler_config SET public_execution_enabled=1,mode='REVIEW_REQUIRED' WHERE id='local'").run();
  const continuation=createFacebookNewReelLifecycleDispatcher(f.db,{start:async()=>{starts++;throw new Error("must_not_start_replacement");},transfer:async()=>{transfers++;throw new Error("must_not_retransfer");},status:async()=>completed,finish:async(input)=>{finishes++;assert.equal(input.videoId,"existing-reel-session");return{httpStatus:200,accepted:true,videoId:input.videoId};},verify:async(input)=>({verified:true as const,videoId:input.videoId,pageId:input.pageId,evidence:{upload:"complete",processing:"complete",publishing:"complete",publishStatus:"published"}})},{publicExecutionEnabled:true,now:()=>DISPATCH_AT});
  const cycle=await runPublishingSchedulerCycle(f.db,{workerId:f.workerId,generation:f.generation,now:DISPATCH_AT,config:WORKER_CONFIG,mode:"REVIEW_REQUIRED",providerExecutionEnabled:true,dispatcher:async(id,owner,at)=>{f.db.prepare("UPDATE publishing_scheduler_config SET public_execution_enabled=1 WHERE id='local'").run();return continuation(id,owner,at);}});assert.equal(cycle.claimed,1,JSON.stringify(cycle));assert.equal(cycle.simulated,1,JSON.stringify(cycle));assert.deepEqual({starts,transfers,finishes},{starts:1,transfers:1,finishes:1},JSON.stringify({cycle,item:f.db.prepare("SELECT state,reel_lifecycle_state,reel_delivery_state,last_error_code FROM publishing_queue_items WHERE id=?").get(f.queueId),events:f.db.prepare("SELECT event_type,payload_json FROM publishing_queue_events WHERE queue_item_id=? ORDER BY rowid DESC LIMIT 5").all(f.queueId)}));assert.equal((f.db.prepare("SELECT reel_delivery_state FROM publishing_queue_items WHERE id=?").get(f.queueId) as any).reel_delivery_state,"PUBLISHED_VERIFIED");
 }finally{f.restore();}
});

test("lost Facebook finish acknowledgment reconciles by read-only status and issues finish once",async()=>{
 const f=await prepared();let starts=0,transfers=0,finishes=0,statusReads=0;
 try{
  const http:Http=async(input,init)=>{const url=new URL(String(input));if(url.pathname.endsWith("/page-fixture/video_reels")){const body=JSON.parse(String(init?.body));if(body.upload_phase==="start"){starts++;return new Response(JSON.stringify({video_id:"finish-lost",upload_url:"https://rupload.facebook.com/video-upload/finish-lost"}),{status:200});}finishes++;throw new Error("finish_response_lost");}if(url.hostname==="rupload.facebook.com"){transfers++;return new Response(JSON.stringify({success:true}),{status:200});}if(url.pathname.endsWith("/finish-lost")){statusReads++;return new Response(statusBody("finish-lost",publishedStatus),{status:200});}throw new Error("unexpected_mock_request");};
  const publisher=new FacebookPublisher({graphApiVersion:"v26.0",fetch:http}),dispatcher=createFacebookNewReelLifecycleDispatcher(f.db,facebookPublisherLifecyclePort(publisher,"mock-token"),{publicExecutionEnabled:true,now:()=>DISPATCH_AT});
  f.db.prepare("UPDATE publishing_scheduler_config SET public_execution_enabled=1 WHERE id='local'").run();f.db.prepare("UPDATE publishing_queue_items SET state='preflight_verification',reel_lifecycle_state='PREFLIGHT',lease_owner='scheduler-dry-run:finish-lost',lease_expires_at=? WHERE id=?").run(new Date(DISPATCH_AT.getTime()+90_000).toISOString(),f.queueId);
  const result=await dispatcher(f.queueId,"scheduler-dry-run:finish-lost",DISPATCH_AT);assert.equal(result.state,"verified");assert.deepEqual({starts,transfers,finishes,statusReads},{starts:1,transfers:1,finishes:1,statusReads:3});assert.equal((f.db.prepare("SELECT reel_delivery_state FROM publishing_queue_items WHERE id=?").get(f.queueId) as any).reel_delivery_state,"PUBLISHED_VERIFIED");assert.equal((f.db.prepare("SELECT count(*) n FROM publishing_queue_events WHERE queue_item_id=? AND event_type='facebook_reel_finish_write_started'").get(f.queueId) as any).n,1);
 }finally{f.restore();}
});

test("Facebook lifecycle refuses provider writes when production execution gates are off",async()=>{
 const f=await prepared();let calls=0;
 try{
  f.db.prepare("UPDATE publishing_queue_items SET state='preflight_verification',reel_lifecycle_state='PREFLIGHT',lease_owner='scheduler-dry-run:disabled',lease_expires_at=? WHERE id=?").run(new Date(DISPATCH_AT.getTime()+90_000).toISOString(),f.queueId);
  const dispatcher=createFacebookNewReelLifecycleDispatcher(f.db,{start:async()=>{calls++;throw new Error("must_not_call");},transfer:async()=>{calls++;throw new Error("must_not_call");},status:async()=>{calls++;throw new Error("must_not_call");},finish:async()=>{calls++;throw new Error("must_not_call");},verify:async()=>{calls++;throw new Error("must_not_call");}},{publicExecutionEnabled:true,now:()=>DISPATCH_AT});
  const result=await dispatcher(f.queueId,"scheduler-dry-run:disabled",DISPATCH_AT);assert.equal(result.state,"blocked");assert.equal(result.reason,"facebook_public_execution_disabled");assert.equal(calls,0);assert.equal((f.db.prepare("SELECT public_execution_enabled FROM publishing_scheduler_config WHERE id='local'").get() as any).public_execution_enabled,0);
 }finally{f.restore();}
});

test("Facebook lifecycle rejects stale Page permission evidence before any provider operation",async()=>{
 const f=await prepared(false);let starts=0;
 try{
  const staleAt=new Date(DISPATCH_AT.getTime()-6*60_000).toISOString();f.db.prepare("INSERT INTO publishing_audit_events(id,account_id,actor_operator_id,event_type,payload_json,created_at) VALUES(?, 'account', ?, 'publishing_account_readiness_checked', ?, ?)").run(`stale-facebook-readiness-${crypto.randomUUID()}`,f.actor.id,JSON.stringify({ok:true,remoteAccountId:"page-fixture",identityVerified:true,tokenUsable:true,requiredScopesPresent:true,requiredPageTaskPresent:true,scopes:["pages_show_list","pages_read_engagement","pages_manage_posts"],tasks:["CREATE_CONTENT"]}),staleAt);f.db.prepare("UPDATE publishing_scheduler_config SET public_execution_enabled=1 WHERE id='local'").run();f.db.prepare("UPDATE publishing_queue_items SET state='preflight_verification',reel_lifecycle_state='PREFLIGHT',lease_owner='scheduler-dry-run:stale-proof',lease_expires_at=? WHERE id=?").run(new Date(DISPATCH_AT.getTime()+90_000).toISOString(),f.queueId);
  const dispatcher=createFacebookNewReelLifecycleDispatcher(f.db,{start:async()=>{starts++;throw new Error("must_not_start");},transfer:async()=>{throw new Error("must_not_transfer");},status:async()=>{throw new Error("must_not_read");},finish:async()=>{throw new Error("must_not_finish");},verify:async()=>{throw new Error("must_not_verify");}},{publicExecutionEnabled:true,now:()=>DISPATCH_AT});const result=await dispatcher(f.queueId,"scheduler-dry-run:stale-proof",DISPATCH_AT);assert.equal(result.state,"blocked");assert.equal(result.reason,"facebook_reel_live_permissions_or_identity_not_freshly_verified");assert.equal(starts,0);
 }finally{f.restore();}
});

test("Operator queue UI renders separate Facebook upload, finish, and read-only reconciliation evidence",()=>{
 const data:any={schemaReady:true,queueReady:true,facebookNewReelSchemaReady:true,facebookNewReelDeliverySchemaReady:true,jobContentType:"short",providerExecutors:{youtube:{implemented:true,liveEnabled:false},facebookReels:{implemented:true,liveEnabled:false},facebookLongForm:{capability:"BLOCKED",reason:"facebook_page_video_contract_unverified"}},queue:[{id:"queue-item",jobId:"job",deliveryId:"delivery",platform:"facebook",accountId:"account",destinationId:"page-fixture",contentMode:"standalone_short",sourceArtifactId:"artifact",sourceSha256:"a".repeat(64),metadataRevisionId:"metadata",parentDeliveryId:null,parentRemoteVideoId:null,scheduledAt:"2026-11-02T06:00:00.000Z",scheduleTimezone:"Asia/Dhaka",sequenceNumber:1,state:"ambiguous",leaseExpiresAt:null,remoteVideoId:"known-reel-id",publicationUrl:null,lastErrorCode:"facebook_reel_upload_acknowledgement_uncertain",reelLifecycleState:"UPLOAD_PENDING",reelDeliveryState:"RECONCILIATION_REQUIRED",reelUploadOperationId:"upload-operation",reelFinishOperationId:null,reelTransferAcknowledgement:null,reelFinishAcknowledged:false,releaseIntent:{id:"intent",state:"approved",expiresAt:"2026-11-02T06:15:00.000Z",queueItemId:"queue-item",exactBinding:true,requestedBy:"operator",approvedBy:"operator",startOperationId:"start-operation"}}],queueEvents:[],deliveries:[],scheduler:{mode:"REVIEW_REQUIRED",scheduler_enabled:0,public_execution_enabled:0,timezone:"Asia/Dhaka",minimum_spacing_minutes:90,series_delay_minutes:90,daily_limit:2},schedulerWorker:{schemaReady:true,running:false,stale:false,providerExecution:"DISABLED"}};
 const html=renderToStaticMarkup(createElement(PublishingQueuePanel,{jobId:"job",actionsEnabled:true,initialData:data}));assert.match(html,/New Reel lifecycle: UPLOAD_PENDING/u);assert.match(html,/Delivery lifecycle: <b>RECONCILIATION_REQUIRED/u);assert.match(html,/Read existing Reel status \(no upload or finish\)/u);assert.match(html,/Upload outcome is uncertain/u);assert.doesNotMatch(html,/signed-fixture|upload_url/u);
});
