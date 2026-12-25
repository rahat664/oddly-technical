import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { inspectAssetPlanningWorkers, inspectOrphanedAssetPlanning, recoverOrphanedAssetPlanning, type AssetPlanningWorkerInspection } from "../db/asset-planning-recovery.js";
import { retryCurrentStage } from "../db/stages.js";
import { createOperatorServer } from "../operator/api/server.js";
import { createTestOperator, createTestOperatorSession, TEST_OPERATOR } from "./helpers/operator-auth.js";

const STAGE_ID="35532eb4-d85f-498a-8aab-3abb90dc911d";
const STARTED="2020-01-01 00:00:00";
const noWorker=():AssetPlanningWorkerInspection=>({state:"absent",processIds:[]});

function fixture(){
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorExecutionSchema(db);createTestOperator(db);
 const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"QR production recovery fixture"});
 const other=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"unrelated fixture"});
 db.prepare("UPDATE jobs SET status='running',current_stage='asset_planning' WHERE id=?").run(job.id);
 const stageId=STAGE_ID;
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at) VALUES(?,?,'asset_planning','running',1,?,?)")
  .run(stageId,job.id,JSON.stringify({parentResearchStageRunId:"research-parent",parentResearchValidationStageRunId:"validation-parent"}),STARTED);
 return {db,jobId:job.id,stageId,otherId:other.id};
}
function recover(f:ReturnType<typeof fixture>,inspectWorkers=noWorker){return recoverOrphanedAssetPlanning(f.db,{jobId:f.jobId,confirmedJobId:f.jobId,stageRunId:f.stageId,expectedStartedAt:STARTED,confirmedNoActiveWorker:true,operator:TEST_OPERATOR,inspectWorkers,now:()=>new Date("2026-10-28T00:00:00.000Z")});}

test("asset-planning orphan recovery records unknown-cause audit atomically and remains retry-compatible",()=>{
 const f=fixture();try{
  const before=f.db.prepare("SELECT id,type,payload_json FROM events ORDER BY id").all();
  const result=recover(f);assert.equal(result.disposition,"interrupted");assert.ok(result.recoveryEventId);
  const old=f.db.prepare("SELECT status,error,output_json,finished_at FROM stage_runs WHERE id=?").get(f.stageId) as any;
  assert.equal(old.status,"failed");assert.equal(old.output_json,null);assert.match(old.error,/cause unknown/u);assert.ok(old.finished_at);
  assert.deepEqual(f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(f.jobId),{status:"failed",current_stage:"asset_planning"});
  const audit=f.db.prepare("SELECT payload_json FROM events WHERE id=?").get(result.recoveryEventId) as {payload_json:string};const p=JSON.parse(audit.payload_json);
  assert.equal(p.operatorId,TEST_OPERATOR.id);assert.equal(p.operatorUsername,TEST_OPERATOR.username);assert.equal(p.cause,"unknown");assert.equal(p.observedCondition,"orphaned_worker_absent");assert.equal(p.retryCreated,false);assert.equal(p.outputFabricated,false);
  assert.deepEqual(f.db.prepare("SELECT id,type,payload_json FROM events WHERE id<=? ORDER BY id").all((before.at(-1) as any).id),before);
  const again=recover(f);assert.equal(again.disposition,"already_interrupted");assert.equal(again.recoveryEventId,result.recoveryEventId);
  assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='asset_planning_interrupted'").get(f.jobId) as any).n,1);
  const retry=retryCurrentStage(f.db,f.jobId,"asset_planning",f.stageId);
  assert.equal(retry.status,"running");assert.equal(retry.current_stage,"asset_planning");
  const attempts=f.db.prepare("SELECT id,status,attempt,input_json FROM stage_runs WHERE job_id=? AND stage='asset_planning' ORDER BY attempt").all(f.jobId) as any[];
  assert.equal(attempts.length,2);assert.equal(attempts[0].status,"failed");assert.equal(attempts[1].attempt,2);assert.equal(JSON.parse(attempts[1].input_json).parentResearchStageRunId,"research-parent");
  assert.deepEqual(f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(f.otherId),{status:"created",current_stage:null});
 }finally{f.db.close();}
});

test("Windows worker inspection does not count its own inspection process",()=>{
 if(process.platform!=="win32")return;
 assert.deepEqual(inspectAssetPlanningWorkers("8e648c43-2631-478f-b514-c57c3e5249f2"),{state:"absent",processIds:[]});
});

test("asset-planning recovery rejects active worker, recent stage, and existing output or artifact",()=>{
 const f=fixture();try{
  assert.ok(inspectOrphanedAssetPlanning(f.db,f.jobId,f.stageId,()=>({state:"present",processIds:[42]})).reasons.includes("asset_planning_worker_active"));
  assert.throws(()=>recover(f,()=>({state:"present",processIds:[42]})),/asset_planning_worker_active/u);
  f.db.prepare("UPDATE stage_runs SET started_at=CURRENT_TIMESTAMP WHERE id=?").run(f.stageId);
  assert.ok(inspectOrphanedAssetPlanning(f.db,f.jobId,f.stageId,noWorker).reasons.includes("stage_not_stale"));
  f.db.prepare("UPDATE stage_runs SET started_at=?,output_json='{}' WHERE id=?").run(STARTED,f.stageId);
  assert.ok(inspectOrphanedAssetPlanning(f.db,f.jobId,f.stageId,noWorker).reasons.includes("stage_not_running_without_output"));
  f.db.prepare("UPDATE stage_runs SET output_json=NULL WHERE id=?").run(f.stageId);
  f.db.prepare("INSERT INTO artifacts(id,job_id,stage,kind,path,sha256) VALUES(?,?,'asset_planning','fixture','fixture.bin',?)").run(crypto.randomUUID(),f.jobId,"a".repeat(64));
  assert.ok(inspectOrphanedAssetPlanning(f.db,f.jobId,f.stageId,noWorker).reasons.includes("stage_artifact_exists"));
 }finally{f.db.close();}
});

test("asset-planning recovery rejects wrong job, wrong stage, and active execution lease",()=>{
 const f=fixture();try{
  assert.throws(()=>recoverOrphanedAssetPlanning(f.db,{jobId:f.otherId,confirmedJobId:f.otherId,stageRunId:f.stageId,expectedStartedAt:STARTED,confirmedNoActiveWorker:true,operator:TEST_OPERATOR,inspectWorkers:noWorker}),/stage_run_not_found_for_job/u);
  f.db.prepare("UPDATE stage_runs SET stage='voice_qa' WHERE id=?").run(f.stageId);
  assert.throws(()=>recoverOrphanedAssetPlanning(f.db,{jobId:f.jobId,confirmedJobId:f.jobId,stageRunId:f.stageId,expectedStartedAt:STARTED,confirmedNoActiveWorker:true,operator:TEST_OPERATOR,inspectWorkers:noWorker}),/stage_run_is_not_asset_planning/u);
  f.db.prepare("UPDATE stage_runs SET stage='asset_planning' WHERE id=?").run(f.stageId);
  f.db.prepare("INSERT INTO operator_executions(id,job_id,stage_run_id,stage,status,worker_pid,heartbeat_at) VALUES(?,?,?,'asset_planning','executing',99,CURRENT_TIMESTAMP)").run(crypto.randomUUID(),f.jobId,f.stageId);
  assert.throws(()=>recover(f),/active_operator_execution/u);
 }finally{f.db.close();}
});

test("audit insertion failure rolls back stage and job transition",()=>{
 const f=fixture();try{
  f.db.exec("CREATE TRIGGER reject_asset_planning_recovery BEFORE INSERT ON events WHEN NEW.type='asset_planning_interrupted' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
  assert.throws(()=>recover(f),/audit unavailable/u);
  assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.stageId) as any).status,"running");
  assert.equal((f.db.prepare("SELECT status FROM jobs WHERE id=?").get(f.jobId) as any).status,"running");
  assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='pipeline_stage_failed'").get(f.jobId) as any).n,0);
 }finally{f.db.close();}
});

test("concurrent recovery requests append one audit and preserve one failed attempt",async()=>{
 const f=fixture();try{
  const input={jobId:f.jobId,confirmedJobId:f.jobId,stageRunId:f.stageId,expectedStartedAt:STARTED,confirmedNoActiveWorker:true as const,operator:TEST_OPERATOR,inspectWorkers:noWorker};
  const results=await Promise.all([Promise.resolve().then(()=>recoverOrphanedAssetPlanning(f.db,input)),Promise.resolve().then(()=>recoverOrphanedAssetPlanning(f.db,input))]);
  assert.deepEqual(results.map(x=>x.disposition).sort(),["already_interrupted","interrupted"]);
  assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='asset_planning_interrupted'").get(f.jobId) as any).n,1);
  assert.equal((f.db.prepare("SELECT count(*) n FROM stage_runs WHERE job_id=? AND stage='asset_planning'").get(f.jobId) as any).n,1);
 }finally{f.db.close();}
});

test("Operator recovery requires authenticated session and valid CSRF",async()=>{
 const f=fixture();const auth=await createTestOperatorSession(f.db);const server=createOperatorServer(f.db,{actionsEnabled:true,writableDb:f.db,expectedOrigin:"http://127.0.0.1:5173",assetPlanningWorkerInspector:noWorker});
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const body={jobId:f.jobId,confirmedJobId:f.jobId,stageRunId:f.stageId,expectedStartedAt:STARTED,confirmedNoActiveWorker:true};
 const send=(headers:Record<string,string>={})=>fetch(`${base}/api/actions/jobs/${f.jobId}/asset-planning-recovery`,{method:"POST",headers:{"Content-Type":"application/json",Origin:"http://127.0.0.1:5173",...headers},body:JSON.stringify(body)});
 try{assert.equal((await fetch(`${base}/api/jobs/${f.jobId}/asset-planning-recovery?stageRunId=${f.stageId}`)).status,401);const status=await fetch(`${base}/api/jobs/${f.jobId}/asset-planning-recovery?stageRunId=${f.stageId}`,{headers:{Cookie:auth.Cookie}});assert.equal(status.status,200);assert.equal((await status.json() as any).eligible,true);assert.equal((await send()).status,401);assert.equal((await send({...auth,"X-CSRF-Token":"invalid"})).status,403);assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.stageId) as any).status,"running");const ok=await send(auth);assert.equal(ok.status,200);const result=await ok.json() as any;assert.equal(result.disposition,"interrupted");const event=f.db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='asset_planning_interrupted'").get(f.jobId) as any;assert.equal(JSON.parse(event.payload_json).operatorId,TEST_OPERATOR.id)}finally{await new Promise<void>(resolve=>server.close(()=>resolve()));f.db.close();}
});
