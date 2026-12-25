import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {initializeSchema} from "../db/schema.js";
import {composeResearchReworkGroupIds,runResearchStage} from "../core/run-research-stage.js";
import {saveRunningStageOutput} from "../db/stage-output.js";
import {advancePipelineStage} from "../db/stages.js";
import type {VerificationResult} from "../core/research-query-plan.js";
import {initializeOperatorAuthSchema,bootstrapLocalAdministrator} from "../operator/api/auth.js";
import {initializeResearchStageBudgetLedgerSchema} from "../db/research-stage-budget-ledger.js";

function database(){const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);return db;}
async function installBudgetLedger(db:Database.Database){initializeOperatorAuthSchema(db);const admin=await bootstrapLocalAdministrator(db,"research.integration.admin","research-integration-ledger-password");initializeResearchStageBudgetLedgerSchema(db,admin);}
function researchJob(db:Database.Database){
 db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','Why QR codes can still work when part of the code is damaged','running','research')").run();
 db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('stage','job','research','running',1,CURRENT_TIMESTAMP)").run();
}

test("rework manifest carries baseline groups and adds only materially new groups",()=>{
 const baseline=["group-a","group-b","group-c"];
 const result=composeResearchReworkGroupIds(baseline,["A existing fact","B existing fact","QR Code has error correction capability to restore data if the code is dirty or damaged."],[
  {groupId:"current-c-duplicate",claimTexts:["QR Code has error correction capability to restore data if the code is dirty or damaged."]},
  {groupId:"current-d-tradeoff",claimTexts:["Raising this level improves error correction capability but also increases the amount of data QR Code size."]},
 ]);
 assert.deepEqual(result.carriedForwardVerifiedGroupIds,baseline);
 assert.deepEqual(result.newVerifiedGroupIds,["current-d-tradeoff"]);
 assert.deepEqual(result.verifiedGroupIds,["current-d-tradeoff","group-a","group-b","group-c"]);
});

test("rework carry-forward excludes baseline groups that were not accepted",()=>{
 const result=composeResearchReworkGroupIds(["accepted-a","accepted-b","accepted-c"],["A","B","C"],[{groupId:"new-d",claimTexts:["D distinct fact"]}]);
 assert.deepEqual(result.verifiedGroupIds,["accepted-a","accepted-b","accepted-c","new-d"]);
 assert.equal(result.verifiedGroupIds.includes("excluded-x"),false);
});
const passingGate={coreClaimsVerified:true,materialContradictionsUnresolved:false,lowConfidenceCoreClaims:false,freshnessRequirementsSatisfied:true,humanReviewRequired:false,enoughEvidenceForScript:true,coreGroupIds:["core"],nonCoreGroupIds:[],coreGroupReasons:{core:["required"]},gateBlockers:[],removableGroupIds:[],coreClaimCount:1,groupCount:1,scope:"test"};
const passingVerify=async(db:Database.Database):Promise<VerificationResult>=>{
 db.prepare("INSERT OR IGNORE INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,prompt_version,as_of,input_sha256,summary_json,started_at,finished_at) VALUES('00000000-0000-4000-8000-000000000001','job','completed','policy','{}','rules','prompt','2026-09-09T00:00:00Z','hash',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(JSON.stringify(passingGate));
 return {runId:"00000000-0000-4000-8000-000000000001",gate:passingGate as any,groups:[],metrics:{} as any,incomplete:false,sourceClassifications:[]};
};
test("successful autonomous research saves a manifest and advances exactly to research_validation",async()=>{
 const db=database();try{researchJob(db);await installBudgetLedger(db);const result=await runResearchStage(db,"job",{config:{version:"test",max_rounds:1,max_queries_per_round:6,max_sources_per_round:1,max_total_sources:1,max_results_per_query:1,max_llm_calls:1,max_network_requests:1,provider_timeout_ms:1000,max_targeted_extractions:0,max_targeted_chunks:1,provider:{kind:"none"}},verify:passingVerify});
 assert.equal(result.status,"completed");assert.equal(result.job?.current_stage,"research_validation");assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='stage'").get() as {status:string}).status,"completed");assert.equal((db.prepare("SELECT stage,status FROM stage_runs WHERE job_id='job' AND stage='research_validation'").get() as {stage:string;status:string}).status,"running");assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='research'").get() as {n:number}).n,1);assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE id='stage'").get() as {output_json:string}).output_json.includes("verification"),true);
 }finally{db.close();}
});
test("blocked research preserves discovery history and does not create a stage output or next stage",async()=>{
 const db=database();try{researchJob(db);await installBudgetLedger(db);const verify=async():Promise<VerificationResult>=>({runId:"00000000-0000-4000-8000-000000000002",gate:{...passingGate,enoughEvidenceForScript:false,coreClaimsVerified:false,gateBlockers:["core_group_unverified:core"]} as any,groups:[],metrics:{} as any,incomplete:false,sourceClassifications:[]});const result=await runResearchStage(db,"job",{config:{version:"test",max_rounds:1,max_queries_per_round:6,max_sources_per_round:1,max_total_sources:1,max_results_per_query:1,max_llm_calls:1,max_network_requests:1,provider_timeout_ms:1000,max_targeted_extractions:0,max_targeted_chunks:1,provider:{kind:"none"}},verify,provider:{name:"fake",search:async()=>[]}});assert.equal(result.status,"blocked");assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE id='stage'").get() as {output_json:string|null}).output_json,null);assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as {current_stage:string}).current_stage,"research");assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='research_validation'").get() as {n:number}).n,0);assert.equal((db.prepare("SELECT COUNT(*) n FROM research_discovery_runs").get() as {n:number}).n,1);
 }finally{db.close();}
});
test("research transition rejects malformed, failing, unbound and cross-job outputs",()=>{
 const db=database();try{researchJob(db);for(const output of ["{bad",JSON.stringify({version:1,gate:{passed:false,enoughEvidenceForScript:false,blockers:["x"]}}),JSON.stringify({version:1,gate:{passed:true,enoughEvidenceForScript:true,blockers:[]},researchRunId:"missing",verificationRunId:"missing",research:{sourceCount:0,claimCount:0,verifiedGroupIds:[],removableGroupIds:[]},provenance:{policyVersion:null,rulesVersion:null},completedAt:new Date().toISOString()})]){db.prepare("UPDATE stage_runs SET output_json=? WHERE id='stage'").run(output);assert.throws(()=>advancePipelineStage(db,"job"));db.prepare("UPDATE stage_runs SET output_json=NULL WHERE id='stage'").run();} }finally{db.close();}
});
test("valid saved output is restart-safe and does not rerun discovery",async()=>{
 const db=database();try{researchJob(db);await passingVerify(db);db.prepare("INSERT INTO research_discovery_runs(id,job_id,status,config_json,finished_at) VALUES('research','job','completed','{}',CURRENT_TIMESTAMP)").run();const output={version:1,researchRunId:"research",verificationRunId:"00000000-0000-4000-8000-000000000001",gate:{passed:true,enoughEvidenceForScript:true,blockers:[]},research:{sourceCount:1,claimCount:1,verifiedGroupIds:[],removableGroupIds:[]},provenance:{policyVersion:"policy",rulesVersion:"rules"},completedAt:new Date().toISOString()};saveRunningStageOutput(db,"job","research",output);const result=await runResearchStage(db,"job",{verify:async()=>{assert.fail("must reuse saved output");}});assert.equal(result.status,"completed");assert.equal(result.job?.current_stage,"research_validation");assert.throws(()=>saveRunningStageOutput(db,"job","research",output),/already exists|No running stage/);
 }finally{db.close();}
});


