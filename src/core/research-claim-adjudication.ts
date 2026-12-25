import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { appendResearchEvent } from "../db/research-audit.js";
import { getFetchedResearchSource, saveResearchClaims, startResearchClaimExtraction } from "../db/research-claims.js";

export const CLAIM_ADJUDICATION_JOB_ID="2f41f11c-bb62-479e-8d82-6f587ce18c94";
export const DISPUTED_CLAIM_GROUP_ID="claim-group:80f5cdffb439b3be0aa7d1e1e4a6a704d9fe56d983150f0707477ef599070163";
export const DISPUTED_EXTRACTION_ID="c77631da-9a8d-4208-bddd-8d1df6e2fadc";
export const CLAIM_ADJUDICATION_DECISIONS=["reject_ambiguous","require_clarification","submit_corrected_candidate"] as const;
export type ClaimAdjudicationDecision=typeof CLAIM_ADJUDICATION_DECISIONS[number];

type GroupRow={id:string;canonical_claim_text:string;verification_status:string;confidence:number;reasoning:string;factors_json:string;summary_json:string;rules_version:string};

/** Read-only evidence package; it never changes the verification or gate state. */
export function getClaimAdjudicationPackage(db:Database.Database,jobId:string,groupId:string,verificationRunId:string){
    if(jobId!==CLAIM_ADJUDICATION_JOB_ID||groupId!==DISPUTED_CLAIM_GROUP_ID)throw new Error("claim_review_binding_mismatch");
    const group=db.prepare(`SELECT g.id,g.canonical_claim_text,v.verification_status,v.confidence,v.reasoning,v.factors_json,r.summary_json,r.rules_version
        FROM research_claim_groups g JOIN research_claim_group_verifications v ON v.group_id=g.id AND v.job_id=g.job_id
        JOIN research_verification_runs r ON r.id=v.run_id AND r.job_id=g.job_id
        WHERE g.job_id=? AND g.id=? AND v.run_id=?`).get(jobId,groupId,verificationRunId) as GroupRow|undefined;
    if(!group)throw new Error("claim_review_verification_binding_missing");
    const latest=db.prepare("SELECT id FROM research_verification_runs WHERE job_id=? AND status='completed' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string}|undefined;
    if(latest?.id!==verificationRunId)throw new Error("claim_review_verification_not_latest");
    const members=db.prepare(`SELECT c.id claimId,c.extraction_id extractionId,c.claim_text claimText,c.evidence_text evidenceText,c.importance,c.confidence extractionConfidence,
        c.source_id sourceId,s.title sourceTitle,s.canonical_url canonicalUrl,s.url,s.content_sha256 sourceHash,s.content_text
        FROM research_claim_group_members m JOIN research_claims c ON c.id=m.claim_id AND c.job_id=?
        JOIN research_sources s ON s.id=c.source_id AND s.job_id=c.job_id
        WHERE m.run_id=? AND m.group_id=? ORDER BY c.id`).all(jobId,verificationRunId,groupId) as Array<any>;
    const gate=JSON.parse(group.summary_json) as {gateBlockers?:string[];coreGroupReasons?:Record<string,string[]>};
    const factors=JSON.parse(group.factors_json) as Record<string,unknown>;
    return {jobId,groupId,verificationRunId,rulesVersion:group.rules_version,canonicalClaim:group.canonical_claim_text,
        verification:{status:group.verification_status,confidence:group.confidence,reasoning:group.reasoning,
            humanReviewRequired:factors.humanReviewRequired===true,coreReasons:factors.coreReasons??factors.originalCoreReasons??[],
            blockers:(gate.gateBlockers??[]).filter(item=>item.includes(groupId))},
        recommendation:"Reject this sentence as usable technical evidence unless an independently supported, unambiguous interpretation is established.",
        decisions:CLAIM_ADJUDICATION_DECISIONS,
        members:members.map(m=>({claimId:m.claimId,extractionId:m.extractionId,claimText:m.claimText,evidenceText:m.evidenceText,
            importance:m.importance,extractionConfidence:m.extractionConfidence,source:{id:m.sourceId,title:m.sourceTitle,
                canonicalUrl:m.canonicalUrl??m.url,contentHash:m.sourceHash,
                evidenceOffset:m.content_text.indexOf(m.evidenceText)}}))};
}

export interface ClaimAdjudicationInput {jobId:string;groupId:string;verificationRunId:string;reviewerId:string;decision:ClaimAdjudicationDecision;
    rationale:string;corrected?:{sourceId:string;claimText:string;evidenceText:string};}

/** Records an explicit human action as an append-only audit event. No decision is inferred or applied automatically. */
export function recordClaimAdjudication(db:Database.Database,input:ClaimAdjudicationInput){
    const reviewerId=input.reviewerId.trim(),rationale=input.rationale.trim();
    if(reviewerId.length<2||reviewerId.length>120)throw new Error("claim_review_reviewer_required");
    if(rationale.length<12||rationale.length>4000)throw new Error("claim_review_rationale_required");
    const pkg=getClaimAdjudicationPackage(db,input.jobId,input.groupId,input.verificationRunId);
    if(!pkg.verification.humanReviewRequired||pkg.verification.status==="verified")throw new Error("claim_review_not_required");
    const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(input.jobId) as {status:string;current_stage:string|null}|undefined;
    if(job?.status!=="running"||job.current_stage!=="research")throw new Error("claim_review_job_not_at_research");
    if(input.decision==="submit_corrected_candidate"&&!input.corrected)throw new Error("claim_review_corrected_candidate_required");
    if(input.decision!=="submit_corrected_candidate"&&input.corrected)throw new Error("claim_review_unexpected_corrected_candidate");
    const reviewId=randomUUID();
    const candidate=db.transaction(()=>{
        let created:{extractionId:string;claimId:string;sourceId:string}|undefined;
        if(input.decision==="submit_corrected_candidate"){
            const c=input.corrected!;
            if(!c.claimText.trim()||c.claimText.length>500||!c.evidenceText.trim()||c.evidenceText.length>700)throw new Error("claim_review_candidate_invalid");
            const source=getFetchedResearchSource(db,input.jobId,c.sourceId);
            if(!source||pkg.members.some(m=>m.source.id===c.sourceId))throw new Error("claim_review_candidate_must_use_distinct_fetched_source");
            if(!source.content_text.includes(c.evidenceText))throw new Error("claim_review_candidate_evidence_not_anchored");
            if(db.prepare("SELECT 1 FROM research_claims WHERE job_id=? AND source_id=? AND lower(trim(claim_text))=lower(trim(?))").get(input.jobId,c.sourceId,c.claimText))
                throw new Error("claim_review_duplicate_candidate");
            const extractionId=startResearchClaimExtraction(db,source,"human-review-candidate-v1");
            saveResearchClaims(db,input.jobId,c.sourceId,extractionId,[{claim:c.claimText.trim(),evidence:c.evidenceText.trim(),importance:4,confidence:0}]);
            const row=db.prepare("SELECT id FROM research_claims WHERE extraction_id=?").get(extractionId) as {id:string};
            created={extractionId,claimId:row.id,sourceId:c.sourceId};
        }
        appendResearchEvent(db,input.jobId,"research_claim_group_human_adjudicated",{
            reviewId,reviewerId,groupId:input.groupId,verificationRunId:input.verificationRunId,decision:input.decision,rationale,
            originalClaimIds:pkg.members.map(m=>m.claimId),candidate:created??null,
            effect:"audit_only_requires_new_evidence_version_and_normal_verification",
        });
        return created;
    })();
    return {reviewId,decision:input.decision,candidate:candidate??null,effect:"No existing verification or validation record was changed; a new normal verification is still required."};
}
