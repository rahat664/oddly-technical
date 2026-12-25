import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { initializeOperatorExecutionSchema, hasOperatorOrchestrationSchema } from "../db/operator-execution-schema.js";
import { createJob } from "../db/jobs.js";
import { decideCurrentApproval, startPipeline } from "../db/stages.js";
import { OrchestrationManager } from "../operator/api/orchestration.js";
import { StageExecutionManager, createStageExecutionRegistry } from "../operator/api/stage-execution.js";
import { createOperatorServer } from "../operator/api/server.js";
import { buildTopicEvaluation } from "../core/topic-evaluation.js";
import { loadTopicScoringConfig } from "../core/topic-strategy.js";
import { createTestOperator } from "./helpers/operator-auth.js";
import { bootstrapLocalAdministrator } from "../operator/api/auth.js";

function fixture(stage:"topic_approval"|"final_approval"|"research"|"render_qa"="topic_approval") {
  const db=new Database(":memory:"); initializeSchema(db); initializeOperatorExecutionSchema(db); const operator=createTestOperator(db);
  const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Orchestration fixture"});
  const status=stage==="topic_approval"||stage==="final_approval"?"waiting_approval":"running";
  db.prepare("UPDATE jobs SET status=?,current_stage=? WHERE id=?").run(status,stage,job.id);
  const runId=`${stage}-run`;
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(?,?,?,'running',1,CURRENT_TIMESTAMP)").run(runId,job.id,stage);
  if(stage==="topic_approval"||stage==="final_approval")db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status,note) VALUES(?,?,?,?,?,NULL)").run(`${stage}-approval`,job.id,runId,stage,"pending");
  const manager=new StageExecutionManager(db);
  const orchestration=new OrchestrationManager(db,manager,{maxTransitions:13,maxRuntimeMs:10000,maxConsecutiveFailures:1,pollIntervalMs:5});
  return {db,job,runId,manager,orchestration,operator};
}
async function waitForStatus(manager:OrchestrationManager,id:string,status:string){for(let i=0;i<1000;i++){const row=manager.get(id);if(row?.status===status)return row;await new Promise(resolve=>setTimeout(resolve,5));}const last=manager.get(id);throw new Error(`orchestration did not reach ${status}; current=${last?.status}; reason=${last?.pauseReason}; error=${last?.error}`);}

test("operator orchestration schema is explicit and is not part of the harness core schema",()=>{
  const db=new Database(":memory:");try{initializeSchema(db);assert.equal(hasOperatorOrchestrationSchema(db),false);initializeOperatorExecutionSchema(db);assert.equal(hasOperatorOrchestrationSchema(db),true);}finally{db.close();}
});

test("real topic-evaluation adapter persists output, passes the generic gate, and pauses at topic approval",async()=>{
  const db=new Database(":memory:");initializeSchema(db);initializeOperatorExecutionSchema(db);const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Orchestration topic fixture"});startPipeline(db,job.id);const run=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='topic_evaluation'").get(job.id) as {id:string};
  const draft={topic:job.topic,angle:"A verified technical explanation",curiosityGap:"What is the specific mechanism?",targetViewer:"General tech-curious viewers",whyNow:"Evergreen explainer",estimatedDurationSeconds:30,dimensions:{audience_curiosity:70,brand_fit:70,short_form_potential:70,originality_opportunity:70,demand_or_trend:70,historical_channel_fit:70,target_market_relevance:70,evergreen_value:70,subscriber_conversion_potential:70,share_potential:70},editorialChecks:{weird_or_interesting:true,normal_person_cares:true,clearly_explainable:true,satisfying_payoff:true,original_perspective_opportunity:true},penalties:[],confidence:80,strengths:["Clear explainable angle"],concerns:[]};
  try{const registry=createStageExecutionRegistry({evaluateTopic:async()=>({evaluation:buildTopicEvaluation(draft,loadTopicScoringConfig()),generationTokensPerSecond:null}),llmHealth:async()=>({expectedModel:"isolated-model",expectedModelLoaded:true})});const execution=new StageExecutionManager(db,registry);const orchestration=new OrchestrationManager(db,execution,{maxTransitions:13,maxRuntimeMs:10000,maxConsecutiveFailures:1,pollIntervalMs:5});const started=await orchestration.start(job.id,"topic_evaluation",run.id,true);const waiting=await waitForStatus(orchestration,started.id,"waiting_approval");assert.equal(waiting.currentStage,"topic_approval");assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(run.id) as any).status,"completed");assert.ok((db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(run.id) as any).output_json);assert.equal((db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(job.id) as any).current_stage,"topic_approval");assert.equal((db.prepare("SELECT status FROM approvals WHERE job_id=? AND stage='topic_approval'").get(job.id) as any).status,"pending");}finally{db.close();}
});

test("operator pause waits for the in-flight stage and stops at the next safe boundary",async()=>{
  const db=new Database(":memory:");initializeSchema(db);initializeOperatorExecutionSchema(db);const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Cooperative pause fixture"});startPipeline(db,job.id);const run=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='topic_evaluation'").get(job.id) as {id:string};let entered!:()=>void;let release!:()=>void;const enteredPromise=new Promise<void>(resolve=>{entered=resolve});const gate=new Promise<void>(resolve=>{release=resolve});
  const draft={topic:job.topic,angle:"A verified technical explanation",curiosityGap:"What is the specific mechanism?",targetViewer:"General tech-curious viewers",whyNow:"Evergreen explainer",estimatedDurationSeconds:30,dimensions:{audience_curiosity:70,brand_fit:70,short_form_potential:70,originality_opportunity:70,demand_or_trend:70,historical_channel_fit:70,target_market_relevance:70,evergreen_value:70,subscriber_conversion_potential:70,share_potential:70},editorialChecks:{weird_or_interesting:true,normal_person_cares:true,clearly_explainable:true,satisfying_payoff:true,original_perspective_opportunity:true},penalties:[],confidence:80,strengths:["Clear explainable angle"],concerns:[]};
  try{const registry=createStageExecutionRegistry({evaluateTopic:async()=>{entered();await gate;return{evaluation:buildTopicEvaluation(draft,loadTopicScoringConfig()),generationTokensPerSecond:null}},llmHealth:async()=>({expectedModel:"isolated-model",expectedModelLoaded:true})});const manager=new StageExecutionManager(db,registry);const orchestration=new OrchestrationManager(db,manager,{maxTransitions:13,maxRuntimeMs:10000,maxConsecutiveFailures:3,pollIntervalMs:5});const item=await orchestration.start(job.id,"topic_evaluation",run.id,true);await enteredPromise;const requested=orchestration.pause(job.id,item.id);assert.equal(requested.pauseRequested,true);release();const paused=await waitForStatus(orchestration,item.id,"paused_operator");assert.equal(paused.currentStage,"topic_approval");assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(job.id) as any).current_stage,"topic_approval");}finally{release();db.close();}
});

test("orchestration controls are opt-in and the read-only history endpoint remains available",async()=>{
  const f=fixture("final_approval");const server=createOperatorServer(f.db,{actionsEnabled:false,executionEnabled:false,orchestrationEnabled:false,writableDb:f.db,expectedOrigin:"http://127.0.0.1:5173"});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const base=`http://127.0.0.1:${(server.address() as any).port}`;
  try{const caps=await (await fetch(`${base}/api/capabilities`)).json() as any;assert.equal(caps.orchestrationEnabled,false);const history=await fetch(`${base}/api/jobs/${f.job.id}/orchestrations`);assert.equal(history.status,200);const start=await fetch(`${base}/api/actions/jobs/${f.job.id}/orchestration/start`,{method:"POST",headers:{Origin:"http://127.0.0.1:5173","Content-Type":"application/json"},body:JSON.stringify({stage:"final_approval",stageRunId:f.runId,confirmed:true})});assert.equal(start.status,403);assert.equal((f.db.prepare("SELECT count(*) n FROM operator_orchestrations WHERE job_id=?").get(f.job.id) as any).n,0);}finally{await new Promise<void>(resolve=>server.close(()=>resolve()));f.db.close();}
});

test("enabled orchestration cannot accept typed approval without an authenticated operator principal",async()=>{
  const f=fixture("final_approval");f.db.prepare("DELETE FROM operator_users").run();await bootstrapLocalAdministrator(f.db,"orchestration.operator","isolated orchestration password");const manager=new OrchestrationManager(f.db,f.manager,{maxTransitions:13,maxRuntimeMs:10000,maxConsecutiveFailures:3,pollIntervalMs:5});const server=createOperatorServer(f.db,{actionsEnabled:true,executionEnabled:true,orchestrationEnabled:true,writableDb:f.db,executionManager:f.manager,orchestrationManager:manager,expectedOrigin:"http://127.0.0.1:5173"});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const base=`http://127.0.0.1:${(server.address() as any).port}`;const post=async(path:string,payload:unknown,headers:Record<string,string>={})=>fetch(base+path,{method:"POST",headers:{Origin:"http://127.0.0.1:5173","Content-Type":"application/json",...headers},body:JSON.stringify(payload)});
  try{const url=`/api/actions/jobs/${f.job.id}/orchestration/start`;const unauth=await post(url,{stage:"final_approval",stageRunId:f.runId,confirmed:true});assert.equal(unauth.status,401);const login=await post("/api/auth/login",{username:"orchestration.operator",password:"isolated orchestration password"});assert.equal(login.status,200);const authBody=await login.json() as any;const headers={Cookie:login.headers.get("set-cookie")!.split(";")[0]!,"X-CSRF-Token":authBody.csrfToken};const start=await post(url,{stage:"final_approval",stageRunId:f.runId,confirmed:true},headers);assert.equal(start.status,202);const started=(await start.json() as any).orchestration;assert.equal(started.status,"waiting_approval");const decided=await post(`/api/actions/jobs/${f.job.id}/approval-decision`,{stageRunId:f.runId,approvalId:"final_approval-approval",decision:"approved",note:"reviewed",approver:"typed identity must not authorize"},headers);assert.equal(decided.status,409);assert.equal((await decided.json() as any).error.code,"action_rejected");assert.equal((f.db.prepare("SELECT status FROM approvals WHERE id='final_approval-approval'").get() as any).status,"pending");assert.equal((await waitForStatus(manager,started.id,"waiting_approval")).status,"waiting_approval");const history=await (await fetch(`${base}/api/jobs/${f.job.id}/orchestrations`)).json() as any[];assert.equal(history.length,1);}finally{await new Promise<void>(resolve=>server.close(()=>resolve()));f.db.close();}
});

test("Run Until Approval durably pauses, rejects stale or rejected approval, and completes only after exact approval resume",async()=>{
  const f=fixture("final_approval");
  try{
    const item=await f.orchestration.start(f.job.id,"final_approval",f.runId,true);
    assert.equal(item.status,"waiting_approval");
    await assert.rejects(()=>f.orchestration.resume(f.job.id,"not-an-id"),/not found/i);
    await assert.rejects(()=>f.orchestration.resume(f.job.id,item.id),/must be approved/i);
    decideCurrentApproval(f.db,f.job.id,"approved","operator approved", "final_approval-approval",f.runId,f.operator);
    const completed=await f.orchestration.resume(f.job.id,item.id);
    assert.ok(["running","completed"].includes(completed.status),`${completed.status}: ${completed.error} / ${completed.pauseReason}`);
    const finished=await waitForStatus(f.orchestration,item.id,"completed");
    assert.equal(finished.status,"completed");
    assert.equal((f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(f.job.id) as any).status,"completed");
    assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='pipeline_completed'").get(f.job.id) as any).n,1);
  }finally{f.db.close();}
});

test("rejected approval cannot resume orchestration and duplicate orchestration claims fail",async()=>{
  const f=fixture();
  try{
    const item=await f.orchestration.start(f.job.id,"topic_approval",f.runId,true);
    assert.equal(item.status,"waiting_approval");
    await assert.rejects(()=>f.orchestration.start(f.job.id,"topic_approval",f.runId,true),/unique|constraint|active/i);
    decideCurrentApproval(f.db,f.job.id,"rejected","not approved", "topic_approval-approval",f.runId,f.operator);
    await assert.rejects(()=>f.orchestration.resume(f.job.id,item.id),/rejected/i);
    assert.equal(f.orchestration.get(item.id)?.status,"waiting_approval");
    assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage,"topic_approval");
  }finally{f.db.close();}
});

test("unavailable configured provider pauses durably without executing or advancing",async()=>{
  const f=fixture("research");
  try{
    const manager=new StageExecutionManager(f.db,{research:{stage:"research",operation:"test provider preflight",provider:"mock local LLM",costWarning:null,preflight:async()=>({ready:false,diagnostics:["Configured local LLM unavailable: ECONNREFUSED 127.0.0.1:8080"],provider:"mock local LLM",costWarning:null,operation:"test provider preflight"}),execute:async()=>({status:"failed",error:"must not execute"})}} as any);
    const orchestration=new OrchestrationManager(f.db,manager,{maxTransitions:13,maxRuntimeMs:10000,maxConsecutiveFailures:1,pollIntervalMs:5});
    const item=await orchestration.start(f.job.id,"research",f.runId,true);
    const blocked=await waitForStatus(orchestration,item.id,"blocked_prerequisite");
    assert.match(blocked.pauseReason??"",/ECONNREFUSED|provider|configured/i);
    assert.equal((f.db.prepare("SELECT count(*) n FROM operator_executions WHERE job_id=?").get(f.job.id) as any).n,0);
    assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage,"research");
  }finally{f.db.close();}
});

test("operator pause is cooperative and restart recovery marks active orchestration interrupted without rerunning",async()=>{
  const f=fixture("research");
  try{
    // Keep this recovery test independent of whether the developer's real LLM happens to be online.
    // The scenario under test is an unavailable prerequisite before any durable stage execution exists.
    const manager=new StageExecutionManager(f.db,{research:{stage:"research",operation:"research recovery fixture",provider:"test provider",costWarning:null,preflight:async()=>({ready:false,diagnostics:["Configured research prerequisite is unavailable in this recovery fixture"],provider:"test provider",costWarning:null,operation:"research recovery fixture"}),execute:async()=>({status:"failed",error:"must not execute"})}} as any);
    const orchestration=new OrchestrationManager(f.db,manager,{maxTransitions:13,maxRuntimeMs:10000,maxConsecutiveFailures:1,pollIntervalMs:5});
    const item=await orchestration.start(f.job.id,"research",f.runId,true);
    const blocked=await waitForStatus(orchestration,item.id,"blocked_prerequisite");
    assert.equal(blocked.status,"blocked_prerequisite");
    f.db.prepare("UPDATE operator_orchestrations SET status='running',worker_pid=-999999 WHERE id=?").run(item.id);
    orchestration.recoverAfterRestart();
    assert.equal(orchestration.get(item.id)?.status,"interrupted");
    await assert.rejects(()=>orchestration.resume(f.job.id,item.id),/no authoritative persisted output/i);
    assert.equal((f.db.prepare("SELECT count(*) n FROM operator_executions WHERE job_id=?").get(f.job.id) as any).n,0);
  }finally{f.db.close();}
});

test("Render QA failure pauses for explicit rework and never creates a render attempt automatically",async()=>{
  const f=fixture("render_qa");
  try{
    const adapter={stage:"render_qa",operation:"controlled failing QA",provider:null,costWarning:null,preflight:async()=>({ready:true,diagnostics:[],provider:null,costWarning:null,operation:"controlled failing QA"}),execute:async({db,stageRunId}:any)=>{db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify({version:1,verdict:"fail",blockers:["frame fidelity mismatch"]}),stageRunId);return{status:"failed",output:{verdict:"fail",blockers:["frame fidelity mismatch"]}};}};
    const manager=new StageExecutionManager(f.db,{render_qa:adapter} as any);const orchestration=new OrchestrationManager(f.db,manager,{maxTransitions:13,maxRuntimeMs:10000,maxConsecutiveFailures:3,pollIntervalMs:5});
    const item=await orchestration.start(f.job.id,"render_qa",f.runId,true);const paused=await waitForStatus(orchestration,item.id,"paused_failure");assert.match(paused.pauseReason??"",/explicit render rework/i);assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage,"render_qa");assert.equal((f.db.prepare("SELECT count(*) n FROM stage_runs WHERE job_id=? AND stage='render'").get(f.job.id) as any).n,0);
  }finally{f.db.close();}
});
