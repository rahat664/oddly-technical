import test from "node:test";
import assert from "node:assert/strict";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { beginQrEvidenceExpansionFromAttemptSeven } from "../db/stages.js";
import { assertNoConflictingResearchWork, boundedQrEvidenceRecoveryConfig, QR_EVIDENCE_RECOVERY_HTTP_LIMIT } from "../core/phase-4c4h-targeted-research-recovery.js";

const JOB="qr-recovery-test";
const SCRIPT="997192f2-21d1-441f-843d-5648cb7eb056";
const VALIDATION="qr-validation";
const SOURCE="422a2a0b-5167-4217-9d4a-acb157c7d204";
const CLAIM1="68fec69a-c1cb-4e42-b62b-82eee35461c7";
const CLAIM2="1d4b2f90-b1b8-4c75-87fb-c91e6657a417";
const SOURCE_TEXT='Error Correction Feature For advanced users Back to top page"What is a QR Code?" QR Code has error correction capability to restore data if the code is dirty or damaged. Four error correction levels are available for users to choose according to the operating environment. Raising this level improves error correction capability but also increases the amount of data QR Code size. To select error correction level, various factors such as the operating environment and QR Code size need to be considered. Level Q or H may be selected for factory environment where QR Code get dirty, whereas Level L may be selected for clean environment with the large amount of data. Typically, Level M (15%) is most frequently selected. *Data restoration rate for total codewords (codeword is a unit that constructs the data area. One codeword of QR Code is equal to 8 bits.) Error Correction Feature The QR Code error correction feature is implemented by adding a Reed-Solomon Code*to the original data. The error correction capability depends on the amount of data to be corrected. For example, if there are 100 codewords of QR Code to be encoded,50 of which need to be corrected, 100 codewords of Reed-Solomon Code are required, as Reed-Solomon Code requires twice the amount of codewords to be corrected. In this case, the total codewords are 200, 50 of which can be corrected. Thus, the error correction rate for the total codewords is 25%. This corresponds to QR Code error correction Level Q. In the example above, the error correction rate for QR Code codewords can be considered as 50%. However, it is not always the case that codewords of not Reed-Solomon Code but only QR Code are susceptible to dirt and damage.QR Code therefore represents its error correction rate as a ratio of the total codewords. *Reed-Solomon Code is a mathematical error correction method used for music CDs etc. The technology was originally developed as a measure against communication noise for artificial satellites and planetary probes. It is capable of making a correction at the byte level, and is suitable for concentrated burst errors.';

test("research recovery config keeps the durable phase ceiling separate from the 20-request cap and disables networking",()=>{
    const config=boundedQrEvidenceRecoveryConfig(()=>({version:"test",max_rounds:3,max_queries_per_round:6,max_sources_per_round:3,max_total_sources:8,max_results_per_query:5,max_llm_calls:64,max_network_requests:12,provider_timeout_ms:1000,max_targeted_extractions:2,max_targeted_chunks:2,provider:{kind:"searxng",endpoint:"http://127.0.0.1:8888"}} as any));
    assert.equal(QR_EVIDENCE_RECOVERY_HTTP_LIMIT,20); assert.equal(config.max_llm_calls,20); assert.equal(config.max_network_requests,0);
    assert.equal(config.max_rounds,1); assert.deepEqual(config.provider,{kind:"none"});
    assert.throws(()=>boundedQrEvidenceRecoveryConfig(()=>({max_llm_calls:63} as any)),/global_budget_mismatch/u);
});

test("research recovery rejects a stale active discovery or verification before any new stage is created",()=>{
    const db={prepare(sql:string){return {get(){return sql.includes("research_discovery_runs")?{id:"stale-discovery"}:undefined;}};}} as any;
    assert.throws(()=>assertNoConflictingResearchWork(db,JOB),/active_discovery_run/u);
    const verificationDb={prepare(sql:string){return {get(){return sql.includes("research_verification_runs")?{id:"stale-verification"}:undefined;}};}} as any;
    assert.throws(()=>assertNoConflictingResearchWork(verificationDb,JOB),/active_verification_run/u);
    assert.doesNotThrow(()=>assertNoConflictingResearchWork({prepare(){return {get(){return undefined;}};} } as any,JOB));
});

async function fixture() {
    const db=researchValidationFixture(undefined,JOB,true,
        SOURCE_TEXT,
        "QR Code has error correction capability to restore data if the code is dirty or damaged.",
        "https://www.qrcode.com/en/about/error_correction.html",
        [{id:CLAIM2,groupId:"claim-group-2",text:"The error correction capability depends on the amount of data to be corrected."}],
        {validationStageRunId:VALIDATION,sourceId:SOURCE,extractionId:"qr-extraction",claimId:CLAIM1,groupId:"claim-group-1"});
    const validation=await runResearchValidationStage(db,JOB);
    assert.equal(validation.status,"completed");
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at) VALUES('topic-run',?,'topic_approval','completed',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(JOB);
    db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status,decided_at) VALUES('topic-approved',?,'topic-run','topic_approval','approved',CURRENT_TIMESTAMP)").run(JOB);
    db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='script_generation'").run(JOB);
    for(let attempt=1;attempt<=7;attempt++) {
        const id=attempt===7?SCRIPT:`old-script-${attempt}`;
        db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,error,input_json,started_at,finished_at) VALUES(?,?,'script_generation',?,?,?, ?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
            .run(id,JOB,attempt===1?"blocked":"failed",attempt,attempt===7?"Insufficient grounded script candidates after hook eligibility: 1/2":"historical test failure",JSON.stringify(attempt===7?{parentResearchValidationStageRunId:VALIDATION}:{}));
    }
    db.prepare("UPDATE jobs SET status='failed',current_stage='script_generation' WHERE id=?").run(JOB);
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,'research_claim_group_human_adjudicated',?)")
        .run(JOB,JSON.stringify({reviewId:"e041e29a-52ed-4b27-bbe4-6e45b4e75d02",decision:"reject_ambiguous"}));
    db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,'script_generation_failure_diagnostics',?)")
        .run(JOB,JSON.stringify({scriptGenerationStageRunId:SCRIPT,researchValidationStageRunId:VALIDATION,failureClass:"insufficient_grounded_scripts",hookCandidateDiagnostics:[],scriptDecisions:[]}));
    return db;
}

test("Attempt 7 QR evidence recovery atomically preserves history and creates one research lineage",async()=>{
    const db=await fixture();
    try {
        const result=beginQrEvidenceExpansionFromAttemptSeven(db,{jobId:JOB,scriptStageRunId:SCRIPT,validationStageRunId:VALIDATION,densoSourceId:SOURCE,rejectionReviewId:"e041e29a-52ed-4b27-bbe4-6e45b4e75d02"});
        assert.equal(result.job.status,"running"); assert.equal(result.job.current_stage,"research");
        const runs=db.prepare("SELECT attempt,status FROM stage_runs WHERE id=? AND stage='research'").get(result.researchStageRunId) as any;
        assert.deepEqual(runs,{attempt:2,status:"running"});
        assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(JOB) as any).n,7);
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(SCRIPT) as any).status,"failed");
        const payload=JSON.parse((db.prepare("SELECT input_json FROM stage_runs WHERE id=?").get(result.researchStageRunId) as any).input_json);
        assert.equal(payload.reworkContext.sourceScriptGenerationStageRunId,SCRIPT);
        assert.equal(payload.reworkContext.sourceResearchValidationStageRunId,VALIDATION);
        assert.throws(()=>beginQrEvidenceExpansionFromAttemptSeven(db,{jobId:JOB,scriptStageRunId:SCRIPT,validationStageRunId:VALIDATION,densoSourceId:SOURCE,rejectionReviewId:"e041e29a-52ed-4b27-bbe4-6e45b4e75d02"}),/failed script-generation checkpoint/u);
    } finally { db.close(); }
});

test("Attempt 7 QR evidence recovery rolls back on wrong lineage",async()=>{
    const db=await fixture();
    try {
        assert.throws(()=>beginQrEvidenceExpansionFromAttemptSeven(db,{jobId:JOB,scriptStageRunId:SCRIPT,validationStageRunId:"wrong-validation",densoSourceId:SOURCE,rejectionReviewId:"e041e29a-52ed-4b27-bbe4-6e45b4e75d02"}),/Attempt 7 validation lineage mismatch/u);
        assert.deepEqual(db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(JOB),{status:"failed",current_stage:"script_generation"});
        assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").get(JOB) as any).n,0);
    } finally { db.close(); }
});
