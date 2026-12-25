import Database from "better-sqlite3";
import crypto from "node:crypto";
import { initializeSchema } from "../../db/schema.js";

export interface ResearchValidationFixtureIds {researchStageRunId?:string;validationStageRunId?:string;discoveryRunId?:string;verificationRunId?:string;sourceId?:string;extractionId?:string;claimId?:string;groupId?:string}
export function researchValidationFixture(db:Database.Database=new Database(":memory:"),jobId="job",createJobRecord=true,evidenceText="QR evidence",claimText="QR recovery works",sourceUrl="https://www.qrcode.com/x",additionalClaims:Array<{id:string;groupId:string;text:string;importance?:number}>=[],ids:ResearchValidationFixtureIds={}):Database.Database{
    const researchId=ids.researchStageRunId??"research-stage",validationId=ids.validationStageRunId??"validation-stage",discoveryId=ids.discoveryRunId??"discovery",verificationId=ids.verificationRunId??"verification",sourceId=ids.sourceId??"source",extractionId=ids.extractionId??"extraction",claimId=ids.claimId??"claim",groupId=ids.groupId??"group";
    db.pragma("foreign_keys=ON"); initializeSchema(db);
    const evidenceSha=crypto.createHash("sha256").update(evidenceText).digest("hex");
    if(createJobRecord)db.prepare("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES(?,'short','Why QR codes can still work when part of the code is damaged','running','research_validation')").run(jobId);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(? ,?,'research','completed',1,CURRENT_TIMESTAMP)").run(researchId,jobId);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES(? ,?,'research_validation','running',1,CURRENT_TIMESTAMP)").run(validationId,jobId);
    db.prepare("INSERT INTO research_discovery_runs(id,job_id,status,config_json,finished_at) VALUES(?,?,'completed','{}',CURRENT_TIMESTAMP)").run(discoveryId,jobId);
    db.prepare("INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,prompt_version,as_of,input_sha256,summary_json,started_at,finished_at) VALUES(?,?,'running','policy','{}','rules','prompt','2026-09-09T00:00:00Z','hash',?,CURRENT_TIMESTAMP,NULL)").run(verificationId,jobId,JSON.stringify({enoughEvidenceForScript:true,gateBlockers:[],humanReviewRequired:false}));
    db.prepare("INSERT INTO research_sources(id,job_id,url,canonical_url,title,content_text,content_sha256,status,source_tier) VALUES(?,?,?,?,'DENSO',?,?,'fetched','A')").run(sourceId,jobId,sourceUrl,sourceUrl,evidenceText,evidenceSha);
    db.prepare("INSERT INTO research_source_classifications(id,run_id,job_id,source_id,source_sha256,publisher,source_tier,freshness_class,confidence,reasoning,factors_json) VALUES(?,?,?,?,?,'DENSO WAVE','A','evergreen',95,'ok','{}')").run("classification",verificationId,jobId,sourceId,evidenceSha);
    db.prepare("INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,prompt_version,started_at) VALUES(?,?,?,?,'running','p',CURRENT_TIMESTAMP)").run(extractionId,jobId,sourceId,evidenceSha);
    db.prepare("INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified,claim_type) VALUES(?,?,?,?,?,?,4,95,1,'factual')").run(claimId,jobId,sourceId,extractionId,claimText,claimText);
    for(const claim of additionalClaims)db.prepare("INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified,claim_type) VALUES(?,?,?,?,?,?,?,95,1,'factual')").run(claim.id,jobId,sourceId,extractionId,claim.text,claim.text,claim.importance??3);
    db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(extractionId);
    db.prepare("INSERT INTO research_claim_classifications(run_id,claim_id,source_classification_id,claim_type,importance,independent_required,freshness_matters,numerical_required,factors_json) VALUES(?,?,?,'factual',4,0,0,0,'{}')").run(verificationId,claimId,"classification");
    db.prepare("INSERT INTO research_claim_groups(id,job_id,canonical_claim_text) VALUES(?,?,?)").run(groupId,jobId,claimText);
    db.prepare("INSERT INTO research_claim_group_verifications(run_id,group_id,job_id,verification_status,confidence,reasoning,factors_json) VALUES(?,?,?,'verified',95,'ok','{}')").run(verificationId,groupId,jobId);
    db.prepare("INSERT INTO research_claim_group_members(run_id,group_id,claim_id) VALUES(?,?,?)").run(verificationId,groupId,claimId);
    for(const claim of additionalClaims){
        db.prepare("INSERT INTO research_claim_classifications(run_id,claim_id,source_classification_id,claim_type,importance,independent_required,freshness_matters,numerical_required,factors_json) VALUES(?,?,?,'factual',?,0,0,0,'{}')").run(verificationId,claim.id,"classification",claim.importance??3);
        db.prepare("INSERT INTO research_claim_groups(id,job_id,canonical_claim_text) VALUES(?,?,?)").run(claim.groupId,jobId,claim.text);
        db.prepare("INSERT INTO research_claim_group_verifications(run_id,group_id,job_id,verification_status,confidence,reasoning,factors_json) VALUES(?,?,?,'verified',95,'ok','{}')").run(verificationId,claim.groupId,jobId);
        db.prepare("INSERT INTO research_claim_group_members(run_id,group_id,claim_id) VALUES(?,?,?)").run(verificationId,claim.groupId,claim.id);
    }
    db.prepare("UPDATE research_verification_runs SET status='completed',summary_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify({enoughEvidenceForScript:true,gateBlockers:[],humanReviewRequired:false}),verificationId);
    const researchOutput={version:1,researchRunId:discoveryId,verificationRunId:verificationId,gate:{passed:true,enoughEvidenceForScript:true,blockers:[]},research:{sourceCount:1,claimCount:1+additionalClaims.length,verifiedGroupIds:[groupId,...additionalClaims.map(claim=>claim.groupId)],removableGroupIds:[]},provenance:{policyVersion:"policy",rulesVersion:"rules"},completedAt:new Date().toISOString()};
    db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(researchOutput),researchId);
    return db;
}

