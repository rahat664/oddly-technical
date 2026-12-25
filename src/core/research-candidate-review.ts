import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { normalizeDiscoveryUrl } from "./research-discovery-ranking.js";
import { seedReviewedCanonicalSource, type ReviewedSourceSeed } from "./research-source-seed.js";

export type CandidateReviewDecision = "approved" | "rejected";
export type CandidateReviewResult = { reviewId:string; candidateId:string; decision:CandidateReviewDecision; url:string; normalizedUrl:string; researchStageRunId:string; researchRunId:string; seed?:ReviewedSourceSeed };

export function decideResearchCandidate(db: Database.Database, candidateId: string, decision: CandidateReviewDecision, note?: string): CandidateReviewResult {
    if (decision !== "approved" && decision !== "rejected") throw new Error("Candidate decision must be approved or rejected");
    const candidate = db.prepare(`SELECT c.id,c.research_run_id,c.url,c.normalized_url,c.discovery_status,r.job_id,r.research_stage_run_id
        FROM research_discovery_candidates c JOIN research_discovery_runs r ON r.id=c.research_run_id WHERE c.id=?`).get(candidateId) as {
        id:string;research_run_id:string;url:string;normalized_url:string|null;discovery_status:string;job_id:string;research_stage_run_id:string|null
    }|undefined;
    if (!candidate) throw new Error("Research candidate does not exist");
    if (candidate.discovery_status !== "approval_required") throw new Error("Research candidate is not approval_required");
    if (!candidate.normalized_url) throw new Error("Research candidate has no normalized URL");
    if (!candidate.research_stage_run_id) throw new Error("Research candidate is not bound to a research stage run");
    const job=getJobById(db,candidate.job_id);
    if (!job || job.status !== "running" || job.current_stage !== "research") throw new Error("Candidate review requires a running job at research");
    const active=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC").all(candidate.job_id) as {id:string}[];
    if (active.length !== 1 || active[0]!.id !== candidate.research_stage_run_id) throw new Error("Candidate does not belong to the active research attempt");
    const normalized=normalizeDiscoveryUrl(candidate.normalized_url);
    if (!normalized || normalized !== candidate.normalized_url) throw new Error("Candidate normalized URL is invalid");
    const reviewId=randomUUID();
    const transaction=db.transaction(() => {
        db.prepare(`INSERT INTO research_candidate_reviews
            (id,job_id,research_stage_run_id,research_run_id,candidate_id,normalized_url,decision,note)
            VALUES(?,?,?,?,?,?,?,?)`).run(reviewId,candidate.job_id,candidate.research_stage_run_id,candidate.research_run_id,candidate.id,normalized,decision,note ?? null);
        let seed:ReviewedSourceSeed|undefined;
        if (decision === "approved") seed=seedReviewedCanonicalSource(db,candidate.job_id,normalized,"operator_approved_research_candidate");
        appendResearchEvent(db,candidate.job_id,"research_candidate_reviewed",{reviewId,candidateId:candidate.id,researchRunId:candidate.research_run_id,researchStageRunId:candidate.research_stage_run_id,normalizedUrl:normalized,decision,note:note ?? null,seedId:seed?.id ?? null});
        return seed;
    });
    const seed=transaction();
    return {reviewId,candidateId:candidate.id,decision,url:candidate.url,normalizedUrl:normalized,researchStageRunId:candidate.research_stage_run_id,researchRunId:candidate.research_run_id,...(seed ? {seed} : {})};
}
