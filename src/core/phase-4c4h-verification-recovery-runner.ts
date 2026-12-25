import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { appendResearchEvent } from "../db/research-audit.js";
import { assertIsolatedPhasePaths, PHASE_4C4H_ID, PHASE_4C4H_LEDGER_PATH } from "./research-phase-ledger.js";
import { equivalentAbsolutePaths, withResearchInvocationLock } from "./phase-4c4h-bound-execution.js";
import { withPhaseLauncherBudget, type PhaseLauncherBinding } from "../providers/llm/launcher-context.js";
import { verifyJobResearch, humanRejectedClaimIds } from "./verify-research.js";
import { completeResearchStageFromVerification } from "./run-research-stage.js";
import { runResearchValidationStage } from "./run-research-validation-stage.js";

export const VERIFICATION_RECOVERY_STAGE_RUN="656c26e1-f0ac-4627-aaa2-4f1da929bfd4" as const;
export const VERIFICATION_RECOVERY_PRIOR_RUN="adb56476-1282-442a-bcd5-7b8efab30163" as const;
export const VERIFICATION_RECOVERY_REVIEW_ID="e041e29a-52ed-4b27-bbe4-6e45b4e75d02" as const;
export const VERIFICATION_RECOVERY_REVIEW_GROUP="claim-group:80f5cdffb439b3be0aa7d1e1e4a6a704d9fe56d983150f0707477ef599070163" as const;
export const VERIFICATION_RECOVERY_REJECTED_CLAIM="378c9d4e-f185-4032-a9a8-f2829b924e52" as const;
export const VERIFICATION_RECOVERY_HTTP_LIMIT=16 as const;

export interface VerificationRecoveryBinding extends PhaseLauncherBinding {stageRunId:string}
export interface VerificationRecoveryDependencies {
    openReadOnly?:(file:string)=>Database.Database;
    openWritable?:(file:string)=>Database.Database;
    lock?:typeof withResearchInvocationLock;
    withBudget?:typeof withPhaseLauncherBudget;
    verify?:(db:Database.Database,jobId:string)=>ReturnType<typeof verifyJobResearch>;
    complete?:(db:Database.Database,jobId:string,stageRunId:string,researchRunId:string,verificationRunId:string)=>ReturnType<typeof completeResearchStageFromVerification>;
    validate?:typeof runResearchValidationStage;
}

function expectedPaths(root=process.cwd()){
    const attempt="4a42dbdb-121f-4944-8208-86f58c7ba2df";
    return {databasePath:path.resolve(root,"data","phase-runs",`phase-4c4h-${attempt}`,"harness.sqlite"),
        artifactRoot:path.resolve(root,"data","phase-runs",`phase-4c4h-${attempt}`,"artifacts"),ledgerPath:path.resolve(root,"data","phase-ledgers","phase-4c4h.sqlite")};
}

export function validateVerificationRecoveryBinding(binding:VerificationRecoveryBinding,root=process.cwd()):void{
    const expected=expectedPaths(root);
    if(binding.phaseId!==PHASE_4C4H_ID||binding.attemptId!=="4a42dbdb-121f-4944-8208-86f58c7ba2df"||
        binding.jobId!=="2f41f11c-bb62-479e-8d82-6f587ce18c94"||binding.stageRunId!==VERIFICATION_RECOVERY_STAGE_RUN)throw new Error("verification_recovery_identity_mismatch");
    for(const key of ["databasePath","artifactRoot","ledgerPath"] as const){
        const actual=binding[key],target=expected[key];
        if(!path.isAbsolute(actual)||!equivalentAbsolutePaths(actual,target))throw new Error(`verification_recovery_path_mismatch:${key}`);
        if(!fs.existsSync(actual)||!equivalentAbsolutePaths(fs.realpathSync.native(actual),target))throw new Error(`verification_recovery_realpath_mismatch:${key}`);
    }
    if(!fs.statSync(binding.databasePath).isFile()||!fs.statSync(binding.artifactRoot).isDirectory()||!fs.statSync(binding.ledgerPath).isFile())throw new Error("verification_recovery_storage_type_invalid");
    assertIsolatedPhasePaths({databasePath:binding.databasePath,artifactRoot:binding.artifactRoot,ledgerPath:binding.ledgerPath,
        productionDatabasePath:path.resolve(root,"data","harness.db"),sharedArtifactRoot:path.resolve(root,"data","artifacts")});
}

export function assertVerificationRecoveryCheckpoint(db:Database.Database,binding:VerificationRecoveryBinding):{researchRunId:string}{
    validateVerificationRecoveryBinding(binding);
    if(db.pragma("user_version",{simple:true})!==14||db.pragma("integrity_check",{simple:true})!=="ok")throw new Error("verification_recovery_database_integrity_invalid");
    const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as any;
    if(!job||job.status!=="running"||job.current_stage!=="research"||job.topic!=="Why QR codes can still work when part of the code is damaged")throw new Error("verification_recovery_job_checkpoint_mismatch");
    const active=db.prepare("SELECT id,attempt,output_json,input_json FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").all(binding.jobId) as any[];
    if(active.length!==1||active[0].id!==binding.stageRunId||active[0].attempt!==2||active[0].output_json!==null)throw new Error("verification_recovery_stage_checkpoint_mismatch");
    const recovery=JSON.parse(active[0].input_json??"{}").reworkContext;
    if(recovery?.sourceScriptGenerationStageRunId!=="7fb54fdf-38ae-4ff9-8719-46a48ff69879"||recovery?.sourceResearchValidationStageRunId!=="e5325a38-d1b2-4a7d-9199-ca831764fbb2")throw new Error("verification_recovery_lineage_mismatch");
    if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(binding.jobId))throw new Error("verification_recovery_verification_already_running");
    const latest=db.prepare("SELECT id FROM research_verification_runs WHERE job_id=? AND status='completed' ORDER BY rowid DESC LIMIT 1").get(binding.jobId) as {id:string}|undefined;
    if(latest?.id!==VERIFICATION_RECOVERY_PRIOR_RUN)throw new Error("verification_recovery_prior_snapshot_changed");
    const reviewEvents=db.prepare("SELECT id,payload_json,created_at FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated' AND json_extract(payload_json,'$.groupId')=? ORDER BY id").all(binding.jobId,VERIFICATION_RECOVERY_REVIEW_GROUP) as any[];
    if(reviewEvents.length!==1)throw new Error("verification_recovery_review_count_mismatch");
    const review=JSON.parse(reviewEvents[0].payload_json);
    const members=(db.prepare("SELECT claim_id FROM research_claim_group_members WHERE run_id=? AND group_id=? ORDER BY claim_id").all(VERIFICATION_RECOVERY_PRIOR_RUN,VERIFICATION_RECOVERY_REVIEW_GROUP) as {claim_id:string}[]).map(row=>row.claim_id);
    if(review.reviewId!==VERIFICATION_RECOVERY_REVIEW_ID||review.verificationRunId!==VERIFICATION_RECOVERY_PRIOR_RUN||review.decision!=="reject_ambiguous"||review.reviewerId!=="rahat"||typeof review.rationale!=="string"||!review.rationale.trim()||!reviewEvents[0].created_at||JSON.stringify([...members].sort())!==JSON.stringify([...(review.originalClaimIds??[])].sort())||!members.includes(VERIFICATION_RECOVERY_REJECTED_CLAIM))throw new Error("verification_recovery_review_binding_invalid");
    if(!humanRejectedClaimIds(db,binding.jobId).includes(VERIFICATION_RECOVERY_REJECTED_CLAIM))throw new Error("verification_recovery_rejection_not_eligible");
    const denso=db.prepare("SELECT status,content_sha256,content_text FROM research_sources WHERE id=? AND job_id=?").get("422a2a0b-5167-4217-9d4a-acb157c7d204",binding.jobId) as any;
    if(!denso||denso.status!=="fetched"||!denso.content_sha256||!denso.content_text||createHash("sha256").update(denso.content_text).digest("hex")!==denso.content_sha256)throw new Error("verification_recovery_denso_source_missing_or_hash_mismatch");
    const rejected=db.prepare("SELECT claim_text,evidence_text,source_id,extraction_id FROM research_claims WHERE id=? AND job_id=?").get(VERIFICATION_RECOVERY_REJECTED_CLAIM,binding.jobId) as any;
    if(!rejected||rejected.source_id!=="422a2a0b-5167-4217-9d4a-acb157c7d204"||rejected.extraction_id!=="c77631da-9a8d-4208-bddd-8d1df6e2fadc"||rejected.claim_text!==rejected.evidence_text||!denso.content_text.includes(rejected.evidence_text))throw new Error("verification_recovery_rejected_claim_provenance_mismatch");
    const originalValidation=db.prepare("SELECT status FROM stage_runs WHERE id='e5325a38-d1b2-4a7d-9199-ca831764fbb2' AND job_id=? AND stage='research_validation'").get(binding.jobId) as {status:string}|undefined;
    const failedScript=db.prepare("SELECT status,error,output_json FROM stage_runs WHERE id='7fb54fdf-38ae-4ff9-8719-46a48ff69879' AND job_id=? AND stage='script_generation'").get(binding.jobId) as any;
    if(originalValidation?.status!=="completed"||failedScript?.status!=="blocked"||failedScript.error!=="insufficient_script_evidence_for_duration"||failedScript.output_json!==null)throw new Error("verification_recovery_original_history_mismatch");
    const approval=db.prepare("SELECT job_id,stage,stage_run_id,status FROM approvals WHERE id='c5d36018-06f5-43a3-87d1-528b464af9d4'").get() as any;
    if(!approval||approval.job_id!==binding.jobId||approval.stage!=="topic_approval"||approval.stage_run_id!=="e047d8cb-2164-4462-848e-c43106c30f33"||approval.status!=="approved"||db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(binding.jobId))throw new Error("verification_recovery_approval_checkpoint_mismatch");
    const seeds=db.prepare("SELECT id,job_id,research_stage_run_id,url,permission_status FROM research_reviewed_source_seeds WHERE id IN ('6ce732a7-44d2-410e-81eb-5d0da8e3adda','d97369ed-1f69-4d75-a4d7-a921151b5681') ORDER BY id").all() as any[];
    if(seeds.length!==2||seeds.some(seed=>seed.job_id!==binding.jobId||seed.research_stage_run_id!=="fbbc286f-05d6-494d-ac5a-5667613dacfa"||seed.permission_status!=="allowed"))throw new Error("verification_recovery_seed_checkpoint_mismatch");
    const discovery=db.prepare("SELECT id,status,result_json FROM research_discovery_runs WHERE job_id=? AND research_stage_run_id=? ORDER BY rowid DESC LIMIT 1").get(binding.jobId,binding.stageRunId) as any;
    if(!discovery||discovery.status!=="completed"||!discovery.result_json)throw new Error("verification_recovery_existing_evidence_run_missing");
    const prior=db.prepare("SELECT id FROM events WHERE job_id=? AND type='phase_research_verification_recovery_started'").get(binding.jobId);
    if(prior)throw new Error("verification_recovery_already_consumed");
    return {researchRunId:discovery.id};
}

/** One-shot isolated verification recovery; it performs no discovery or source fetching. */
export async function runAuthorizedVerificationRecovery(binding:VerificationRecoveryBinding,deps:VerificationRecoveryDependencies={}){
    validateVerificationRecoveryBinding(binding);
    const openReadOnly=deps.openReadOnly??(file=>new Database(file,{readonly:true,fileMustExist:true}));
    const pre=openReadOnly(binding.databasePath);let researchRunId:string;
    try{researchRunId=assertVerificationRecoveryCheckpoint(pre,binding).researchRunId;}finally{pre.close();}
    return await (deps.lock??withResearchInvocationLock)(binding.artifactRoot,async()=>{
        const db=(deps.openWritable??(file=>new Database(file,{fileMustExist:true})))(binding.databasePath);
        try{
            researchRunId=assertVerificationRecoveryCheckpoint(db,binding).researchRunId;
            db.transaction(()=>appendResearchEvent(db,binding.jobId,"phase_research_verification_recovery_started",{stageRunId:binding.stageRunId,priorVerificationRunId:VERIFICATION_RECOVERY_PRIOR_RUN,researchRunId,reviewId:VERIFICATION_RECOVERY_REVIEW_ID,requestLimit:VERIFICATION_RECOVERY_HTTP_LIMIT,discovery:false,sourceFetch:false}))();
            const result=await (deps.withBudget??withPhaseLauncherBudget)(binding,async()=>
                await (deps.verify??verifyJobResearch)(db,binding.jobId,{limits:{max_total_llm_calls:VERIFICATION_RECOVERY_HTTP_LIMIT}}),
                {maxLlmCalls:VERIFICATION_RECOVERY_HTTP_LIMIT});
            db.transaction(()=>appendResearchEvent(db,binding.jobId,"phase_research_verification_recovery_completed",{stageRunId:binding.stageRunId,researchRunId,verificationRunId:result.runId,enoughEvidenceForScript:result.gate.enoughEvidenceForScript,llmOperationCount:result.metrics.total_llm_calls,incomplete:result.incomplete}))();
            if(!result.gate.enoughEvidenceForScript)return {status:"blocked" as const,researchRunId,verification:result,validation:null};
            const research=(deps.complete??completeResearchStageFromVerification)(db,binding.jobId,binding.stageRunId,researchRunId,result.runId);
            if(research.status!=="completed")return {status:"blocked" as const,researchRunId,verification:result,research,validation:null};
            const validation=await (deps.validate??runResearchValidationStage)(db,binding.jobId);
            return {status:validation.status==="completed"?"completed" as const:"validation_failed" as const,researchRunId,verification:result,research,validation};
        }finally{db.close();}
    });
}
