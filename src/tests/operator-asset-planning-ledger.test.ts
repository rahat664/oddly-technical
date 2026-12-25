import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createOperatorAssetPlanningLedger, OperatorAssetPlanningLlmLedger, operatorAssetPlanningLedgerSnapshot } from "../db/operator-execution-llm-ledger.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { withOperatorLlmAdmissionContext } from "../core/operator-llm-admission-context.js";
import { spendResearchBudget } from "../core/research-budget.js";
import { ASSET_PLANNING_LLM_REQUEST_LIMIT, ASSET_PLANNING_LLM_REQUEST_LIMIT_ENV, loadAssetPlanningConfig } from "../core/asset-planning-config.js";
import { generateAssetPlanningDraft, type AssetPlanningPromptInput } from "../core/run-asset-planning-stage.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { createStageExecutionRegistry, StageExecutionManager } from "../operator/api/stage-execution.js";

const JOB = "8e648c43-2631-478f-b514-c57c3e5249f2";
const STAGE_RUN = "094181b8-1c65-443a-a3fc-e6935619a8c5";
const EXECUTION = "fixture-execution-asset-planning";
const input: AssetPlanningPromptInput = {
  topic:"Fixture topic", visualPotential:null,premise:null,topicArea:null,editorialFormat:null,viewerValue:null,durationSeconds:20,
  narration:"A supported test narration.",sections:[{id:"hook",text:"A supported test narration."}],
};
const draft = {scenes:[{sectionIds:["hook"],purpose:"explain",visual:{type:"motion_graphic",description:"Simple diagram",composition:"Centered",motion:"fade_in"},onScreenText:[],acquisition:{query:"",fallbackStrategy:"Use typography"}}]};

function fixture(db = new Database(":memory:"), jobId = JOB, stageRunId = STAGE_RUN, executionId = EXECUTION, limit = 16) {
  initializeSchema(db); initializeOperatorExecutionSchema(db);
  db.prepare("INSERT INTO jobs(id,brand_id,content_type,topic,status,current_stage) VALUES(?,?,?,'Ledger fixture','running','asset_planning')").run(jobId,"oddly-technical","short");
  db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(jobId,"job_created","{}");
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt) VALUES(?,?,'asset_planning','running',3)").run(stageRunId,jobId);
  db.prepare("INSERT INTO operator_executions(id,job_id,stage_run_id,stage,status) VALUES(?,?,?,'asset_planning','queued')").run(executionId,jobId,stageRunId);
  createOperatorAssetPlanningLedger(db,{jobId,stageRunId,executionId,requestLimit:limit});
  db.prepare("UPDATE operator_executions SET status='executing',worker_pid=?,started_at=CURRENT_TIMESTAMP WHERE id=?").run(process.pid,executionId);
  return {db, context:new OperatorAssetPlanningLlmLedger(db,{jobId,stageRunId,executionId,requestLimit:limit}),jobId,stageRunId,executionId};
}

test("asset planning request limit is 16, positive, bounded, and independently configurable",()=>{
  assert.equal(ASSET_PLANNING_LLM_REQUEST_LIMIT,16);
  assert.equal(loadAssetPlanningConfig({}).maxLlmRequests,16);
  assert.equal(loadAssetPlanningConfig({[ASSET_PLANNING_LLM_REQUEST_LIMIT_ENV]:"8"} as NodeJS.ProcessEnv).maxLlmRequests,8);
  for(const value of ["0","-1","1.5","abc","17","999"]) assert.throws(()=>loadAssetPlanningConfig({[ASSET_PLANNING_LLM_REQUEST_LIMIT_ENV]:value} as NodeJS.ProcessEnv));
});

test("execution migration upgrades a partial disposable schema idempotently and preserves pipeline audit state",()=>{
  const db=new Database(":memory:");
  try {
    initializeSchema(db);
    db.prepare("INSERT INTO jobs(id,brand_id,content_type,topic,status,current_stage) VALUES('migration-job','oddly-technical','short','Migration fixture','waiting_approval','topic_approval')").run();
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt) VALUES('migration-stage','migration-job','topic_approval','completed',1)").run();
    db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status,note) VALUES('migration-approval','migration-job','migration-stage','topic_approval','approved','TEST_ONLY')").run();
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES('migration-job','fixture_audit','{}')").run();
    db.exec(`CREATE TABLE operator_executions(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id),stage_run_id TEXT NOT NULL REFERENCES stage_runs(id),stage TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('queued','executing','succeeded','failed','interrupted')),started_at TEXT,finished_at TEXT,error TEXT,result_json TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    db.prepare("INSERT INTO operator_executions(id,job_id,stage_run_id,stage,status) VALUES('migration-execution','migration-job','migration-stage','topic_approval','succeeded')").run();
    const before={job:db.prepare("SELECT * FROM jobs WHERE id='migration-job'").get(),stage:db.prepare("SELECT * FROM stage_runs WHERE id='migration-stage'").get(),approval:db.prepare("SELECT * FROM approvals WHERE id='migration-approval'").get(),events:db.prepare("SELECT * FROM events WHERE job_id='migration-job'").all(),execution:db.prepare("SELECT id,job_id,stage_run_id,stage,status,started_at,finished_at,error,result_json,created_at FROM operator_executions WHERE id='migration-execution'").get(),version:db.pragma("user_version",{simple:true})};
    initializeOperatorExecutionSchema(db); initializeOperatorExecutionSchema(db);
    assert.deepEqual(db.prepare("SELECT * FROM jobs WHERE id='migration-job'").get(),before.job);
    assert.deepEqual(db.prepare("SELECT * FROM stage_runs WHERE id='migration-stage'").get(),before.stage);
    assert.deepEqual(db.prepare("SELECT * FROM approvals WHERE id='migration-approval'").get(),before.approval);
    assert.deepEqual(db.prepare("SELECT * FROM events WHERE job_id='migration-job'").all(),before.events);
    assert.deepEqual(db.prepare("SELECT id,job_id,stage_run_id,stage,status,started_at,finished_at,error,result_json,created_at FROM operator_executions WHERE id='migration-execution'").get(),before.execution);
    assert.equal(db.pragma("user_version",{simple:true}),before.version);
    assert.equal(db.pragma("integrity_check",{simple:true}),"ok"); assert.deepEqual(db.pragma("foreign_key_check"),[]);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_execution_llm_requests'").get());
  } finally {db.close();}
});

test("asset-planning Operator preflight fails closed before provider probing when durable ledger schema is absent",async()=>{
  const db=new Database(":memory:"); initializeSchema(db);
  db.prepare("INSERT INTO jobs(id,brand_id,content_type,topic,status,current_stage) VALUES('preflight-job','oddly-technical','short','Preflight','running','asset_planning')").run();
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt) VALUES('preflight-stage','preflight-job','asset_planning','running',1)").run();
  let healthCalls=0;
  try {
    const manager=new StageExecutionManager(db,createStageExecutionRegistry({llmHealth:async()=>{healthCalls++;return{expectedModel:"fixture",expectedModelLoaded:true};}}));
    const result=await manager.preflight("preflight-job","asset_planning","preflight-stage");
    assert.equal(result.ready,false); assert.equal(result.stageRunValid,true); assert.equal(healthCalls,0);
    assert.match(result.diagnostics.join(" "),/durable asset-planning LLM request ledger schema is not installed/i);
  } finally {db.close();}
});

test("asset-planning model generation fails closed without an Operator ledger context",async()=>{
  const original=globalThis.fetch; let transports=0;
  globalThis.fetch=async()=>{transports++;return new Response("{}",{status:200});};
  try { await assert.rejects(()=>generateAssetPlanningDraft(input),/operator_llm_admission_context_required/); assert.equal(transports,0); }
  finally {globalThis.fetch=original;}
});

test("each asset-planning inference is durably admitted before transport and request 17 is denied",async()=>{
  const f=fixture(); const original=globalThis.fetch; let inferenceTransports=0;
  globalThis.fetch=async(url,init)=>{
    if(String(url).endsWith("/v1/models")) return new Response(JSON.stringify({data:[{id:loadLlmRuntimeConfig().modelAlias}]}),{status:200});
    assert.equal(init?.method,"POST");
    const row=f.db.prepare("SELECT COUNT(*) n FROM operator_execution_llm_requests WHERE execution_id=? AND status!='denied'").get(f.executionId) as {n:number};
    assert.equal(row.n,inferenceTransports+1,"admission must be committed before inference fetch");
    inferenceTransports++;
    return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(draft)}}]}),{status:200});
  };
  try {
    await withOperatorLlmAdmissionContext(f.context,async()=>{
      for(let i=0;i<16;i++) { const response=await generateAssetPlanningDraft(input); assert.deepEqual(response,draft); }
      await assert.rejects(()=>generateAssetPlanningDraft(input),/operator_llm_request_budget_exhausted/);
    });
    const rows=f.db.prepare("SELECT status,COUNT(*) n FROM operator_execution_llm_requests WHERE execution_id=? GROUP BY status ORDER BY status").all(f.executionId) as {status:string;n:number}[];
    assert.equal(inferenceTransports,16);
    assert.deepEqual(rows,[{status:"denied",n:1},{status:"succeeded",n:16}]);
    const snap=operatorAssetPlanningLedgerSnapshot(f.db,f.stageRunId)!;
    assert.equal(snap.admitted,16); assert.equal(snap.denied,1); assert.equal(snap.unresolved,0);
  } finally {globalThis.fetch=original;f.db.close();}
});

test("concurrent asset-planning admissions serialize at the configured ceiling",async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"harness-asset-ledger-concurrent-"));
  const file=path.join(directory,"ledger.sqlite"); const f=fixture(new Database(file),"concurrent-job","concurrent-stage","concurrent-execution",16);
  const secondDb=new Database(file); secondDb.pragma("foreign_keys=ON"); secondDb.pragma("busy_timeout=5000");
  const second=new OperatorAssetPlanningLlmLedger(secondDb,{jobId:f.jobId,stageRunId:f.stageRunId,executionId:f.executionId,requestLimit:16});
  try {
    const results=await Promise.all(Array.from({length:24},(_,index)=>withOperatorLlmAdmissionContext(index%2?f.context:second,()=>Promise.resolve().then(()=>spendResearchBudget("llm",{provider:"llama.cpp",model:"fixture"}))).then(value=>({status:"fulfilled" as const,value}),reason=>({status:"rejected" as const,reason}))));
    const admitted=results.filter(x=>x.status==="fulfilled"); const denied=results.filter(x=>x.status==="rejected");
    assert.equal(admitted.length,16); assert.equal(denied.length,8);
    assert.ok(denied.every(x=>x.status==="rejected"&&/operator_llm_request_budget_exhausted/.test(String(x.reason))));
    const snap=operatorAssetPlanningLedgerSnapshot(f.db,f.stageRunId)!; assert.equal(snap.admitted,16); assert.equal(snap.denied,8);
  } finally {secondDb.close();f.db.close();fs.rmSync(directory,{recursive:true,force:true});}
});

test("failed transport remains charged and is never refunded",async()=>{
  const f=fixture(); const original=globalThis.fetch;
  globalThis.fetch=async(url)=>String(url).endsWith("/v1/models")
    ? new Response(JSON.stringify({data:[{id:loadLlmRuntimeConfig().modelAlias}]}),{status:200})
    : new Response("rejected",{status:400});
  try {
    await withOperatorLlmAdmissionContext(f.context,()=>assert.rejects(()=>generateAssetPlanningDraft(input),/LLM HTTP 400/));
    const snap=operatorAssetPlanningLedgerSnapshot(f.db,f.stageRunId)!;
    assert.equal(snap.admitted,1); assert.equal(snap.failed,1); assert.equal(snap.unresolved,0); assert.equal(snap.requestLimit,16);
  } finally {globalThis.fetch=original;f.db.close();}
});

test("unresolved admission survives database reopen and wrong job or stage bindings are rejected",()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),"harness-asset-ledger-")),"ledger.sqlite");
  try {
    const first=fixture(new Database(file),"job-fixture","stage-fixture","execution-fixture",16);
    const admission=withOperatorLlmAdmissionContext(first.context,()=>spendResearchBudget("llm",{provider:"llama.cpp",model:"fixture"}));
    assert.ok(admission);
    first.db.close();
    const reopened=new Database(file);
    try {
      const row=reopened.prepare("SELECT job_id,stage_run_id,execution_id,status FROM operator_execution_llm_requests WHERE request_id=?").get(admission) as any;
      assert.deepEqual(row,{job_id:"job-fixture",stage_run_id:"stage-fixture",execution_id:"execution-fixture",status:"admitted"});
      assert.throws(()=>new OperatorAssetPlanningLlmLedger(reopened,{jobId:"other-job",stageRunId:"stage-fixture",executionId:"execution-fixture",requestLimit:16}),/operator_llm_ledger_execution_owner_invalid|operator_llm_ledger_binding_or_limit_mismatch/);
    } finally {reopened.close();}
  } finally {fs.rmSync(path.dirname(file),{recursive:true,force:true});}
});
