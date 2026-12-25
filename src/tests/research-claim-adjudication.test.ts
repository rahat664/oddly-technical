import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import crypto from "node:crypto";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { CLAIM_ADJUDICATION_JOB_ID, DISPUTED_CLAIM_GROUP_ID, getClaimAdjudicationPackage, recordClaimAdjudication } from "../core/research-claim-adjudication.js";
import { humanRejectedClaimIds } from "../core/verify-research.js";

const excerpt="However, it is not always the case that codewords of not Reed-Solomon Code but only QR Code are susceptible to dirt and damage.";
function fixture(){
    const db=researchValidationFixture(new Database(":memory:"),CLAIM_ADJUDICATION_JOB_ID,true,excerpt,excerpt,"https://www.qrcode.com/en/about/error_correction.html");
    db.prepare("UPDATE jobs SET current_stage='research' WHERE id=?").run(CLAIM_ADJUDICATION_JOB_ID);
    const hash=crypto.createHash("sha256").update(excerpt).digest("hex");
    db.prepare("INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,prompt_version,as_of,input_sha256,summary_json,started_at) VALUES('review-verification',?,'running','policy','{}','rules','prompt','2026-09-09T00:00:00Z','hash','{}',CURRENT_TIMESTAMP)").run(CLAIM_ADJUDICATION_JOB_ID);
    db.prepare("INSERT INTO research_source_classifications(id,run_id,job_id,source_id,source_sha256,publisher,source_tier,freshness_class,confidence,reasoning,factors_json) VALUES('review-classification','review-verification',?,'source',?,'DENSO WAVE','A','evergreen',95,'fixture','{}')").run(CLAIM_ADJUDICATION_JOB_ID,hash);
    db.prepare("INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,prompt_version,started_at) VALUES('review-extraction',?,'source',?,'running','fixture',CURRENT_TIMESTAMP)").run(CLAIM_ADJUDICATION_JOB_ID,hash);
    db.prepare("INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified,claim_type) VALUES('disputed-claim',?,'source','review-extraction',?,?,4,85,1,'factual')").run(CLAIM_ADJUDICATION_JOB_ID,excerpt,excerpt);
    db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id='review-extraction'").run();
    db.prepare("INSERT INTO research_claim_classifications(run_id,claim_id,source_classification_id,claim_type,importance,independent_required,freshness_matters,numerical_required,factors_json) VALUES('review-verification','disputed-claim','review-classification','factual',4,0,0,0,'{}')").run();
    db.prepare("INSERT INTO research_claim_groups(id,job_id,canonical_claim_text) VALUES(?,?,?)").run(DISPUTED_CLAIM_GROUP_ID,CLAIM_ADJUDICATION_JOB_ID,excerpt);
    db.prepare("INSERT INTO research_claim_group_verifications(run_id,group_id,job_id,verification_status,confidence,reasoning,factors_json) VALUES('review-verification',?,?,'unverified',30,'ambiguous source wording',?)")
        .run(DISPUTED_CLAIM_GROUP_ID,CLAIM_ADJUDICATION_JOB_ID,JSON.stringify({humanReviewRequired:true,coreReasons:["high_importance_topic_relevant"]}));
    db.prepare("INSERT INTO research_claim_group_members(run_id,group_id,claim_id) VALUES('review-verification',?,'disputed-claim')").run(DISPUTED_CLAIM_GROUP_ID);
    db.prepare("UPDATE research_verification_runs SET status='completed',summary_json=?,finished_at=CURRENT_TIMESTAMP WHERE id='review-verification'").run(JSON.stringify({gateBlockers:["core_group_unverified:"+DISPUTED_CLAIM_GROUP_ID,"core_group_review_required:"+DISPUTED_CLAIM_GROUP_ID]}));
    return db;
}
test("claim review package is bound, inspectable, and does not decide automatically",()=>{
    const db=fixture();try{
        const pkg=getClaimAdjudicationPackage(db,CLAIM_ADJUDICATION_JOB_ID,DISPUTED_CLAIM_GROUP_ID,"review-verification");
        assert.equal(pkg.members[0]!.claimText,excerpt);assert.equal(pkg.members[0]!.evidenceText,excerpt);
        assert.equal(pkg.members[0]!.source.contentHash,crypto.createHash("sha256").update(excerpt).digest("hex"));
        assert.equal(pkg.verification.humanReviewRequired,true);assert.equal(pkg.verification.confidence,30);
        assert.throws(()=>getClaimAdjudicationPackage(db,"other",DISPUTED_CLAIM_GROUP_ID,"review-verification"),/binding_mismatch/);
        assert.equal((db.prepare("select count(*) n from events where type='research_claim_group_human_adjudicated'").get() as any).n,0);
        assert.deepEqual(humanRejectedClaimIds(db,CLAIM_ADJUDICATION_JOB_ID),[]);
    }finally{db.close();}
});
test("explicit reject decision is attributable and append-only; it does not verify or advance",()=>{
    const db=fixture();try{
        const result=recordClaimAdjudication(db,{jobId:CLAIM_ADJUDICATION_JOB_ID,groupId:DISPUTED_CLAIM_GROUP_ID,verificationRunId:"review-verification",
            reviewerId:"reviewer-01",decision:"reject_ambiguous",rationale:"The source wording is ambiguous and not suitable as a factual claim."});
        assert.equal(result.decision,"reject_ambiguous");
        const event=db.prepare("select payload_json from events where type='research_claim_group_human_adjudicated'").get() as {payload_json:string};
        const payload=JSON.parse(event.payload_json);assert.equal(payload.reviewerId,"reviewer-01");assert.equal(payload.groupId,DISPUTED_CLAIM_GROUP_ID);
        assert.equal((db.prepare("select verification_status from research_claim_group_verifications where run_id='review-verification' and group_id=?").get(DISPUTED_CLAIM_GROUP_ID) as any).verification_status,"unverified");
        assert.equal((db.prepare("select current_stage from jobs where id=?").get(CLAIM_ADJUDICATION_JOB_ID) as any).current_stage,"research");
        assert.deepEqual(humanRejectedClaimIds(db,CLAIM_ADJUDICATION_JOB_ID).sort(),["claim","disputed-claim"]);
    }finally{db.close();}
});
test("exactly repeated rejected source wording stays excluded in later extraction IDs",()=>{
    const db=fixture();try{
        recordClaimAdjudication(db,{jobId:CLAIM_ADJUDICATION_JOB_ID,groupId:DISPUTED_CLAIM_GROUP_ID,verificationRunId:"review-verification",
            reviewerId:"reviewer-01",decision:"reject_ambiguous",rationale:"The source wording is ambiguous and not suitable as a factual claim."});
        db.prepare("INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,prompt_version,started_at) VALUES('later-extraction',?,'source',?,'running','fixture',CURRENT_TIMESTAMP)")
            .run(CLAIM_ADJUDICATION_JOB_ID,crypto.createHash("sha256").update(excerpt).digest("hex"));
        db.prepare("INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified,claim_type) VALUES('repeated-claim',?,'source','later-extraction',?,?,4,85,1,'factual')")
            .run(CLAIM_ADJUDICATION_JOB_ID,excerpt,excerpt);
        db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id='later-extraction'").run();
        assert.deepEqual(humanRejectedClaimIds(db,CLAIM_ADJUDICATION_JOB_ID).sort(),["claim","disputed-claim","repeated-claim"]);
    }finally{db.close();}
});
