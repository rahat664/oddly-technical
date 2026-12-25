import type Database from "better-sqlite3";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { saveRunningStageOutput } from "../db/stage-output.js";
import { advancePipelineStage, assertResearchStageOutput, assertResearchValidationOutput, parseStageParentBinding } from "../db/stages.js";
import { ResearchStageOutputSchema } from "./research-stage-output.js";
import { ResearchValidationOutputSchema, type ResearchValidationOutput } from "./research-validation-output.js";

type Job = ReturnType<typeof getJobById>;
export type ResearchValidationStageResult =
    | { status: "completed"; stageRunId: string; output: ResearchValidationOutput; job: Job }
    | { status: "failed"; error: string; job: Job };

type StageRow = { id: string; output_json: string | null; input_json?: string | null };
type ClaimRow = { id: string; group_id: string; source_id: string; claim_text: string; evidence_text: string; importance: number; claim_type: string | null; evidence_verified: number; verification_status: string; };
type SourceRow = { id: string; job_id: string; url: string; canonical_url: string | null; source_tier: string | null; };

function latestCompletedResearch(db: Database.Database, jobId: string, beforeRowid?: number, parentResearchStageRunId?: string) {
    const row = parentResearchStageRunId
        ? db.prepare("SELECT id,output_json,input_json,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='research' AND status='completed'").get(parentResearchStageRunId,jobId) as (StageRow & {rowid:number})|undefined
        : beforeRowid
            ? db.prepare("SELECT id,output_json,input_json,rowid FROM stage_runs WHERE job_id=? AND stage='research' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId,beforeRowid) as (StageRow & {rowid:number})|undefined
            : db.prepare("SELECT id,output_json,input_json,rowid FROM stage_runs WHERE job_id=? AND stage='research' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(jobId) as (StageRow & {rowid:number}) | undefined;
    if (parentResearchStageRunId && beforeRowid && row && row.rowid >= beforeRowid) throw new Error("Bound research parent must precede validation stage");
    if (!row) throw new Error("Completed research stage run is missing");
    const output = assertResearchStageOutput(db, jobId, row.output_json);
    return { row, output };
}

function buildOutput(db: Database.Database, jobId: string, stageRunId: string): ResearchValidationOutput {
    const active = db.prepare("SELECT id,rowid,input_json FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='running'").get(jobId) as {id:string;rowid:number;input_json:string|null}|undefined;
    if (!active || active.id !== stageRunId) throw new Error("Research validation stage state changed");
    const parent = parseStageParentBinding(active.input_json)?.parentResearchStageRunId;
    const research = latestCompletedResearch(db, jobId, active.rowid, parent);
    const verification = db.prepare("SELECT id,job_id,status,policy_version,rules_version FROM research_verification_runs WHERE id=?").get(research.output.verificationRunId) as {id:string;job_id:string;status:string;policy_version:string|null;rules_version:string|null}|undefined;
    if (!verification || verification.job_id!==jobId || verification.status!=="completed") throw new Error("Bound verification history is invalid");
    const excluded = new Set(research.output.research.removableGroupIds);
    const carried = new Set(research.output.research.carriedForwardVerifiedGroupIds ?? []);
    let carriedOutput: ResearchValidationOutput | undefined;
    if (carried.size) {
        let input: any; try { input=JSON.parse(research.row.input_json ?? "{}"); } catch { throw new Error("Rework research input is not valid JSON"); }
        const sourceValidationId=input.reworkContext?.sourceResearchValidationStageRunId;
        if(sourceValidationId!==research.output.research.carriedForwardFromResearchValidationStageRunId) throw new Error("Rework manifest source validation binding is invalid");
        const source=db.prepare("SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(sourceValidationId,jobId) as {id:string;output_json:string|null}|undefined;
        if(!source) throw new Error("Carried-forward research validation is missing");
        carriedOutput=assertResearchValidationOutput(db,jobId,source.output_json,source.id);
    }
    const groupIds = [...research.output.research.verifiedGroupIds].sort();
    if (groupIds.some(id=>excluded.has(id))) throw new Error("Research manifest overlaps verified and removable groups");
    const claims: Array<ResearchValidationOutput["scriptEvidence"]["claims"][number]> = [];
    for (const groupId of groupIds) {
        const carriedClaim=carriedOutput?.scriptEvidence.claims.find(claim=>claim.groupId===groupId);
        if(carriedClaim){ claims.push(carriedClaim); continue; }
        if (!db.prepare("SELECT 1 FROM research_claim_group_verifications WHERE run_id=? AND group_id=? AND job_id=? AND verification_status='verified'").get(research.output.verificationRunId,groupId,jobId)) throw new Error(`Verified group is not present in bound verification: ${groupId}`);
        const rows = db.prepare(`SELECT c.id,m.group_id,c.source_id,c.claim_text,c.evidence_text,c.importance,c.claim_type,c.evidence_verified,c.verification_status
            FROM research_claim_group_members m JOIN research_claims c ON c.id=m.claim_id AND c.job_id=?
            LEFT JOIN research_source_classifications sc ON sc.run_id=m.run_id AND sc.source_id=c.source_id
            WHERE m.run_id=? AND m.group_id=? AND c.evidence_verified=1
            ORDER BY CASE WHEN c.verification_status='verified' THEN 0 ELSE 1 END,
                CASE sc.source_tier WHEN 'A' THEN 0 WHEN 'B' THEN 1 WHEN 'C' THEN 2 WHEN 'D' THEN 3 WHEN 'E' THEN 4 ELSE 5 END,
                c.importance DESC, c.source_id, c.id`).all(jobId,research.output.verificationRunId,groupId) as ClaimRow[];
        const eligible = rows.filter(row=>row.verification_status!=="rejected" && row.verification_status!=="disputed" && row.evidence_text.trim().length>0);
        if (!eligible.length) throw new Error(`Verified group has no script-eligible evidence: ${groupId}`);
        const chosen=eligible[0]!;
        const source=db.prepare("SELECT id,job_id,url,canonical_url,source_tier FROM research_sources WHERE id=? AND job_id=?").get(chosen.source_id,jobId) as SourceRow|undefined;
        if (!source) throw new Error(`Script evidence source is invalid: ${chosen.source_id}`);
        const classification=db.prepare("SELECT source_tier FROM research_source_classifications WHERE run_id=? AND source_id=?").get(research.output.verificationRunId,chosen.source_id) as {source_tier:string|null}|undefined;
        if (!classification || !["A","B"].includes(classification.source_tier ?? "")) throw new Error(`Script evidence source is not authoritative: ${chosen.source_id}`);
        claims.push({claimId:chosen.id,groupId,sourceId:chosen.source_id,claimType:chosen.claim_type ?? "factual",importance:chosen.importance,verificationStatus:"verified",evidence:{text:chosen.evidence_text,start:null,end:null}});
    }
    return ResearchValidationOutputSchema.parse({version:1,researchStageRunId:research.row.id,researchRunId:research.output.researchRunId,verificationRunId:research.output.verificationRunId,
        validation:{passed:true,enoughEvidenceForScript:true,blockers:[]},scriptEvidence:{verifiedGroupIds:groupIds,excludedGroupIds:[...excluded].sort(),claims},
        provenance:{researchPolicyVersion:verification.policy_version,verificationRulesVersion:verification.rules_version},validatedAt:new Date().toISOString()});
}

export async function runResearchValidationStage(db: Database.Database, jobId: string): Promise<ResearchValidationStageResult> {
    const job=getJobById(db,jobId);
    if(!job || job.status!=="running" || job.current_stage!=="research_validation") throw new Error("Job must be running at research_validation");
    const runs=db.prepare("SELECT id,output_json FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='running' ORDER BY rowid DESC").all(jobId) as StageRow[];
    if(runs.length!==1) throw new Error(runs.length ? "Multiple active research_validation stage runs" : "No active research_validation stage run");
    const stageRun=runs[0]!;
    try {
        const output=stageRun.output_json ? assertResearchValidationOutput(db,jobId,stageRun.output_json,stageRun.id) : buildOutput(db,jobId,stageRun.id);
        if(!stageRun.output_json){saveRunningStageOutput(db,jobId,"research_validation",output);appendResearchEvent(db,jobId,"research_validation_completed",{researchStageRunId:output.researchStageRunId,researchRunId:output.researchRunId,verificationRunId:output.verificationRunId,verifiedGroupCount:output.scriptEvidence.verifiedGroupIds.length,excludedGroupCount:output.scriptEvidence.excludedGroupIds.length,scriptClaimCount:output.scriptEvidence.claims.length,passed:true});}
        const advanced=advancePipelineStage(db,jobId);
        return {status:"completed",stageRunId:stageRun.id,output,job:advanced};
    } catch(error){ const message=error instanceof Error?error.message:"Research validation failed"; return {status:"failed",error:message,job:getJobById(db,jobId)}; }
}
