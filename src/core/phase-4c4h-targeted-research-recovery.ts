import Database from "better-sqlite3";
import { appendResearchEvent } from "../db/research-audit.js";
import { beginQrEvidenceExpansionFromAttemptSeven, failCurrentStage } from "../db/stages.js";
import { getJobById } from "../db/jobs.js";
import { runResearchStage, type ResearchStageRunResult } from "./run-research-stage.js";
import { runResearchValidationStage, type ResearchValidationStageResult } from "./run-research-validation-stage.js";
import { loadDiscoveryConfig } from "./research-discovery-config.js";
import { withPhaseLauncherBudget } from "../providers/llm/launcher-context.js";
import { PHASE_4C4H_LEDGER_PATH, ResearchPhaseLedger } from "./research-phase-ledger.js";
import { PHASE_4C4H_AUTHORIZED_BINDING, AUTHORIZED_ISOLATED_DATABASE, AUTHORIZED_ISOLATED_ARTIFACT_ROOT, assertAuthorizedPhaseStorage, equivalentAbsolutePaths, recoverStaleResearchInvocationLock, withResearchInvocationLock, type AuthorizedPhaseBinding } from "./phase-4c4h-bound-execution.js";

export const QR_EVIDENCE_RECOVERY_SCRIPT_RUN="997192f2-21d1-441f-843d-5648cb7eb056" as const;
export const QR_EVIDENCE_RECOVERY_VALIDATION="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5" as const;
export const QR_EVIDENCE_RECOVERY_DENSO_SOURCE="422a2a0b-5167-4217-9d4a-acb157c7d204" as const;
export const QR_EVIDENCE_RECOVERY_HUMAN_REJECTION="e041e29a-52ed-4b27-bbe4-6e45b4e75d02" as const;
export const QR_EVIDENCE_RECOVERY_HTTP_LIMIT=20 as const;

export interface QrEvidenceRecoveryDependencies {
    openReadOnly?:(file:string)=>Database.Database;
    openWritable?:(file:string)=>Database.Database;
    lock?:typeof withResearchInvocationLock;
    withBudget?:typeof withPhaseLauncherBudget;
    begin?:typeof beginQrEvidenceExpansionFromAttemptSeven;
    loadConfig?:typeof loadDiscoveryConfig;
    runResearch?:(db:Database.Database,jobId:string,deps:Parameters<typeof runResearchStage>[2])=>Promise<ResearchStageRunResult>;
    runValidation?:typeof runResearchValidationStage;
    recoverStaleLock?:typeof recoverStaleResearchInvocationLock;
}

export function boundedQrEvidenceRecoveryConfig(load:typeof loadDiscoveryConfig=loadDiscoveryConfig) {
    const current=load();
    if(current.max_llm_calls!==64) throw new Error("qr_evidence_recovery_global_budget_mismatch");
    return {...current,provider:{kind:"none" as const},max_rounds:1,max_network_requests:0,max_sources_per_round:1,
        max_total_sources:current.max_total_sources,max_llm_calls:QR_EVIDENCE_RECOVERY_HTTP_LIMIT};
}

export function assertNoConflictingResearchWork(db:Database.Database,jobId:string):void {
    if(db.prepare("SELECT id FROM research_discovery_runs WHERE job_id=? AND status='running'").get(jobId))
        throw new Error("qr_evidence_recovery_active_discovery_run");
    if(db.prepare("SELECT id FROM research_verification_runs WHERE job_id=? AND status='running'").get(jobId))
        throw new Error("qr_evidence_recovery_active_verification_run");
}

function assertBinding(binding:AuthorizedPhaseBinding):void {
    if(binding.phaseId!==PHASE_4C4H_AUTHORIZED_BINDING.phaseId || binding.attemptId!==PHASE_4C4H_AUTHORIZED_BINDING.attemptId ||
        binding.jobId!==PHASE_4C4H_AUTHORIZED_BINDING.jobId || binding.stageRunId!==PHASE_4C4H_AUTHORIZED_BINDING.stageRunId ||
        !equivalentAbsolutePaths(binding.databasePath,AUTHORIZED_ISOLATED_DATABASE) ||
        !equivalentAbsolutePaths(binding.artifactRoot,AUTHORIZED_ISOLATED_ARTIFACT_ROOT) ||
        !equivalentAbsolutePaths(binding.ledgerPath,PHASE_4C4H_LEDGER_PATH)) throw new Error("qr_evidence_recovery_binding_mismatch");
    assertAuthorizedPhaseStorage(binding);
}

export function assertQrEvidenceRecoveryCheckpoint(db:Database.Database,binding:AuthorizedPhaseBinding):void {
    assertBinding(binding);
    if(db.pragma("integrity_check",{simple:true})!=="ok") throw new Error("qr_evidence_recovery_database_integrity_failed");
    const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as any;
    if(!job || job.status!=="failed" || job.current_stage!=="script_generation" || job.topic!==PHASE_4C4H_AUTHORIZED_BINDING.topic)
        throw new Error("qr_evidence_recovery_job_checkpoint_mismatch");
    assertNoConflictingResearchWork(db,binding.jobId);
    if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running'").get(binding.jobId))
        throw new Error("qr_evidence_recovery_active_stage_exists");
    const stage=db.prepare("SELECT id,attempt,status,output_json,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'")
        .get(QR_EVIDENCE_RECOVERY_SCRIPT_RUN,binding.jobId) as any;
    if(!stage || stage.attempt!==7 || stage.status!=="failed" || stage.output_json!==null ||
        JSON.parse(stage.input_json??"{}").parentResearchValidationStageRunId!==QR_EVIDENCE_RECOVERY_VALIDATION)
        throw new Error("qr_evidence_recovery_attempt_7_mismatch");
    const validation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'")
        .get(QR_EVIDENCE_RECOVERY_VALIDATION,binding.jobId) as any;
    if(!validation || validation.status!=="completed" || !validation.output_json) throw new Error("qr_evidence_recovery_validation_missing");
    const source=db.prepare("SELECT status,content_sha256 FROM research_sources WHERE id=? AND job_id=?")
        .get(QR_EVIDENCE_RECOVERY_DENSO_SOURCE,binding.jobId) as any;
    if(!source || source.status!=="fetched" || source.content_sha256!=="51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36")
        throw new Error("qr_evidence_recovery_denso_source_mismatch");
    const ledger=ResearchPhaseLedger.openExistingDurable();
    try {
        ledger.assertAttemptBindings({attemptId:binding.attemptId,jobId:binding.jobId,database:db,artifactRoot:binding.artifactRoot});
        if(ledger.snapshot().remaining<QR_EVIDENCE_RECOVERY_HTTP_LIMIT) throw new Error("qr_evidence_recovery_budget_insufficient");
    } finally { ledger.close(); }
}

/** Re-verifies only already-persisted evidence. Discovery and fetch networking are disabled. */
export async function runAuthorizedQrEvidenceRecovery(binding:AuthorizedPhaseBinding,deps:QrEvidenceRecoveryDependencies={}) {
    assertBinding(binding);
    const read=(deps.openReadOnly??(file=>new Database(file,{readonly:true,fileMustExist:true})))(binding.databasePath);
    try { assertQrEvidenceRecoveryCheckpoint(read,binding); } finally { read.close(); }
    const recoveredLock=(deps.recoverStaleLock??recoverStaleResearchInvocationLock)(binding.artifactRoot);
    return await (deps.lock??withResearchInvocationLock)(binding.artifactRoot,async()=>{
        const db=(deps.openWritable??(file=>new Database(file,{fileMustExist:true})))(binding.databasePath);
        try {
            assertQrEvidenceRecoveryCheckpoint(db,binding);
            const start=(deps.begin??beginQrEvidenceExpansionFromAttemptSeven)(db,{
                jobId:binding.jobId,scriptStageRunId:QR_EVIDENCE_RECOVERY_SCRIPT_RUN,
                validationStageRunId:QR_EVIDENCE_RECOVERY_VALIDATION,densoSourceId:QR_EVIDENCE_RECOVERY_DENSO_SOURCE,
                rejectionReviewId:QR_EVIDENCE_RECOVERY_HUMAN_REJECTION,...(recoveredLock?{recoveredLock}:{}),
            });
            const researchStageRunId=start.researchStageRunId;
            db.transaction(()=>appendResearchEvent(db,binding.jobId,"qr_targeted_evidence_reverification_started",{
                researchStageRunId,sourceScriptGenerationStageRunId:QR_EVIDENCE_RECOVERY_SCRIPT_RUN,
                sourceResearchValidationStageRunId:QR_EVIDENCE_RECOVERY_VALIDATION,sourceId:QR_EVIDENCE_RECOVERY_DENSO_SOURCE,
                sourceFetch:false,discoveryNetworkRequests:0,maxProviderHttpAttempts:QR_EVIDENCE_RECOVERY_HTTP_LIMIT,
                evidenceSource:"latest completed non-targeted DENSO extraction already persisted before this invocation",
            }))();
            const config=boundedQrEvidenceRecoveryConfig(deps.loadConfig);
            let research:ResearchStageRunResult;
            try {
                research=await (deps.withBudget??withPhaseLauncherBudget)(binding,async(ledger:ResearchPhaseLedger)=>{
                    const phaseLlm={ledger,attemptId:binding.attemptId,artifactRoot:binding.artifactRoot};
                    return (deps.runResearch??runResearchStage)(db,binding.jobId,{config,phaseLlm,
                        provider:{name:"disabled_no_network",async search(){throw new Error("qr_evidence_recovery_discovery_disabled");}},
                    });
                },{maxLlmCalls:QR_EVIDENCE_RECOVERY_HTTP_LIMIT});
            } catch(error) {
                const current=getJobById(db,binding.jobId);
                if(current?.status==="running" && current.current_stage==="research") try { failCurrentStage(db,binding.jobId,(error instanceof Error?error.message:"QR evidence re-verification failed").slice(0,500)); } catch { /* retain actual uncertain state */ }
                throw error;
            }
            if(research.status!=="completed") {
                const current=getJobById(db,binding.jobId);
                if(current?.status==="running" && current.current_stage==="research") failCurrentStage(db,binding.jobId,`QR evidence re-verification did not pass: ${research.status}`);
                return {research,validation:null,researchStageRunId};
            }
            const validation=await (deps.runValidation??runResearchValidationStage)(db,binding.jobId);
            return {research,validation,researchStageRunId};
        } finally { db.close(); }
    });
}
