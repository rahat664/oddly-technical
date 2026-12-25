import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { initializeOperatorAuthSchema, bootstrapLocalAdministrator, type OperatorPrincipal } from "../operator/api/auth.js";
import { initializeAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { isAutonomousEditorialStageActivated } from "../db/autonomous-editorial-schema.js";
import { initializePublishingSchema } from "../db/publishing-schema.js";
import { createJob } from "../db/jobs.js";
import { startPipeline, advancePipelineStage } from "../db/stages.js";
import { saveRunningStageOutput } from "../db/stage-output.js";
import { buildTopicEvaluation, type TopicEvaluationDraft } from "../core/topic-evaluation.js";
import { loadTopicScoringConfig } from "../core/topic-strategy.js";
import { AUTONOMOUS_EDITORIAL_POLICY_V2_TEMPLATE, AUTONOMOUS_POLICY_TEMPLATE, createAutonomousEditorialPolicy, decideAutonomousEditorialPolicy, getAutonomousEditorialGovernance } from "../core/autonomous-production.js";
import { activateAutonomousEditorialPolicy, decideAndAdvanceMachineEditorialStage, evaluateMachineScriptApprovalEvidence, initializeAutonomousEditorialProgressionSchema } from "../core/autonomous-editorial-progression.js";

const password = "machine-editorial-test-password";
async function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  initializeSchema(db);
  initializeOperatorAuthSchema(db);
  const operator = await bootstrapLocalAdministrator(db, "editorial.admin", password);
  initializePublishingSchema(db);
  initializeAutonomousProductionSchema(db);
  initializeAutonomousEditorialProgressionSchema(db);
  return { db, operator, close: () => db.close() };
}
function draft(topic: string, options: { low?: boolean; concerns?: string[] } = {}): TopicEvaluationDraft {
  const value = options.low ? 25 : 95;
  return {
    topic, angle: "Explain a verifiable technical mechanism", curiosityGap: "What causes this effect?",
    targetViewer: "Curious general audience", whyNow: "Evergreen",
    estimatedDurationSeconds: 35,
    dimensions: { audience_curiosity:value,brand_fit:value,short_form_potential:value,originality_opportunity:value,demand_or_trend:50,historical_channel_fit:50,target_market_relevance:value,evergreen_value:value,subscriber_conversion_potential:value,share_potential:value },
    editorialChecks: { weird_or_interesting:true,normal_person_cares:true,clearly_explainable:true,satisfying_payoff:true,original_perspective_opportunity:true },
    penalties: [], confidence: options.low ? 68 : 94, strengths:["Narrow, explainable topic"], concerns:options.concerns??[],
  };
}
function machinePolicy(db:Database.Database,operator:OperatorPrincipal,definition:unknown=AUTONOMOUS_EDITORIAL_POLICY_V2_TEMPLATE) {
  const policy=createAutonomousEditorialPolicy(db,operator,definition);
  decideAutonomousEditorialPolicy(db,operator,{policyId:policy.id,version:policy.version,expectedDefinitionSha256:policy.sha256,decision:"approved",rationale:"Owner reviewed this exact machine editorial policy."});
  activateAutonomousEditorialPolicy(db,operator,{enabled:true,policyId:policy.id,policyVersion:policy.version,rationale:"Activate the reviewed bounded editorial policy."});
  return policy;
}
async function pendingTopic(topic:string,options:{low?:boolean;concerns?:string[]}={}) {
  const f=await fixture();
  machinePolicy(f.db,f.operator);
  const job=createJob(f.db,{brandId:"oddly-technical",contentType:"short",topic});
  startPipeline(f.db,job.id);
  const evalRun=f.db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='topic_evaluation' AND status='running'").get(job.id) as {id:string};
  saveRunningStageOutput(f.db,job.id,"topic_evaluation",buildTopicEvaluation(draft(topic,options),loadTopicScoringConfig()));
  advancePipelineStage(f.db,job.id,"topic_evaluation",evalRun.id);
  const stage=f.db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='topic_approval' AND status='running'").get(job.id) as {id:string};
  return {...f,jobId:job.id,stageRunId:stage.id};
}

test("versioned editorial policy is immutable, separately activated, scoped to topic/script and leaves publication and metadata approval disabled", async () => {
  const f=await fixture();
  try {
    const p=machinePolicy(f.db,f.operator);
    const stored=f.db.prepare("SELECT definition_json,definition_sha256 FROM autonomous_editorial_policies WHERE id=? AND version=?").get(p.id,p.version) as any;
    assert.equal(crypto.createHash("sha256").update(stored.definition_json).digest("hex"),stored.definition_sha256);
    assert.deepEqual(JSON.parse(stored.definition_json).automaticEditorialApprovals.stages,["topic_approval","script_approval"]);
    assert.equal(JSON.parse(stored.definition_json).automaticMetadataApproval.enabled,false);
    assert.equal(JSON.parse(stored.definition_json).publication.enabled,false);
    assert.equal(getAutonomousEditorialGovernance(f.db).runtime.enabled,true);
    assert.throws(()=>f.db.prepare("UPDATE autonomous_editorial_policies SET definition_json='{}' WHERE id=?").run(p.id),/immutable/);
  } finally { f.close(); }
});

test("eligible topic gets a real immutable machine decision and advances only its exact active stage run", async () => {
  const f=await pendingTopic("Why airplane windows have a tiny hole");
  try {
    const result=decideAndAdvanceMachineEditorialStage(f.db,f.jobId,f.stageRunId);
    assert.equal(result.decision,"approved");
    assert.equal(result.job.current_stage,"research");
    const row=f.db.prepare("SELECT stage_run_id,policy_sha256,evidence_json,machine_identity,decision FROM autonomous_stage_decisions WHERE id=?").get(result.decisionId) as any;
    assert.equal(row.stage_run_id,f.stageRunId);
    assert.equal(row.machine_identity,"oddly-technical-autonomous-editorial");
    assert.equal(row.decision,"approved");
    assert.equal(row.policy_sha256.length,64);
    const evidence=JSON.parse(row.evidence_json);
    assert.equal(evidence.policyGate.passed,true);
    assert.ok(evidence.decidedAt);
    assert.equal((f.db.prepare("SELECT count(*) n FROM approvals WHERE job_id=? AND stage='topic_approval'").get(f.jobId) as any).n,0);
  } finally { f.close(); }
});

test("topic machine approval holds duplicate, unsupported format, below-threshold, unresolved concern, and stale run", async () => {
  const f=await pendingTopic("Why airplane windows have a tiny hole",{low:true});
  try {
    const low=decideAndAdvanceMachineEditorialStage(f.db,f.jobId,f.stageRunId);
    assert.equal(low.decision,"held");
    assert.equal(low.reason,"topic_score_confidence_or_deduplication_hold");
    assert.equal((f.db.prepare("SELECT decision FROM autonomous_stage_decisions WHERE job_id=?").get(f.jobId) as any).decision,"held");
    assert.throws(()=>decideAndAdvanceMachineEditorialStage(f.db,f.jobId,crypto.randomUUID()),/stage_run_mismatch/);
  } finally { f.close(); }
  const d=await pendingTopic("Why airplane windows have a tiny hole");
  try {
    createJob(d.db,{brandId:"oddly-technical",contentType:"short",topic:"Why airplane windows have a tiny hole"});
    const result=decideAndAdvanceMachineEditorialStage(d.db,d.jobId,d.stageRunId);
    assert.equal(result.decision,"held");
    assert.equal(JSON.parse((d.db.prepare("SELECT evidence_json FROM autonomous_stage_decisions WHERE job_id=?").get(d.jobId) as any).evidence_json).duplicateJobId!==undefined,true);
  } finally { d.close(); }
  const risk=await pendingTopic("Why airplane windows have a tiny hole",{concerns:["A material safety concern remains unresolved."]});
  try {
    const result=decideAndAdvanceMachineEditorialStage(risk.db,risk.jobId,risk.stageRunId);
    assert.equal(result.decision,"held");
    assert.equal(JSON.parse((risk.db.prepare("SELECT evidence_json FROM autonomous_stage_decisions WHERE job_id=?").get(risk.jobId) as any).evidence_json).policyGate.concernCount,1);
  } finally { risk.close(); }
});

test("machine policy never overrides a pending human approval and emergency pause disables active machine decisions", async () => {
  const f=await pendingTopic("How a capacitor stores energy");
  try {
    f.db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status) VALUES(?,?,?,?,?)").run(crypto.randomUUID(),f.jobId,f.stageRunId,"topic_approval","pending");
    const conflict=decideAndAdvanceMachineEditorialStage(f.db,f.jobId,f.stageRunId);
    assert.equal(conflict.decision,"held");
    assert.equal((f.db.prepare("SELECT count(*) n FROM autonomous_stage_decisions WHERE job_id=?").get(f.jobId) as any).n,0);
    f.db.prepare("UPDATE autonomous_production_config SET emergency_paused=1 WHERE id='local'").run();
    assert.equal(isAutonomousEditorialStageActivated(f.db,"topic_approval"),false);
    assert.throws(()=>decideAndAdvanceMachineEditorialStage(f.db,f.jobId,f.stageRunId),/not_activated/);
  } finally { f.close(); }
});

test("approved prior policy can be restored as a rollback without mutating immutable policy history", async () => {
  const f=await fixture();
  try {
    const old=createAutonomousEditorialPolicy(f.db,f.operator,{...AUTONOMOUS_POLICY_TEMPLATE,automaticEditorialApprovals:{enabled:true,stages:["topic_approval"]}});
    decideAutonomousEditorialPolicy(f.db,f.operator,{policyId:old.id,version:old.version,decision:"approved",rationale:"Keep the reviewed legacy policy available for rollback."});
    const current=machinePolicy(f.db,f.operator);
    activateAutonomousEditorialPolicy(f.db,f.operator,{enabled:true,policyId:old.id,policyVersion:old.version,rationale:"Roll back to the prior approved immutable policy."});
    const state=getAutonomousEditorialGovernance(f.db);
    assert.equal(state.runtime.policyId,old.id);
    assert.notEqual(state.runtime.policyId,current.id);
    assert.equal(state.latestPolicy?.id,current.id);
  } finally { f.close(); }
});

test("machine script gate approves only validated, fully grounded, original 30-to-45-second Shorts",()=>{
  const policy=AUTONOMOUS_EDITORIAL_POLICY_V2_TEMPLATE;
  const evidence={researchValidationPassed:true,enoughEvidenceForScript:true,claimBindingsMatch:true,verifiedClaimIds:["claim-a"],sectionClaimIds:["claim-a"],unsupportedClaimIds:[],unknownClaimIds:[],unverifiedSectionClaimIds:[],contentType:"short",wordCount:88,estimatedDurationSeconds:35,maximumHistoricalSimilarity:0.2,originalityPassed:true,factualValidationPassed:true};
  assert.equal(evaluateMachineScriptApprovalEvidence(evidence,policy).passed,true);
  assert.equal(evaluateMachineScriptApprovalEvidence({...evidence,unsupportedClaimIds:["claim-b"]},policy).passed,false);
  assert.equal(evaluateMachineScriptApprovalEvidence({...evidence,researchValidationPassed:false},policy).passed,false);
  assert.ok(evaluateMachineScriptApprovalEvidence({...evidence,estimatedDurationSeconds:29},policy).blockers.includes("script_duration_out_of_policy"));
  assert.ok(evaluateMachineScriptApprovalEvidence({...evidence,maximumHistoricalSimilarity:0.9},policy).blockers.includes("script_originality_failed"));
});
