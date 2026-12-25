import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { getResearchReworkContext, reworkScriptGenerationToResearch, reworkUnexecutedResearchValidationToResearch, reworkCompletedResearchValidationToResearch, isNoCoverageResearchRework } from "../db/stages.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";

function fixture() {
  const db = new Database(":memory:"); db.pragma("foreign_keys=ON"); initializeSchema(db);
  db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','QR damage','running','script_generation')").run();
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('research','job','research','completed',1,CURRENT_TIMESTAMP)").run();
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('validation','job','research_validation','completed',1,CURRENT_TIMESTAMP)").run();
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('script','job','script_generation','running',7,CURRENT_TIMESTAMP)").run();
  db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES('job','script_generation_rework_eligible',?)").run(JSON.stringify({scriptGenerationStageRunId:'script',researchValidationStageRunId:'validation',failureClass:'insufficient_script_evidence_for_duration',requiredDurationMinimum:25,effectiveFactualClaimCount:1,repairExhausted:true,eligibilityContractVersion:2,executionId:'execution-1',factualReserveExhausted:true,availableValidatedClaimCount:1,attemptedDistinctFactualClaimCount:1,unattemptedDistinctFactualClaimCount:0,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,reserveExhaustion:{factualReserveExhausted:true,unattemptedDistinctFactualClaimCount:0}}));
  return db;
}

function noCoverageRecoveryFixture(noCoverage=true, approvalOnly=false) {
  const db=new Database(":memory:"); db.pragma("foreign_keys=ON"); initializeSchema(db);
  db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','QR damage','running','research_validation')").run();
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,error,started_at,finished_at) VALUES('source-script','job','script_generation','blocked',7,'insufficient_script_evidence_for_duration',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run();
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,output_json,finished_at) VALUES('source-validation','job','research_validation','completed',1,CURRENT_TIMESTAMP,'{}',CURRENT_TIMESTAMP)").run();
  db.prepare("INSERT INTO research_discovery_runs(id,job_id,status,config_json,result_json,finished_at) VALUES('discovery-2','job','completed','{}',?,CURRENT_TIMESTAMP)").run(JSON.stringify({runId:'discovery-2',stopReason:approvalOnly?'approval_required':undefined,rounds:noCoverage?[]:[{queries:approvalOnly?3:1,fetched:0,claims:0,approvalRequired:approvalOnly?2:0}],usage:{network:noCoverage?0:1}}));
  const researchOutput={version:1,researchRunId:'discovery-2',verificationRunId:'verification-2',gate:{passed:true,enoughEvidenceForScript:true,blockers:[]},research:{sourceCount:99,claimCount:999,verifiedGroupIds:[],removableGroupIds:[]},provenance:{policyVersion:'policy',rulesVersion:'rules'},completedAt:new Date().toISOString()};
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,output_json,started_at,finished_at) VALUES('research-2','job','research','completed',2,NULL,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(JSON.stringify(researchOutput));
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at) VALUES('validation-2','job','research_validation','running',2,?,CURRENT_TIMESTAMP)").run(JSON.stringify({parentResearchStageRunId:'research-2'}));
  db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES('job','script_generation_rework_started',?)").run(JSON.stringify({newResearchStageRunId:'research-2',sourceScriptGenerationStageRunId:'source-script',sourceResearchValidationStageRunId:'source-validation',reworkReason:'insufficient_script_evidence_for_duration',researchObjective:'Find additional QR evidence.'}));
  return db;
}


test("research rework context resolves the exact active research run and prior validation evidence",async()=>{
  const db=researchValidationFixture(); try {
    await runResearchValidationStage(db,"job");
    db.prepare("UPDATE jobs SET current_stage='research' WHERE id='job'").run();
    const activeScript=(db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='script_generation' AND status='running'").get() as any).id;
    db.prepare("UPDATE stage_runs SET status='blocked',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(activeScript);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,input_json) VALUES('research-2','job','research','running',2,CURRENT_TIMESTAMP,?)").run(JSON.stringify({reworkContext:{reason:"insufficient_script_evidence_for_duration",objective:"Find more QR evidence",sourceScriptGenerationStageRunId:activeScript,sourceResearchValidationStageRunId:"validation-stage"}}));
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES('job','script_generation_rework_started',?)").run(JSON.stringify({newResearchStageRunId:"research-1",sourceScriptGenerationStageRunId:activeScript,sourceResearchValidationStageRunId:"validation-stage",reworkReason:"insufficient_script_evidence_for_duration",researchObjective:"wrong"}));
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES('job','script_generation_rework_started',?)").run(JSON.stringify({newResearchStageRunId:"research-2",sourceScriptGenerationStageRunId:activeScript,sourceResearchValidationStageRunId:"validation-stage",reworkReason:"insufficient_script_evidence_for_duration",researchObjective:"Find more QR evidence"}));
    const context=getResearchReworkContext(db,"job","research-2");
    assert.equal(context?.objective,"Find more QR evidence");
    assert.equal(context?.sourceResearchValidationStageRunId,"validation-stage");
    assert.equal(context?.priorValidatedEvidence[0]?.claimId,"claim");
  } finally { db.close(); }
});

test("script evidence rework closes the current attempt and creates append-only research",()=>{
  const db=fixture(); try {
    const job=reworkScriptGenerationToResearch(db,"job","insufficient_script_evidence_for_duration");
    assert.equal(job.current_stage,"research"); assert.equal(job.status,"running");
    const old=db.prepare("SELECT status,output_json,error FROM stage_runs WHERE id='script'").get() as any;
    assert.equal(old.status,"blocked"); assert.equal(old.output_json,null); assert.equal(old.error,"insufficient_script_evidence_for_duration");
    const next=db.prepare("SELECT id,attempt,status,output_json FROM stage_runs WHERE job_id='job' AND stage='research' AND status='running'").get() as any;
    assert.equal(next.attempt,2); assert.equal(next.output_json,null);
    const nextInput=JSON.parse((db.prepare("SELECT input_json FROM stage_runs WHERE id=?").get(next.id) as any).input_json);
    assert.equal(nextInput.reworkContext.sourceScriptGenerationStageRunId,"script");
    assert.equal(nextInput.reworkContext.sourceResearchValidationStageRunId,"validation");
    assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='validation'").get() as any).status,"completed");
    const marker=db.prepare("SELECT id,payload_json FROM events WHERE type='script_generation_rework_eligible'").get() as any;
    assert.ok(marker);
    assert.equal(JSON.parse(marker.payload_json).scriptGenerationStageRunId,"script");
    assert.equal(JSON.parse(marker.payload_json).researchValidationStageRunId,"validation");
    assert.equal(JSON.parse(marker.payload_json).failureClass,"insufficient_script_evidence_for_duration");
    const started=db.prepare("SELECT payload_json FROM events WHERE type='script_generation_rework_started'").get() as any;
    assert.equal(JSON.parse(started.payload_json).sourceEligibilityEventId,marker.id);
    assert.throws(()=>reworkScriptGenerationToResearch(db,"job","insufficient_script_evidence_for_duration"),/script_generation/);
  } finally { db.close(); }
});

test("legacy duration eligibility cannot authorize research rework",()=>{
  const db=fixture(); try {
    db.prepare("UPDATE events SET payload_json=? WHERE type='script_generation_rework_eligible'").run(JSON.stringify({scriptGenerationStageRunId:'script',researchValidationStageRunId:'validation',failureClass:'insufficient_script_evidence_for_duration'}));
    assert.throws(()=>reworkScriptGenerationToResearch(db,"job","insufficient_script_evidence_for_duration"),/factual-reserve exhaustion contract/);
    assert.equal((db.prepare("SELECT status,current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"script_generation");
  } finally { db.close(); }
});

test("script rework requires an exact, unconsumed eligibility marker",()=>{
  const db=fixture(); try {
    db.prepare("DELETE FROM events WHERE type='script_generation_rework_eligible'").run();
    assert.throws(()=>reworkScriptGenerationToResearch(db,"job","insufficient_script_evidence_for_duration"),/eligibility event/);
    const state=db.prepare("SELECT status,current_stage FROM jobs WHERE id='job'").get() as any;
    assert.equal(state.current_stage,"script_generation");
    assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='script'").get() as any).status,"running");
  } finally { db.close(); }
});

test("cross-attempt and lineage-mismatched eligibility markers cannot authorize rework",()=>{
  const db=fixture(); try {
    db.prepare("UPDATE events SET payload_json=? WHERE type='script_generation_rework_eligible'").run(JSON.stringify({scriptGenerationStageRunId:"old-script",researchValidationStageRunId:"validation",failureClass:"insufficient_script_evidence_for_duration"}));
    assert.throws(()=>reworkScriptGenerationToResearch(db,"job","insufficient_script_evidence_for_duration"),/eligibility event/);
    db.prepare("UPDATE events SET payload_json=? WHERE type='script_generation_rework_eligible'").run(JSON.stringify({scriptGenerationStageRunId:"script",researchValidationStageRunId:"old-validation",failureClass:"insufficient_script_evidence_for_duration"}));
    assert.throws(()=>reworkScriptGenerationToResearch(db,"job","insufficient_script_evidence_for_duration"),/different research_validation/);
  } finally { db.close(); }
});

test("script evidence rework rejects unsafe states and rolls back",()=>{
  const db=fixture(); try {
    assert.throws(()=>reworkScriptGenerationToResearch(db,"job","other" as any),/Unsupported/);
    db.prepare("UPDATE stage_runs SET output_json='{}' WHERE id='script'").run();
    assert.throws(()=>reworkScriptGenerationToResearch(db,"job","insufficient_script_evidence_for_duration"),/persisted output/);
    const row=db.prepare("SELECT status,current_stage FROM jobs WHERE id='job'").get() as any;
    assert.equal(row.status,"running"); assert.equal(row.current_stage,"script_generation");
    assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='research' AND status='running'").get() as any).n,0);
  } finally { db.close(); }
});

test("no-coverage research rework blocks validation and creates append-only research attempt",()=>{
  const db=noCoverageRecoveryFixture(); try {
    assert.deepEqual(isNoCoverageResearchRework(db,"job","research-2"),{discoveryRounds:0,queriesGenerated:0,networkRequests:0,newSources:0,newFindings:0});
    const job=reworkUnexecutedResearchValidationToResearch(db,"job");
    assert.equal(job.current_stage,"research");
    assert.equal((db.prepare("SELECT status,error FROM stage_runs WHERE id='validation-2'").get() as any).status,"blocked");
    const next=db.prepare("SELECT id,attempt,status,input_json FROM stage_runs WHERE job_id='job' AND stage='research' AND status='running'").get() as any;
    assert.equal(next.attempt,3);assert.equal(next.status,"running");
    const input=JSON.parse(next.input_json);assert.equal(input.reworkContext.objective,"Find additional QR evidence.");assert.equal(input.sourceNoCoverageResearchStageRunId,"research-2");
    const event=db.prepare("SELECT payload_json FROM events WHERE type='research_rework_no_effective_discovery_recovered'").get() as any;assert.ok(event);
    const rebound=db.prepare("SELECT payload_json FROM events WHERE type='script_generation_rework_started' ORDER BY id DESC LIMIT 1").get() as any;assert.equal(JSON.parse(rebound.payload_json).newResearchStageRunId,next.id);
    assert.throws(()=>reworkUnexecutedResearchValidationToResearch(db,"job"),/research_validation/);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='research' AND status='running'").get() as any).n,1);
  } finally { db.close(); }
});

test("no-coverage recovery rejects normal research and effective discovery, and rolls back",()=>{
  const db=noCoverageRecoveryFixture(false); try {
    db.prepare("DELETE FROM events WHERE type='script_generation_rework_started'").run();
    assert.throws(()=>reworkUnexecutedResearchValidationToResearch(db,"job"),/not a script rework/);
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES('job','script_generation_rework_started',?)").run(JSON.stringify({newResearchStageRunId:'research-2',sourceScriptGenerationStageRunId:'source-script',sourceResearchValidationStageRunId:'source-validation',reworkReason:'insufficient_script_evidence_for_duration',researchObjective:'Find more'}));
    assert.throws(()=>reworkUnexecutedResearchValidationToResearch(db,"job"),/effective discovery/);
    assert.equal((db.prepare("SELECT status,current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"research_validation");assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='validation-2'").get() as any).status,"running");
  } finally { db.close(); }
});

test("no-coverage recovery rolls back blocking and stage creation atomically",()=>{
  const db=noCoverageRecoveryFixture(); try {
    db.exec("CREATE TRIGGER reject_recovery_event BEFORE INSERT ON events WHEN NEW.type='research_rework_no_effective_discovery_recovered' BEGIN SELECT RAISE(ABORT,'test rollback'); END");
    assert.throws(()=>reworkUnexecutedResearchValidationToResearch(db,"job"),/test rollback/);
    assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='validation-2'").get() as any).status,"running");
    assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"research_validation");
    assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id='job' AND stage='research' AND status='running'").get() as any).n,0);
  } finally { db.close(); }
});

test("executed rework with approval-only completion is recovered append-only",()=>{
  const db=noCoverageRecoveryFixture(false,true); try {
    const job=reworkCompletedResearchValidationToResearch(db,"job");
    assert.equal(job.current_stage,"research");
    assert.equal((db.prepare("SELECT status,error FROM stage_runs WHERE id='validation-2'").get() as any).status,"blocked");
    assert.match((db.prepare("SELECT error FROM stage_runs WHERE id='validation-2'").get() as any).error,/no_meaningful_coverage/);
    const next=db.prepare("SELECT id,attempt,status,input_json FROM stage_runs WHERE stage='research' AND status='running'").get() as any;
    assert.equal(next.attempt,3);assert.equal(JSON.parse(next.input_json).recoveryReason,"research_rework_no_meaningful_coverage");
    assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='research-2'").get() as any).status,"completed");
    assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_rework_no_meaningful_coverage_recovered'").get() as any).n,1);
    assert.throws(()=>reworkCompletedResearchValidationToResearch(db,"job"),/research_validation/);
  } finally {db.close();}
});
