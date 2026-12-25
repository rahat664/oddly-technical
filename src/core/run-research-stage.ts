import type Database from "better-sqlite3";
import { z } from "zod";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { saveRunningStageOutput } from "../db/stage-output.js";
import { advancePipelineStage, assertResearchStageOutput, assertResearchValidationOutput, failCurrentStage, getResearchReworkContext } from "../db/stages.js";
import { discoverJobResearch, semanticallyDuplicateResearchClaim, type DiscoveryDependencies } from "./discover-research.js";
import { ResearchStageOutputSchema, type ResearchStageOutput } from "./research-stage-output.js";
import { ResearchStageRunBudgetLedger, hasResearchStageBudgetLedgerSchema } from "../db/research-stage-budget-ledger.js";

const BlockedResultSchema=z.object({status:z.literal("blocked"),stopReason:z.string(),blockers:z.array(z.string()),researchRunId:z.string().nullable(),verificationRunId:z.string().nullable()}).strict();
export type ResearchStageRunResult={status:"completed";output:ResearchStageOutput;job:ReturnType<typeof getJobById>}|z.infer<typeof BlockedResultSchema>|{status:"failed";error:string;job:ReturnType<typeof getJobById>};

function counts(db:Database.Database,jobId:string){
    const sourceCount=(db.prepare("SELECT COUNT(*) n FROM research_sources WHERE job_id=? AND status='fetched'").get(jobId) as {n:number}).n;
    const claimCount=(db.prepare("SELECT COUNT(*) n FROM research_claims WHERE job_id=?").get(jobId) as {n:number}).n;
    return {sourceCount,claimCount};
}

export function composeResearchReworkGroupIds(carriedForwardVerifiedGroupIds:string[], baselineClaims:string[], currentGroups:Array<{groupId:string;claimTexts:string[]}>){
    const newVerifiedGroupIds=currentGroups.filter(group=>group.claimTexts.length>0&&group.claimTexts.some(claim=>!semanticallyDuplicateResearchClaim(claim,baselineClaims))).map(group=>group.groupId).sort();
    return {carriedForwardVerifiedGroupIds:[...new Set(carriedForwardVerifiedGroupIds)].sort(),newVerifiedGroupIds:[...new Set(newVerifiedGroupIds)],verifiedGroupIds:[...new Set([...carriedForwardVerifiedGroupIds,...newVerifiedGroupIds])].sort()};
}

export function reworkManifest(db:Database.Database,jobId:string,verificationRunId:string,reworkContext:NonNullable<DiscoveryDependencies["reworkContext"]>){
    const source=db.prepare("SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(reworkContext.sourceResearchValidationStageRunId,jobId) as {id:string;output_json:string|null}|undefined;
    if(!source)throw new Error("Rework source research validation is missing");
    const baseline=assertResearchValidationOutput(db,jobId,source.output_json,source.id);
    const carriedForwardVerifiedGroupIds=[...new Set(baseline.scriptEvidence.verifiedGroupIds)].sort();
    const baselineClaims=baseline.scriptEvidence.claims.map(claim=>claim.evidence.text);
    const current=(db.prepare("SELECT group_id FROM research_claim_group_verifications WHERE run_id=? AND job_id=? AND verification_status='verified' ORDER BY group_id").all(verificationRunId,jobId) as {group_id:string}[]).map(row=>row.group_id);
    const currentGroups=current.map(groupId=>({groupId,claimTexts:(db.prepare(`SELECT c.claim_text FROM research_claim_group_members m JOIN research_claims c ON c.id=m.claim_id AND c.job_id=? WHERE m.run_id=? AND m.group_id=?`).all(jobId,verificationRunId,groupId) as {claim_text:string}[]).map(claim=>claim.claim_text)}));
    return {...composeResearchReworkGroupIds(carriedForwardVerifiedGroupIds,baselineClaims,currentGroups),carriedForwardFromResearchValidationStageRunId:source.id};
}

/** Completes the already-active evidence-recovery run from a fresh persisted verification snapshot, without discovery. */
export function completeResearchStageFromVerification(db:Database.Database,jobId:string,stageRunId:string,researchRunId:string,verificationRunId:string):ResearchStageRunResult {
    const job=getJobById(db,jobId);
    if(!job||job.status!=="running"||job.current_stage!=="research")throw new Error("Job must be running at research");
    const active=db.prepare("SELECT id,output_json,input_json FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").all(jobId) as {id:string;output_json:string|null;input_json:string|null}[];
    if(active.length!==1||active[0]!.id!==stageRunId||active[0]!.output_json!==null)throw new Error("Research recovery stage binding changed");
    let stageInput:any;try{stageInput=JSON.parse(active[0]!.input_json??"{}");}catch{throw new Error("Research recovery stage input is invalid");}
    const reuse=stageInput.evidenceReuse as {sourceResearchStageRunId?:string;sourceDiscoveryRunId?:string;reason?:string}|undefined;
    const discovery=db.prepare("SELECT id,status,result_json,research_stage_run_id FROM research_discovery_runs WHERE id=? AND job_id=?").get(researchRunId,jobId) as {id:string;status:string;result_json:string|null;research_stage_run_id:string|null}|undefined;
    if(!discovery||discovery.status!=="completed"||!discovery.result_json)throw new Error("Bound completed evidence recovery run is missing");
    if(discovery.research_stage_run_id!==stageRunId){
        if(!reuse||reuse.reason!=="fresh_verification_over_persisted_evidence"||reuse.sourceDiscoveryRunId!==researchRunId||
            reuse.sourceResearchStageRunId!==discovery.research_stage_run_id||!reuse.sourceResearchStageRunId)
            throw new Error("Research evidence reuse lineage is not explicitly authorized");
        const source=db.prepare("SELECT status,stage FROM stage_runs WHERE id=? AND job_id=?").get(reuse.sourceResearchStageRunId,jobId) as {status:string;stage:string}|undefined;
        if(!source||source.stage!=="research"||source.status!=="failed")throw new Error("Research evidence reuse source stage is not the expected terminal failure");
    } else if(reuse) throw new Error("Research evidence reuse metadata conflicts with current discovery lineage");
    const discoveryOutput=JSON.parse(discovery.result_json) as {runId?:string};
    if(discoveryOutput.runId!==researchRunId)throw new Error("Evidence recovery run identity mismatch");
    const verification=db.prepare("SELECT job_id,status,summary_json,policy_version,rules_version FROM research_verification_runs WHERE id=?").get(verificationRunId) as {job_id:string;status:string;summary_json:string;policy_version:string|null;rules_version:string|null}|undefined;
    if(!verification||verification.job_id!==jobId||verification.status!=="completed")throw new Error("Bound completed verification is missing");
    const summary=JSON.parse(verification.summary_json) as {enoughEvidenceForScript?:boolean;gateBlockers?:string[];removableGroupIds?:string[]};
    if(summary.enoughEvidenceForScript!==true||!Array.isArray(summary.gateBlockers)||summary.gateBlockers.length)throw new Error("Fresh verification did not pass the research gate");
    const currentVerified=(db.prepare("SELECT group_id FROM research_claim_group_verifications WHERE run_id=? AND job_id=? AND verification_status='verified' ORDER BY group_id").all(verificationRunId,jobId) as {group_id:string}[]).map(row=>row.group_id);
    const context=getResearchReworkContext(db,jobId,stageRunId);
    if(!context)throw new Error("Evidence recovery lineage is missing");
    const manifest=reworkManifest(db,jobId,verificationRunId,context);
    if(!manifest.newVerifiedGroupIds.length)throw new Error("Evidence recovery produced no meaningful new verified coverage");
    const sourceCount=(db.prepare("SELECT COUNT(*) n FROM research_sources WHERE job_id=? AND status='fetched'").get(jobId) as {n:number}).n;
    const claimCount=(db.prepare("SELECT COUNT(*) n FROM research_claims WHERE job_id=?").get(jobId) as {n:number}).n;
    const output=ResearchStageOutputSchema.parse({version:1,researchRunId,verificationRunId,
        ...(reuse?{evidenceReuse:{sourceResearchStageRunId:reuse.sourceResearchStageRunId!,sourceDiscoveryRunId:reuse.sourceDiscoveryRunId!,reason:"fresh_verification_over_persisted_evidence" as const}}:{}),
        gate:{passed:true,enoughEvidenceForScript:true,blockers:[]},research:{sourceCount,claimCount,...manifest,removableGroupIds:summary.removableGroupIds??[]},
        provenance:{policyVersion:verification.policy_version,rulesVersion:verification.rules_version},completedAt:new Date().toISOString()});
    db.transaction(()=>{
        saveRunningStageOutput(db,jobId,"research",output);
        appendResearchEvent(db,jobId,"research_stage_completed_from_verification_recovery",{stageRunId,researchRunId,verificationRunId,newVerifiedGroupIds:manifest.newVerifiedGroupIds,verifiedGroupIds:manifest.verifiedGroupIds});
        appendResearchEvent(db,jobId,"research_rework_manifest_composed",{researchRunId,verificationRunId,carriedForwardFromResearchValidationStageRunId:manifest.carriedForwardFromResearchValidationStageRunId,carriedForwardVerifiedGroupIds:manifest.carriedForwardVerifiedGroupIds,newVerifiedGroupIds:manifest.newVerifiedGroupIds,verifiedGroupIds:manifest.verifiedGroupIds});
        advancePipelineStage(db,jobId,"research",stageRunId);
    })();
    return {status:"completed",output,job:getJobById(db,jobId)};
}

export async function runResearchStage(db:Database.Database,jobId:string,deps:DiscoveryDependencies={}):Promise<ResearchStageRunResult>{
    const job=getJobById(db,jobId);
    if(!job || job.status!=="running" || job.current_stage!=="research")throw new Error("Job must be running at research");
    const stageRuns=db.prepare("SELECT id,output_json FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string;output_json:string|null}[];
    if(stageRuns.length!==1)throw new Error(stageRuns.length===0 ? "No active research stage run" : "Multiple active research stage runs");
    const stageRun=stageRuns[0]!;
    const reworkContext=deps.reworkContext ?? getResearchReworkContext(db,jobId,stageRun.id);
    if(stageRun.output_json){
        const output=assertResearchStageOutput(db,jobId,stageRun.output_json);
        const advanced=advancePipelineStage(db,jobId);
        return {status:"completed",output,job:advanced};
    }
    if(!hasResearchStageBudgetLedgerSchema(db))throw new Error("research_budget_ledger_schema_unavailable_run_audited_migration_first");
    const budgetLedger=new ResearchStageRunBudgetLedger(db);
    budgetLedger.bindActiveStageRun(stageRun.id,jobId);
    if(budgetLedger.policy(stageRun.id).emergencyPaused)throw new Error("research_budget_emergency_paused");
    try {
        const result=await discoverJobResearch(db,jobId,{...deps,stageRunBudgetLedger:budgetLedger,...(reworkContext ? {reworkContext} : {})});
        if(!result.gate?.enoughEvidenceForScript){
            return BlockedResultSchema.parse({status:"blocked",stopReason:result.stopReason,blockers:result.gate?.gateBlockers ?? [],researchRunId:result.runId,verificationRunId:result.verificationRunId});
        }
        if (reworkContext && result.reworkOutcome !== "meaningful_new_coverage") {
            return BlockedResultSchema.parse({
                status:"blocked",
                stopReason: result.reworkOutcome === "pending_relevant_candidate_approval"
                    ? "pending_relevant_candidate_approval"
                    : "discovery_exhausted_no_effective_coverage",
                blockers: result.reworkOutcome === "pending_relevant_candidate_approval"
                    ? ["relevant_candidate_approval_pending"] : [],
                researchRunId: result.runId,
                verificationRunId: result.verificationRunId,
            });
        }
        if(!result.verificationRunId || !result.gate)throw new Error("Passing research result lacks persisted verification");
        const verification=db.prepare("SELECT policy_version,rules_version,status,summary_json,job_id FROM research_verification_runs WHERE id=?").get(result.verificationRunId) as {policy_version:string;rules_version:string;status:string;summary_json:string;job_id:string}|undefined;
        if(!verification || verification.job_id!==jobId || verification.status!=="completed")throw new Error("Research result verification is not completed for this job");
        const currentVerifiedGroupIds=(db.prepare("SELECT group_id FROM research_claim_group_verifications WHERE run_id=? AND verification_status='verified' ORDER BY group_id").all(result.verificationRunId) as {group_id:string}[]).map(row=>row.group_id);
        const manifest=reworkContext?reworkManifest(db,jobId,result.verificationRunId,reworkContext):{carriedForwardVerifiedGroupIds:[],newVerifiedGroupIds:currentVerifiedGroupIds,verifiedGroupIds:currentVerifiedGroupIds,carriedForwardFromResearchValidationStageRunId:undefined};
        const output=ResearchStageOutputSchema.parse({version:1,researchRunId:result.runId,verificationRunId:result.verificationRunId,
            gate:{passed:true,enoughEvidenceForScript:true,blockers:[]},research:{...counts(db,jobId),...manifest,removableGroupIds:result.gate.removableGroupIds},
            provenance:{policyVersion:verification.policy_version ?? null,rulesVersion:verification.rules_version ?? null},completedAt:new Date().toISOString()});
        if(reworkContext) appendResearchEvent(db,jobId,"research_rework_manifest_composed",{researchRunId:result.runId,verificationRunId:result.verificationRunId,carriedForwardFromResearchValidationStageRunId:manifest.carriedForwardFromResearchValidationStageRunId,carriedForwardVerifiedGroupIds:manifest.carriedForwardVerifiedGroupIds,newVerifiedGroupIds:manifest.newVerifiedGroupIds,verifiedGroupIds:manifest.verifiedGroupIds});
        saveRunningStageOutput(db,jobId,"research",output);
        appendResearchEvent(db,jobId,"research_stage_completed",{researchRunId:output.researchRunId,verificationRunId:output.verificationRunId,sourceCount:output.research.sourceCount,claimCount:output.research.claimCount,gatePassed:true});
        const advanced=advancePipelineStage(db,jobId);
        return {status:"completed",output,job:advanced};
    } catch(error){
        const message=error instanceof Error?error.message:"Research stage failed";
        if(/provider|database|configuration|verification|discovery failed|budget/i.test(message)){
            try{const failed=failCurrentStage(db,jobId,message.slice(0,500));return {status:"failed",error:message,job:failed};}catch{/* state drift is reported without unsafe mutation */}
        }
        throw error;
    }
}
