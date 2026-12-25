import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { getResearchReworkContext } from "../db/stages.js";
import { normalizeDiscoveryUrl } from "./research-discovery-ranking.js";
import { researchEffectiveUrlPermission } from "./research-effective-permission.js";

export type ReviewedSourceSeed = {
    id:string; jobId:string; researchStageRunId:string; url:string; normalizedUrl:string;
    reason:string; provenance:"reviewed_operator_canonical_source"; permissionStatus:"allowed";
    permissionReason:string; reworkContextJson:string|null; createdAt:string;
};

/** Register a reviewed URL for the active research run without fetching it. */
export function seedReviewedCanonicalSource(db:Database.Database, jobId:string, url:string, reason:string):ReviewedSourceSeed {
    const job=getJobById(db,jobId);
    if(!job || job.status!=="running" || job.current_stage!=="research") throw new Error("Reviewed source seeding requires a running job at research");
    const stages=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string}[];
    if(stages.length!==1) throw new Error(stages.length ? "Multiple active research stage runs" : "No active research stage run");
    const normalizedUrl=normalizeDiscoveryUrl(url);
    if(!normalizedUrl) throw new Error("Reviewed source URL must be a canonical HTTPS URL without credentials");
    const stageRunId=stages[0]!.id;
    const permission=researchEffectiveUrlPermission(db,jobId,stageRunId,url);
    if(permission.status!=="allowed") throw new Error(`Reviewed source URL is not allowed: ${permission.status} (${permission.reason})`);
    const reworkContext=getResearchReworkContext(db,jobId,stageRunId);
    const existing=db.prepare("SELECT id,url,normalized_url,reason,provenance,permission_status,permission_reason,rework_context_json,created_at FROM research_reviewed_source_seeds WHERE job_id=? AND research_stage_run_id=? AND normalized_url=?").get(jobId,stageRunId,normalizedUrl) as any;
    if(existing) return {id:existing.id,jobId,researchStageRunId:stageRunId,url:existing.url,normalizedUrl:existing.normalized_url,reason:existing.reason,provenance:existing.provenance,permissionStatus:existing.permission_status,permissionReason:existing.permission_reason,reworkContextJson:existing.rework_context_json,createdAt:existing.created_at};
    const id=randomUUID();
    const reworkContextJson=reworkContext ? JSON.stringify({reason:reworkContext.reason,sourceScriptGenerationStageRunId:reworkContext.sourceScriptGenerationStageRunId,sourceResearchValidationStageRunId:reworkContext.sourceResearchValidationStageRunId}) : null;
    db.prepare(`INSERT INTO research_reviewed_source_seeds
        (id,job_id,research_stage_run_id,url,normalized_url,reason,provenance,permission_status,permission_reason,rework_context_json)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id,jobId,stageRunId,url,normalizedUrl,reason,"reviewed_operator_canonical_source",permission.status,permission.reason,reworkContextJson);
    appendResearchEvent(db,jobId,"research_reviewed_source_seeded",{seedId:id,researchStageRunId:stageRunId,url:normalizedUrl,reason,provenance:"reviewed_operator_canonical_source",permissionStatus:permission.status,sourceResearchValidationStageRunId:reworkContext?.sourceResearchValidationStageRunId ?? null});
    const row=db.prepare("SELECT created_at FROM research_reviewed_source_seeds WHERE id=?").get(id) as {created_at:string};
    return {id,jobId,researchStageRunId:stageRunId,url,normalizedUrl,reason,provenance:"reviewed_operator_canonical_source",permissionStatus:"allowed",permissionReason:permission.reason,reworkContextJson,createdAt:row.created_at};
}
