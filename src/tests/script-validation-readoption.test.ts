import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { failCurrentStage, recoverFailedOptionalResearchToScript, retryCurrentStage } from "../db/stages.js";
import { assertScriptCheckpoint, PHASE_SCRIPT_IDENTITY } from "../core/phase-4c4h-script-runner.js";

const JOB="2f41f11c-bb62-479e-8d82-6f587ce18c94";
const RESEARCH="656c26e1-f0ac-4627-aaa2-4f1da929bfd4";
const VALIDATION="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5";
const FAILED_RESEARCH="daf02043-ed7f-4025-83f5-6d34550f0552";
const VERIFICATION="da35318a-224b-4a22-bfba-4b9120625c46";
const SOURCE="422a2a0b-5167-4217-9d4a-acb157c7d204";
const CLAIM_1="68fec69a-c1cb-4e42-b62b-82eee35461c7";
const CLAIM_2="1d4b2f90-b1b8-4c75-87fb-c91e6657a417";
const GROUP_1="claim-group:da63f5ab495903b1f4f0ce18578c6623cfa59a0a813188418e63250dfff469c8";
const GROUP_2="claim-group:fbb72bf35afa82daf7690e9307b569704bfbe1cb5d282cc5c09eb9bee6db789f";
const CLAIM_TEXT_1="QR Code has error correction capability to restore data if the code is dirty or damaged.";
const CLAIM_TEXT_2="The error correction capability depends on the amount of data to be corrected.";

function fixture(laterClaim2Status:"verified"|"disputed"="verified"){
    const db=researchValidationFixture(new Database(":memory:"),JOB,true,`${CLAIM_TEXT_1} ${CLAIM_TEXT_2}`,CLAIM_TEXT_1,"https://www.qrcode.com/en/about/error_correction.html",[
        {id:CLAIM_2,groupId:GROUP_2,text:CLAIM_TEXT_2,importance:3},
    ],{researchStageRunId:RESEARCH,validationStageRunId:VALIDATION,discoveryRunId:"4f7fdd20-1968-4ce4-84c0-e5702d0bf928",verificationRunId:VERIFICATION,sourceId:SOURCE,extractionId:"c77631da-9a8d-4208-bddd-8d1df6e2fadc",claimId:CLAIM_1,groupId:GROUP_1});
    db.prepare("UPDATE jobs SET status='failed',current_stage='research' WHERE id=?").run(JOB);
    db.prepare("UPDATE stage_runs SET status='completed',attempt=2,input_json=? WHERE id=?").run(JSON.stringify({parentResearchStageRunId:RESEARCH}),VALIDATION);
    const validationOutput={version:1,researchStageRunId:RESEARCH,researchRunId:"4f7fdd20-1968-4ce4-84c0-e5702d0bf928",verificationRunId:VERIFICATION,
        validation:{passed:true,enoughEvidenceForScript:true,blockers:[]},scriptEvidence:{verifiedGroupIds:[GROUP_1,GROUP_2],excludedGroupIds:[],claims:[
            {claimId:CLAIM_1,groupId:GROUP_1,sourceId:SOURCE,claimType:"factual",importance:4,verificationStatus:"verified",evidence:{text:CLAIM_TEXT_1,start:null,end:null}},
            {claimId:CLAIM_2,groupId:GROUP_2,sourceId:SOURCE,claimType:"factual",importance:3,verificationStatus:"verified",evidence:{text:CLAIM_TEXT_2,start:null,end:null}},
        ]},provenance:{researchPolicyVersion:"policy",verificationRulesVersion:"rules"},validatedAt:new Date().toISOString()};
    db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(validationOutput),VALIDATION);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at,output_json) VALUES('e047d8cb-2164-4462-848e-c43106c30f33',?,'topic_approval','completed',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'{}')").run(JOB);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at,output_json) VALUES('fbbc286f-05d6-494d-ac5a-5667613dacfa',?,'research','completed',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'{}')").run(JOB);
    const seed=db.prepare("INSERT INTO research_reviewed_source_seeds(id,job_id,research_stage_run_id,url,normalized_url,reason,provenance,permission_status,permission_reason) VALUES(?,?,?, ?,?,'reviewed canonical source','reviewed_operator_canonical_source','allowed','fixture')");
    seed.run("6ce732a7-44d2-410e-81eb-5d0da8e3adda",JOB,"fbbc286f-05d6-494d-ac5a-5667613dacfa","https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp","https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp");
    seed.run("d97369ed-1f69-4d75-a4d7-a921151b5681",JOB,"fbbc286f-05d6-494d-ac5a-5667613dacfa","https://www.qrcode.com/en/about/error_correction.html","https://www.qrcode.com/en/about/error_correction.html");
    db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status,note) VALUES('c5d36018-06f5-43a3-87d1-528b464af9d4',?,'e047d8cb-2164-4462-848e-c43106c30f33','topic_approval','approved','reviewed')").run(JOB);
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,'research_claim_group_human_adjudicated',?)").run(JOB,JSON.stringify({reviewId:"e041e29a-52ed-4b27-bbe4-6e45b4e75d02",groupId:"claim-group:80f5cdffb439b3be0aa7d1e1e4a6a704d9fe56d983150f0707477ef599070163",decision:"reject_ambiguous"}));
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,error,started_at,finished_at) VALUES(? ,?,'research','failed',4,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(FAILED_RESEARCH,JOB,"Targeted evidence recovery stopped after the per-operation request cap was exceeded");
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at,finished_at) VALUES('7fb54fdf-38ae-4ff9-8719-46a48ff69879',?,'script_generation','blocked',1,'{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(JOB);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,input_json,started_at,finished_at,error) VALUES('d737da6e-3775-4944-8a77-b518f61f379a',?,'script_generation','failed',2,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'failed')").run(JOB,JSON.stringify({parentResearchValidationStageRunId:VALIDATION}));
    db.prepare(`INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,prompt_version,as_of,input_sha256,started_at)
        VALUES('optional-failed-verification',?,'running','policy','{}','rules','prompt','2026-10-22T23:00:00Z','later-hash','2026-10-22T23:00:00Z')`).run(JOB);
    db.prepare("INSERT INTO research_claim_group_verifications(run_id,group_id,job_id,verification_status,confidence,reasoning,factors_json) VALUES('optional-failed-verification',?,?,'verified',95,'prior validated claim remains verified','{}')").run(GROUP_1,JOB);
    db.prepare("INSERT INTO research_claim_group_verifications(run_id,group_id,job_id,verification_status,confidence,reasoning,factors_json) VALUES('optional-failed-verification',?,?,?,95,'later snapshot','{}')").run(GROUP_2,JOB,laterClaim2Status);
    db.prepare("UPDATE research_verification_runs SET status='completed',summary_json=?,finished_at='2026-10-22T23:01:00Z' WHERE id='optional-failed-verification'").run(JSON.stringify({enoughEvidenceForScript:false,gateBlockers:["new_optional_candidate_unverified"]}));
    db.prepare(`INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,prompt_version,as_of,input_sha256,summary_json,started_at)
        VALUES('508c08c3-b7ac-4111-a186-e0af5394d620',?,'running','policy','{}','rules','prompt','2026-10-22T00:00:00Z','hash',NULL,'2026-10-22T00:00:00Z')`).run(JOB);
    return db;
}

test("guarded validation re-adoption atomically preserves failed attempts and abandons only stale interrupted verification",()=>{
    const db=fixture();
    try{
        const before=db.prepare("SELECT id,status,error,output_json FROM stage_runs WHERE id IN ('7fb54fdf-38ae-4ff9-8719-46a48ff69879','d737da6e-3775-4944-8a77-b518f61f379a',?) ORDER BY id").all(FAILED_RESEARCH);
        const result=recoverFailedOptionalResearchToScript(db,JOB,FAILED_RESEARCH,VALIDATION,new Date("2026-10-24T12:00:00Z"));
        assert.equal(result.job.status,"running");assert.equal(result.job.current_stage,"script_generation");assert.equal(result.verificationAbandoned,true);
        const newRun=db.prepare("SELECT attempt,status,input_json,output_json FROM stage_runs WHERE id=?").get(result.scriptStageRunId) as any;
        assert.equal(newRun.attempt,3);assert.equal(newRun.status,"running");assert.equal(newRun.output_json,null);
        assert.equal(JSON.parse(newRun.input_json).parentResearchValidationStageRunId,VALIDATION);
        assert.deepEqual(db.prepare("SELECT id,status,error,output_json FROM stage_runs WHERE id IN ('7fb54fdf-38ae-4ff9-8719-46a48ff69879','d737da6e-3775-4944-8a77-b518f61f379a',?) ORDER BY id").all(FAILED_RESEARCH),before);
        assert.equal((db.prepare("SELECT status,error FROM research_verification_runs WHERE id='508c08c3-b7ac-4111-a186-e0af5394d620'").get() as any).error,"verification_abandoned");
        const retry=recoverFailedOptionalResearchToScript(db,JOB,FAILED_RESEARCH,VALIDATION,new Date("2026-10-24T12:01:00Z"));
        assert.equal(retry.scriptStageRunId,result.scriptStageRunId,"idempotent retry returns the same authorized active stage");
        assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(JOB) as any).n,3);
        assert.equal((db.prepare("SELECT COUNT(*) n FROM approvals WHERE job_id=? AND stage='script_approval'").get(JOB) as any).n,0);
        assertScriptCheckpoint(db,{...PHASE_SCRIPT_IDENTITY,stageRunId:result.scriptStageRunId,databasePath:"/disposable/harness.sqlite",artifactRoot:"/disposable/artifacts",ledgerPath:"/disposable/ledger.sqlite"});
    }finally{db.close();}
});

test("validation re-adoption rejects wrong lineage without partial state changes",()=>{
    const db=fixture();
    try{
        assert.throws(()=>recoverFailedOptionalResearchToScript(db,JOB,FAILED_RESEARCH,"wrong-validation",new Date("2026-10-24T12:00:00Z")),/identity_mismatch/);
        assert.deepEqual(db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(JOB),{status:"failed",current_stage:"research"});
        assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(JOB) as any).n,2);
        assert.equal((db.prepare("SELECT status FROM research_verification_runs WHERE id='508c08c3-b7ac-4111-a186-e0af5394d620'").get() as any).status,"running");
    }finally{db.close();}
});

test("later verification blocks re-adoption only when it contradicts an exact validated claim group",()=>{
    const db=fixture("disputed");
    try{
        assert.throws(()=>recoverFailedOptionalResearchToScript(db,JOB,FAILED_RESEARCH,VALIDATION,new Date("2026-10-24T12:00:00Z")),/evidence_contradicted/);
        assert.deepEqual(db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(JOB),{status:"failed",current_stage:"research"});
        assert.equal((db.prepare("SELECT status FROM research_verification_runs WHERE id='508c08c3-b7ac-4111-a186-e0af5394d620'").get() as any).status,"running");
    }finally{db.close();}
});

test("phase runner authorizes genuine fourth and fifth attempts from persisted retry lineage",()=>{
    const db=fixture();
    try{
        const recovered=recoverFailedOptionalResearchToScript(db,JOB,FAILED_RESEARCH,VALIDATION,new Date("2026-10-24T12:00:00Z"));
        const attempt3={...PHASE_SCRIPT_IDENTITY,stageRunId:recovered.scriptStageRunId,databasePath:"/disposable/harness.sqlite",artifactRoot:"/disposable/artifacts",ledgerPath:"/disposable/ledger3.sqlite"};
        assertScriptCheckpoint(db,attempt3);

        failCurrentStage(db,JOB,"offline simulated attempt-3 terminal failure");
        const retried=retryCurrentStage(db,JOB,"script_generation",recovered.scriptStageRunId);
        const attempt4Id=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt=4").get(JOB) as {id:string};
        assert.equal(attempt4Id.id!==recovered.scriptStageRunId,true);
        const attempt4={...attempt3,stageRunId:attempt4Id.id,ledgerPath:`/disposable/ledger-${attempt4Id.id}.sqlite`};
        assert.equal(retried.status,"running");
        assertScriptCheckpoint(db,attempt4);
        assert.equal((db.prepare("SELECT attempt,status,output_json FROM stage_runs WHERE id=?").get(attempt4Id.id) as any).attempt,4);

        for(const staleId of ["7fb54fdf-38ae-4ff9-8719-46a48ff69879","d737da6e-3775-4944-8a77-b518f61f379a",recovered.scriptStageRunId]){
            assert.throws(()=>assertScriptCheckpoint(db,{...attempt4,stageRunId:staleId}),/stage_run_checkpoint|historical_stage_lineage|attempt3_identity/);
        }
        const wrongParent=db.prepare("SELECT input_json FROM stage_runs WHERE id=?").get(attempt4Id.id) as {input_json:string};
        db.prepare("UPDATE stage_runs SET input_json=? WHERE id=?").run(JSON.stringify({...JSON.parse(wrongParent.input_json),parentResearchValidationStageRunId:"wrong-validation"}),attempt4Id.id);
        assert.throws(()=>assertScriptCheckpoint(db,attempt4),/validation_parent_mismatch/);
        db.prepare("UPDATE stage_runs SET input_json=? WHERE id=?").run(JSON.stringify(JSON.parse(wrongParent.input_json)),attempt4Id.id);
        failCurrentStage(db,JOB,"offline simulated attempt-4 terminal failure");
        const retriedAttempt5=retryCurrentStage(db,JOB,"script_generation",attempt4Id.id);
        const attempt5Id=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt=5").get(JOB) as {id:string};
        const attempt5={...attempt4,stageRunId:attempt5Id.id,ledgerPath:`/disposable/ledger-${attempt5Id.id}.sqlite`};
        assert.equal(retriedAttempt5.status,"running");
        assert.notEqual(attempt5Id.id,attempt4Id.id);
        assertScriptCheckpoint(db,attempt5);
        assert.equal((db.prepare("SELECT attempt,status,output_json FROM stage_runs WHERE id=?").get(attempt5Id.id) as any).attempt,5);
        const retryEvent=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='pipeline_stage_retried' ORDER BY rowid DESC LIMIT 1").get(JOB) as {payload_json:string};
        assert.deepEqual(JSON.parse(retryEvent.payload_json),{stage:"script_generation",previousStageRunId:attempt4Id.id,previousAttempt:4,newStageRunId:attempt5Id.id,newAttempt:5});
        assert.throws(()=>assertScriptCheckpoint(db,attempt4),/stage_run_checkpoint|historical_stage_lineage/);
    }finally{db.close();}
});
