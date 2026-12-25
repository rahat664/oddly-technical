import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { initializeOperatorAuthSchema,bootstrapLocalAdministrator } from "../operator/api/auth.js";
import { initializeResearchStageBudgetLedgerSchema,ResearchStageRunBudgetLedger,RESEARCH_BUDGET_POLICY_V2_TEMPLATE,createResearchBudgetPolicy,decideResearchBudgetPolicy,activateResearchBudgetPolicy,setResearchBudgetEmergencyPause,hasResearchStageBudgetLedgerSchema } from "../db/research-stage-budget-ledger.js";
import { researchBudget,spendResearchBudget,finishPhaseLlmAttempt,withResearchBudgetOperation,withResearchStageRunBudgetLedger } from "../core/research-budget.js";

const PASSWORD="research-budget-ledger-test-password";
async function fixture(options:{historicalCalls?:number;includeDiscovery?:boolean}={}){
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const admin=await bootstrapLocalAdministrator(db,"budget.admin",PASSWORD);
 db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','Airplane window vent hole','running','research')").run();
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('stage','job','research','running',1,CURRENT_TIMESTAMP)").run();
 if(options.includeDiscovery!==false){db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json,result_json,finished_at) VALUES('discovery','job','stage','completed','{}',?,CURRENT_TIMESTAMP)")
  .run(JSON.stringify({usage:{llm:options.historicalCalls??0,llmAttemptsByOperation:{source_extraction:{attempts:options.historicalCalls??0}}}}));}
 initializeResearchStageBudgetLedgerSchema(db,admin);
 return{db,admin};
}
function bindDiscovery(db:Database.Database,id="live-discovery"){
 db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json) VALUES(?,'job','stage','running','{}')").run(id);
 return id;
}
function activateV2(db:Database.Database,admin:any){
 const draft=createResearchBudgetPolicy(db,admin,RESEARCH_BUDGET_POLICY_V2_TEMPLATE);
 decideResearchBudgetPolicy(db,admin,{policyId:draft.id,version:draft.version,definitionSha256:draft.definitionSha256,decision:"approved",rationale:"Approved v2 test policy after exact definition review."});
 const runtime=db.prepare("SELECT active_policy_id,active_policy_version,active_definition_sha256 FROM research_budget_runtime WHERE id='local'").get() as any;
 activateResearchBudgetPolicy(db,admin,{policyId:draft.id,version:draft.version,definitionSha256:draft.definitionSha256,expectedCurrentPolicyId:runtime.active_policy_id,expectedCurrentVersion:runtime.active_policy_version,expectedCurrentDefinitionSha256:runtime.active_definition_sha256,rationale:"Activate approved v2 policy in isolated test fixture."});
 return draft;
}

test("migration preserves historical stage-run calls and checkpoint snapshots without verifying claims",async()=>{
 const {db,admin}=await fixture({historicalCalls:8});try{
  assert.equal(hasResearchStageBudgetLedgerSchema(db),true);const ledger=new ResearchStageRunBudgetLedger(db);assert.equal(ledger.usage("stage").globalUsed,8);assert.equal(ledger.usage("stage").byOperation.source_extraction,8);
  assert.equal((db.prepare("SELECT count(*) AS n FROM research_stage_budget_call_outcomes WHERE outcome='historical_reconciled'").get() as any).n,8);
  assert.equal((db.prepare("SELECT count(*) AS n FROM research_claim_group_verifications").get() as any).n,0);
  initializeResearchStageBudgetLedgerSchema(db,admin);assert.equal(ledger.usage("stage").globalUsed,8);assert.equal((db.prepare("SELECT count(*) AS n FROM research_stage_budget_calls").get() as any).n,8);
 }finally{db.close()}
});
test("failed provider attempts and crash reservations remain charged after restart",async()=>{
 const {db,admin}=await fixture({historicalCalls:6});try{const discovery=bindDiscovery(db);const ledger=new ResearchStageRunBudgetLedger(db);ledger.bindActiveStageRun("stage","job");
  const failed=ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"});ledger.finish(failed,"failed","http_500");
  const uncertainOnRestart=ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"});
  const restartedLedger=new ResearchStageRunBudgetLedger(db);assert.equal(restartedLedger.usage("stage").globalUsed,8);assert.throws(()=>restartedLedger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"}),/budget_exhausted/);
  assert.equal(restartedLedger.reconcileUnfinishedCall(uncertainOnRestart,admin,"Provider outcome is unknown after process restart; retain full charge." ).charged,true);
  assert.equal(restartedLedger.usage("stage").globalUsed,8);assert.equal((db.prepare("SELECT count(*) AS n FROM research_budget_governance_audit WHERE event_type='call_reconciled'").get() as any).n,1);
 }finally{db.close()}
});
test("v2 adds only the remaining extraction allowance after explicit stage-run reconciliation",async()=>{
 const {db,admin}=await fixture({historicalCalls:8});try{const draft=activateV2(db,admin);const ledger=new ResearchStageRunBudgetLedger(db);ledger.reconcileStageRun("stage",admin,{policyId:draft.id,version:draft.version,definitionSha256:draft.definitionSha256,rationale:"Apply the approved v2 ceiling to this active run while preserving all prior charges."});
  assert.equal(ledger.policy("stage").globalLimit,64);assert.equal(ledger.policy("stage").operationLimits.source_extraction,16);assert.equal(ledger.policy("stage").operationLimits.verification_initial,40);
  const discovery=bindDiscovery(db);for(let i=0;i<8;i++){const call=ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"});ledger.finish(call,"succeeded");}
  assert.equal(ledger.usage("stage").byOperation.source_extraction,16);assert.equal(ledger.usage("stage").globalUsed,16);
  assert.throws(()=>ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"}),/budget_exhausted/);
  const rejected=db.prepare("SELECT rejection_code,global_used,global_limit,operation_used,operation_limit FROM research_stage_budget_admission_rejections").get() as any;
  assert.deepEqual(rejected,{rejection_code:"research_operation_llm_budget_exhausted",global_used:16,global_limit:64,operation_used:16,operation_limit:16});
  assert.equal((db.prepare("SELECT count(*) AS n FROM research_budget_governance_audit WHERE event_type='stage_run_reconciled'").get() as any).n,1);
 }finally{db.close()}
});
test("provider admission hook persists failed requests and survives a fresh ledger instance",async()=>{
 const {db}=await fixture({historicalCalls:0});try{const discovery=bindDiscovery(db),ledger=new ResearchStageRunBudgetLedger(db);ledger.bindActiveStageRun("stage","job");
  const usage={llm:0,network:0,maxLlm:64,maxNetwork:0,maxLlmCallsByOperation:{source_extraction:8},llmAttemptsByOperation:{}};
  await withResearchStageRunBudgetLedger(ledger,"stage",discovery,"job",()=>researchBudget.run(usage,()=>withResearchBudgetOperation("source_extraction",()=>{
   const id=spendResearchBudget("llm",{provider:"llama.cpp",model:"fixture"});finishPhaseLlmAttempt(id,"failed","http_503");
  })));
  assert.equal(new ResearchStageRunBudgetLedger(db).usage("stage").globalUsed,1);assert.equal(new ResearchStageRunBudgetLedger(db).usage("stage").byOperation.source_extraction,1);
  assert.equal((db.prepare("SELECT outcome FROM research_stage_budget_call_outcomes").get() as any).outcome,"failed");
 }finally{db.close()}
});
test("concurrent reservations cannot exceed an operation ceiling",async()=>{
 const {db}=await fixture({historicalCalls:7});try{const discovery=bindDiscovery(db);const ledger=new ResearchStageRunBudgetLedger(db);ledger.bindActiveStageRun("stage","job");
  const results=await Promise.allSettled([Promise.resolve().then(()=>ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"})),Promise.resolve().then(()=>ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"}))]);
  assert.equal(results.filter(result=>result.status==="fulfilled").length,1);assert.equal(results.filter(result=>result.status==="rejected").length,1);assert.equal(ledger.usage("stage").byOperation.source_extraction,8);
  assert.equal((db.prepare("SELECT count(*) AS n FROM research_stage_budget_admission_rejections WHERE rejection_code='research_operation_llm_budget_exhausted'").get() as any).n,1);
 }finally{db.close()}
});
test("stage-run budget identity rejects cross-job and closed stage bindings",async()=>{
 const {db}=await fixture();try{const discovery=bindDiscovery(db);const ledger=new ResearchStageRunBudgetLedger(db);
  assert.throws(()=>ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"other",operation:"source_extraction",provider:"llama.cpp",model:"test"}),/identity_invalid/);
  db.prepare("UPDATE stage_runs SET status='failed',finished_at=CURRENT_TIMESTAMP WHERE id='stage'").run();
  assert.throws(()=>ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"}),/identity_invalid/);
 }finally{db.close()}
});
test("emergency pause blocks new reservations and resume is separately audited",async()=>{
 const {db,admin}=await fixture();try{const discovery=bindDiscovery(db),ledger=new ResearchStageRunBudgetLedger(db);ledger.bindActiveStageRun("stage","job");
  setResearchBudgetEmergencyPause(db,admin,{paused:true,rationale:"Pause new research model requests for operator review."});
  assert.throws(()=>ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"}),/emergency_paused/);
  setResearchBudgetEmergencyPause(db,admin,{paused:false,rationale:"Resume research model requests after operator review."});
  assert.equal(ledger.admit({stageRunId:"stage",discoveryRunId:discovery,jobId:"job",operation:"source_extraction",provider:"llama.cpp",model:"test"}).length>0,true);
  assert.equal((db.prepare("SELECT count(*) AS n FROM research_budget_governance_audit WHERE event_type IN('emergency_paused','emergency_resumed')").get() as any).n,2);
 }finally{db.close()}
});
test("unattributable historical usage blocks additive migration rather than forgiving it",async()=>{
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const admin=await bootstrapLocalAdministrator(db,"budget.admin",PASSWORD);
 db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','Topic','running','research')").run();db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('stage','job','research','running',1,CURRENT_TIMESTAMP)").run();
 db.prepare("INSERT INTO research_discovery_runs(id,job_id,status,config_json,result_json,finished_at) VALUES('orphan','job','completed','{}',?,CURRENT_TIMESTAMP)").run(JSON.stringify({usage:{llm:1,llmAttemptsByOperation:{source_extraction:{attempts:1}}}}));
 try{assert.throws(()=>initializeResearchStageBudgetLedgerSchema(db,admin),/historical_active_usage_unreconciled/);assert.equal(hasResearchStageBudgetLedgerSchema(db),false)}finally{db.close()}
});
test("closed legacy runs without request telemetry are explicitly recorded as unreconciled",async()=>{
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const admin=await bootstrapLocalAdministrator(db,"budget.admin",PASSWORD);
 db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('old-job','short','Old topic','completed',NULL),('active-job','short','Current topic','running','research')").run();
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at) VALUES('old-stage','old-job','research','failed',1,'2026-01-01','2026-01-01')").run();
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('active-stage','active-job','research','running',1,'2026-11-17')").run();
 db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json,result_json,finished_at) VALUES('old-discovery','old-job','old-stage','completed','{}','{\"stopReason\":\"legacy\"}','2026-01-01')").run();
 try{initializeResearchStageBudgetLedgerSchema(db,admin);const row=db.prepare("SELECT stage_run_id,reason,charge_applied FROM research_budget_historical_unreconciled WHERE discovery_run_id='old-discovery'").get() as any;assert.deepEqual(row,{stage_run_id:"old-stage",reason:"closed_stage_usage_snapshot_missing",charge_applied:0});assert.equal((db.prepare("SELECT count(*) AS n FROM research_stage_budget_calls").get() as any).n,0)}finally{db.close()}
});
test("active but exactly identified legacy stage with missing usage is quarantined while independent reconciled stage runs remain usable",async()=>{
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const admin=await bootstrapLocalAdministrator(db,"budget.admin",PASSWORD);
 db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('legacy-job','short','Legacy','running','research'),('current-job','short','Current','running','research')").run();
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('legacy-stage','legacy-job','research','running',1,'2026-09-07'),('current-stage','current-job','research','running',1,'2026-11-16')").run();
 db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json,result_json,finished_at) VALUES('missing-usage','legacy-job','legacy-stage','failed','{}','{\"maintenanceDisposition\":\"interrupted\"}','2026-10-27'),('known-usage','current-job','current-stage','completed','{}',?, '2026-11-16')").run(JSON.stringify({usage:{llm:1,llmAttemptsByOperation:{model_readiness:{attempts:1}}}}));
 try{
  initializeResearchStageBudgetLedgerSchema(db,admin);
  const held=db.prepare("SELECT stage_run_id,reason,charge_applied FROM research_budget_historical_unreconciled WHERE discovery_run_id='missing-usage'").get() as any;
  assert.deepEqual(held,{stage_run_id:"legacy-stage",reason:"active_stage_run_usage_unreconciled",charge_applied:0});
  const ledger=new ResearchStageRunBudgetLedger(db);
  assert.throws(()=>ledger.bindActiveStageRun("legacy-stage","legacy-job"),/stage_run_quarantined_unresolved_historical_usage/);
  assert.equal(ledger.bindActiveStageRun("current-stage","current-job").version,1);
  db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json) VALUES('legacy-live','legacy-job','legacy-stage','running','{}'),('current-live','current-job','current-stage','running','{}')").run();
  assert.throws(()=>ledger.admit({stageRunId:"legacy-stage",discoveryRunId:"legacy-live",jobId:"legacy-job",operation:"source_extraction",provider:"llama.cpp",model:"test"}),/stage_run_quarantined_unresolved_historical_usage/);
  const allowed=ledger.admit({stageRunId:"current-stage",discoveryRunId:"current-live",jobId:"current-job",operation:"source_extraction",provider:"llama.cpp",model:"test"});
  ledger.finish(allowed,"succeeded");assert.equal(ledger.usage("current-stage").globalUsed,2);
  assert.equal((db.prepare("SELECT count(*) AS n FROM research_stage_budget_calls WHERE stage_run_id='legacy-stage'").get() as any).n,0);
 }finally{db.close()}
});
test("live discovery makes migration fail atomically and is retry safe",async()=>{
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const admin=await bootstrapLocalAdministrator(db,"budget.admin",PASSWORD);
 db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','Topic','running','research')").run();db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('stage','job','research','running',1,CURRENT_TIMESTAMP)").run();bindDiscovery(db,"live-discovery");
 try{assert.throws(()=>initializeResearchStageBudgetLedgerSchema(db,admin),/research_budget_live_discovery_present/);assert.equal(hasResearchStageBudgetLedgerSchema(db),false);db.prepare("UPDATE research_discovery_runs SET status='failed',finished_at=CURRENT_TIMESTAMP WHERE id='live-discovery'").run();assert.doesNotThrow(()=>initializeResearchStageBudgetLedgerSchema(db,admin));assert.equal(hasResearchStageBudgetLedgerSchema(db),true)}finally{db.close()}
});
test("policy rollback changes only the active policy pointer and never clears stage-run charges",async()=>{
 const {db,admin}=await fixture({historicalCalls:2});try{const v2=activateV2(db,admin),ledger=new ResearchStageRunBudgetLedger(db);ledger.reconcileStageRun("stage",admin,{policyId:v2.id,version:v2.version,definitionSha256:v2.definitionSha256,rationale:"Apply the approved policy to this active fixture without deleting usage."});
  const v1=db.prepare("SELECT id,version,definition_sha256 AS hash FROM research_budget_policies WHERE version=1").get() as any;
  activateResearchBudgetPolicy(db,admin,{policyId:v1.id,version:v1.version,definitionSha256:v1.hash,expectedCurrentPolicyId:v2.id,expectedCurrentVersion:v2.version,expectedCurrentDefinitionSha256:v2.definitionSha256,rationale:"Rollback the runtime pointer to the prior approved ceiling for this test."});
  assert.equal(new ResearchStageRunBudgetLedger(db).usage("stage").globalUsed,2);assert.equal(new ResearchStageRunBudgetLedger(db).policy("stage").version,2);
  assert.equal((db.prepare("SELECT count(*) AS n FROM research_budget_governance_audit WHERE event_type='policy_rollback'").get() as any).n,1);
 }finally{db.close()}
});
