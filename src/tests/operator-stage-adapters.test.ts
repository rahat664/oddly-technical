import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { createJob } from "../db/jobs.js";
import { advancePipelineStage, assertScriptGenerationOutput } from "../db/stages.js";
import { StageExecutionManager, createStageExecutionRegistry, executableStages, type ExecutablePipelineStage } from "../operator/api/stage-execution.js";
import type { TopicConceptEvaluationResult } from "../core/evaluate-topic-concept.js";
import { buildTopicEvaluation, TopicEvaluationSchema } from "../core/topic-evaluation.js";
import { loadTopicScoringConfig } from "../core/topic-strategy.js";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";

function fixture(stage: ExecutablePipelineStage) {
  const db = new Database(":memory:");
  initializeSchema(db);
  initializeOperatorExecutionSchema(db);
  const job = createJob(db, { brandId:"oddly-technical", contentType:"short", topic:"A persisted topic for adapter tests" });
  db.prepare("UPDATE jobs SET status='running',current_stage=? WHERE id=?").run(stage,job.id);
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(?,?,?,'running',1,CURRENT_TIMESTAMP)").run(`${stage}-run`,job.id,stage);
  return {db,job,stageRunId:`${stage}-run`};
}

test("execution registry exposes all ten non-approval stages and never approval stages",()=>{
  assert.deepEqual(executableStages.map(item=>item.stage),["topic_evaluation","research","research_validation","script_generation","voice_generation","voice_qa","asset_planning","asset_acquisition","render","render_qa"]);
  assert.ok(executableStages.every(item=>item.adapterAvailable));
  const manager = new StageExecutionManager(new Database(":memory:"));
  for(const approval of ["topic_approval","script_approval","final_approval"]) assert.equal(manager.adapter(approval),undefined);
});

test("topic evaluation uses the topic already bound to the active job and persists through the existing service",async()=>{
  const f=fixture("topic_evaluation");
  try {
    let received="";
    const mockDraft={topic:f.job.topic,angle:"A verified technical explanation",curiosityGap:"What is the specific mechanism?",targetViewer:"General tech-curious viewers",whyNow:"Evergreen explainer",estimatedDurationSeconds:30,dimensions:{audience_curiosity:70,brand_fit:70,short_form_potential:70,originality_opportunity:70,demand_or_trend:70,historical_channel_fit:70,target_market_relevance:70,evergreen_value:70,subscriber_conversion_potential:70,share_potential:70},editorialChecks:{weird_or_interesting:true,normal_person_cares:true,clearly_explainable:true,satisfying_payoff:true,original_perspective_opportunity:true},penalties:[],confidence:80,strengths:["Clear explainable angle"],concerns:[]};
    const mockedEvaluation={evaluation:buildTopicEvaluation(mockDraft,loadTopicScoringConfig()),generationTokensPerSecond:null} satisfies TopicConceptEvaluationResult;
    const registry=createStageExecutionRegistry({evaluateTopic:async topic=>{received=topic;return mockedEvaluation;},llmHealth:async()=>({expectedModel:"test-local-model",expectedModelLoaded:true})});
    const manager=new StageExecutionManager(f.db,registry);
    const preflight=await manager.preflight(f.job.id,"topic_evaluation",f.stageRunId);
    assert.equal(preflight.ready,true);
    const execution=await manager.start(f.job.id,"topic_evaluation",f.stageRunId);
    for(let i=0;i<100&&managerRecordStatus(f.db,execution.id)!=="succeeded";i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(managerRecordStatus(f.db,execution.id),"succeeded");
    assert.equal(received,f.job.topic);
    assert.doesNotThrow(()=>TopicEvaluationSchema.parse(JSON.parse((f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.stageRunId) as any).output_json).evaluation));
    assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage,"topic_evaluation");
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=?").get(f.job.id) as any).n,1);
  } finally { f.db.close(); }
});

function managerRecordStatus(db:Database.Database,id:string):string|undefined { return (db.prepare("SELECT status FROM operator_executions WHERE id=?").get(id) as {status:string}|undefined)?.status; }

test("research adapter fails preflight clearly when the configured local model is unavailable",async()=>{
  const f=fixture("research");
  try {
    const manager=new StageExecutionManager(f.db,createStageExecutionRegistry({llmHealth:async()=>{throw new Error("LLM server unavailable: fetch failed");}}));
    const result=await manager.preflight(f.job.id,"research",f.stageRunId);
    assert.equal(result.ready,false);
    assert.equal(result.providerConfigured,true);
    assert.equal(result.providerHealthy,false);
    assert.ok(result.diagnostics.some(item=>item.includes("fetch failed")));
    assert.equal(managerRecordStatus(f.db,"absent"),undefined);
  } finally {f.db.close();}
});

test("research preflight reports search-provider failure independently from a healthy LLM",async()=>{
  const f=fixture("research");
  try {
    const manager=new StageExecutionManager(f.db,createStageExecutionRegistry({
      llmHealth:async()=>({expectedModel:"fixture-local-model",expectedModelLoaded:true}),
      discoveryHealth:async()=>({configured:true,healthy:false,diagnostic:"Local SearXNG is unavailable on the configured endpoint"}),
    }));
    const result=await manager.preflight(f.job.id,"research",f.stageRunId);
    assert.equal(result.providerHealthy,true);
    assert.equal(result.discoveryProviderConfigured,true);
    assert.equal(result.discoveryProviderHealthy,false);
    assert.ok(result.diagnostics.some(item=>item.includes("SearXNG")));
  } finally {f.db.close();}
});

test("research preflight accepts a reachable, schema-valid discovery provider independently",async()=>{
  const f=fixture("research");
  try {
    const manager=new StageExecutionManager(f.db,createStageExecutionRegistry({
      llmHealth:async()=>({expectedModel:"fixture-local-model",expectedModelLoaded:true}),
      discoveryHealth:async()=>({configured:true,healthy:true}),
    }));
    const result=await manager.preflight(f.job.id,"research",f.stageRunId);
    assert.equal(result.providerHealthy,true);
    assert.equal(result.discoveryProviderConfigured,true);
    assert.equal(result.discoveryProviderHealthy,true);
    assert.equal(result.ready,true);
  } finally {f.db.close();}
});

test("research provider health uses its configured timeout instead of interrupting a valid slow local response",async()=>{
  const f=fixture("research");
  try {
    const started=Date.now();
    const manager=new StageExecutionManager(f.db,createStageExecutionRegistry({
      llmHealth:async()=>({expectedModel:"fixture-local-model",expectedModelLoaded:true}),
      discoveryProviderFactory:()=>({name:"bounded-fixture",async search(_query,{signal}){
        await new Promise<void>((resolve,reject)=>{
          const timer=setTimeout(resolve,2700);
          signal.addEventListener("abort",()=>{clearTimeout(timer);reject(new Error("verification_interrupted"));},{once:true});
        });
        return [];
      }}),
    }));
    const result=await manager.preflight(f.job.id,"research",f.stageRunId);
    assert.ok(Date.now()-started>=2600);
    assert.equal(result.discoveryProviderHealthy,true);
    assert.equal(result.ready,true);
  } finally {f.db.close();}
});

test("research validation adapter requires a completed bound research output",async()=>{
  const f=fixture("research_validation");
  try {
    const result=await new StageExecutionManager(f.db).preflight(f.job.id,"research_validation",f.stageRunId);
    assert.equal(result.ready,false);
    assert.match(result.diagnostics.join(" "),/research stage run is missing/i);
    assert.equal(result.provider,null);
  } finally {f.db.close();}
});

test("research validation adapter persists the canonical report and leaves explicit advancement to the operator",async()=>{
  const db=researchValidationFixture();
  try {
    initializeOperatorExecutionSchema(db);
    const manager=new StageExecutionManager(db);
    const preflight=await manager.preflight("job","research_validation","validation-stage");
    assert.equal(preflight.ready,true);
    const execution=await manager.start("job","research_validation","validation-stage");
    for(let i=0;i<100&&managerRecordStatus(db,execution.id)!=="succeeded";i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(managerRecordStatus(db,execution.id),"succeeded");
    const output=JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id='validation-stage'").get() as any).output_json);
    assert.equal(output.researchStageRunId,"research-stage");
    assert.equal(output.validation.passed,true);
    assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='validation-stage'").get() as any).status,"running");
    assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"research_validation");
    assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id='job'").get() as any).n,2);
  } finally {db.close();}
});

test("script adapter persists a grounded canonical output and does not bypass script approval",async()=>{
  const db=researchValidationFixture();
  try {
    initializeOperatorExecutionSchema(db);
    const validationManager=new StageExecutionManager(db);
    const validation=await validationManager.start("job","research_validation","validation-stage");
    for(let i=0;i<100&&managerRecordStatus(db,validation.id)!=="succeeded";i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(managerRecordStatus(db,validation.id),"succeeded");
    advancePipelineStage(db,"job");
    const active=(db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='script_generation' AND status='running'").get() as {id:string}).id;
    const draft={hook:{id:"hook",text:"Watch this curious detail.",purpose:"hook",supportingClaimIds:[]},body:[{id:"body",text:"QR codes can recover data when part of the code is damaged.",purpose:"explanation",supportingClaimIds:["claim"]},{id:"body2",text:"This capability helps preserve the information.",purpose:"payoff",supportingClaimIds:["claim"]}],closing:{id:"closing",text:"The clever part.",purpose:"closing",supportingClaimIds:[]}};
    const manager=new StageExecutionManager(db,createStageExecutionRegistry({script:{optimize:false,generate:async()=>({provider:"fixture",model:"fixture",generationTokensPerSecond:null,draft}),review:async()=>({classification:"supported",reasoning:"bound evidence supports this wording"})},llmHealth:async()=>({expectedModel:"fixture",expectedModelLoaded:true})}));
    const preflight=await manager.preflight("job","script_generation",active);
    assert.equal(preflight.ready,true);
    const execution=await manager.start("job","script_generation",active);
    for(let i=0;i<200&&managerRecordStatus(db,execution.id)!=="succeeded"&&managerRecordStatus(db,execution.id)!=="failed";i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(managerRecordStatus(db,execution.id),"succeeded");
    const output=assertScriptGenerationOutput(db,"job",(db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(active) as any).output_json,active);
    assert.equal(output.content.fullNarration.length>0,true);
    assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"script_generation");
    assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id='job' AND stage='script_approval'").get() as any).n,0);
  } finally {db.close();}
});

test("script generation and asset planning preflights expose provider outage without changing stage state",async()=>{
  for(const stage of ["script_generation","asset_planning"] as const){
    const f=fixture(stage);
    try {
      const manager=new StageExecutionManager(f.db,createStageExecutionRegistry({llmHealth:async()=>{throw new Error("configured model unavailable");}}));
      const result=await manager.preflight(f.job.id,stage,f.stageRunId);
      assert.equal(result.ready,false);
      assert.equal(result.providerHealthy,false);
      assert.ok(result.diagnostics.length>0);
      assert.equal((f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.stageRunId) as any).output_json,null);
      assert.equal((f.db.prepare("SELECT status FROM jobs WHERE id=?").get(f.job.id) as any).status,"running");
    } finally {f.db.close();}
  }
});

test("voice generation preflight requires exact approved-script lineage and configured Kokoro files",async()=>{
  const f=fixture("voice_generation");
  try {
    const result=await new StageExecutionManager(f.db).preflight(f.job.id,"voice_generation",f.stageRunId);
    assert.equal(result.ready,false);
    assert.match(result.diagnostics.join(" "),/script_approval stage run is missing/i);
    assert.equal(result.provider,"Configured local Kokoro TTS");
  } finally {f.db.close();}
});

test("all newly registered adapters reject a wrong active stage-run binding",async()=>{
  for(const stage of ["topic_evaluation","research","research_validation","script_generation","voice_generation","asset_planning"] as const){
    const f=fixture(stage);
    try { const registry=createStageExecutionRegistry({llmHealth:async()=>({expectedModel:"mock-local-model",expectedModelLoaded:false})}); const result=await new StageExecutionManager(f.db,registry).preflight(f.job.id,stage,"not-the-active-run"); assert.equal(result.ready,false,stage); assert.match(result.diagnostics.join(" "),/exact active run/i,stage); }
    finally {f.db.close();}
  }
});

