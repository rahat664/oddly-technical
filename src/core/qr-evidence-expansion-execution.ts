import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { appendResearchEvent } from "../db/research-audit.js";
import { failCurrentStage } from "../db/stages.js";
import { retryQrEvidenceResearchAfterStaleDiscovery } from "../db/research-discovery-recovery.js";
import { runResearchStage } from "./run-research-stage.js";
import { runResearchValidationStage } from "./run-research-validation-stage.js";
import { boundedQrEvidenceRecoveryConfig } from "./phase-4c4h-targeted-research-recovery.js";
import { PHASE_4C4H_AUTHORIZED_BINDING, AUTHORIZED_ISOLATED_DATABASE, AUTHORIZED_ISOLATED_ARTIFACT_ROOT, equivalentAbsolutePaths, withResearchInvocationLock } from "./phase-4c4h-bound-execution.js";
import { assertIsolatedPhasePaths, ResearchPhaseLedger, PHASE_4C4H_LEDGER_PATH } from "./research-phase-ledger.js";
import { withPhaseLauncherBudget } from "../providers/llm/launcher-context.js";
import { runWithoutPipelineAdvance } from "./stage-execution-context.js";
import { QR_STALE_DISCOVERY_ID, QR_STALE_DISCOVERY_JOB_ID, QR_STALE_DISCOVERY_PARENT_ID } from "../db/research-discovery-recovery.js";
import { applyGuardedQrStaleDiscoveryDisposition } from "./qr-stale-discovery.js";

export const QR_EVIDENCE_RECOVERY_LIMIT=20 as const;
export const QR_EVIDENCE_FAILED_RECOVERY_RUN="b10dfa12-176a-4fec-b587-dd421a1fb73d" as const;
export const QR_EVIDENCE_VALIDATION_RUN="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5" as const;
export const QR_EVIDENCE_DENSO_SOURCE="422a2a0b-5167-4217-9d4a-acb157c7d204" as const;
export interface QrEvidenceExpansionBinding {phaseId:string;attemptId:string;jobId:string;failedStageRunId:string;databasePath:string;artifactRoot:string;ledgerPath:string}

export function assertQrEvidenceExpansionPreflight(db:Database.Database,binding:QrEvidenceExpansionBinding):void {
    const expected={phaseId:PHASE_4C4H_AUTHORIZED_BINDING.phaseId,attemptId:PHASE_4C4H_AUTHORIZED_BINDING.attemptId,
        jobId:QR_STALE_DISCOVERY_JOB_ID,failedStageRunId:QR_EVIDENCE_FAILED_RECOVERY_RUN,databasePath:AUTHORIZED_ISOLATED_DATABASE,
        artifactRoot:AUTHORIZED_ISOLATED_ARTIFACT_ROOT,ledgerPath:PHASE_4C4H_LEDGER_PATH};
    if(binding.phaseId!==expected.phaseId||binding.attemptId!==expected.attemptId||binding.jobId!==expected.jobId||binding.failedStageRunId!==expected.failedStageRunId||
        !equivalentAbsolutePaths(binding.databasePath,expected.databasePath)||!equivalentAbsolutePaths(binding.artifactRoot,expected.artifactRoot)||
        !equivalentAbsolutePaths(binding.ledgerPath,expected.ledgerPath))
        throw new Error("qr_evidence_expansion_binding_mismatch");
    assertIsolatedPhasePaths({databasePath:binding.databasePath,artifactRoot:binding.artifactRoot,ledgerPath:binding.ledgerPath,
        productionDatabasePath:path.resolve(process.cwd(),"data","harness.db"),sharedArtifactRoot:path.resolve(process.cwd(),"data","artifacts")});
    if(db.pragma("integrity_check",{simple:true})!=="ok")throw new Error("qr_evidence_expansion_database_integrity_failed");
    const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as any;
    if(job?.status!=="failed"||job.current_stage!=="research"||job.topic!==PHASE_4C4H_AUTHORIZED_BINDING.topic)
        throw new Error("qr_evidence_expansion_job_checkpoint_mismatch");
    if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running'").get(binding.jobId))throw new Error("qr_evidence_expansion_active_stage");
    const failed=db.prepare("SELECT attempt,status,error,output_json,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research'")
        .get(QR_EVIDENCE_FAILED_RECOVERY_RUN,binding.jobId) as any;
    if(failed?.attempt!==5||failed.status!=="failed"||failed.error!=="Research discovery already running for this job"||failed.output_json!==null)
        throw new Error("qr_evidence_expansion_failed_recovery_mismatch");
    const context=JSON.parse(failed.input_json??"{}").reworkContext;
    if(context?.sourceScriptGenerationStageRunId!=="997192f2-21d1-441f-843d-5648cb7eb056"||context?.sourceResearchValidationStageRunId!==QR_EVIDENCE_VALIDATION_RUN)
        throw new Error("qr_evidence_expansion_rework_lineage_mismatch");
    const discoveries=db.prepare("SELECT id,status,research_stage_run_id FROM research_discovery_runs WHERE job_id=? AND status='running'").all(binding.jobId) as any[];
    if(discoveries.length!==1||discoveries[0].id!==QR_STALE_DISCOVERY_ID||discoveries[0].research_stage_run_id!==QR_STALE_DISCOVERY_PARENT_ID)
        throw new Error("qr_evidence_expansion_conflicting_discovery");
    if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(binding.jobId))throw new Error("qr_evidence_expansion_active_verification");
    const validation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'")
        .get(QR_EVIDENCE_VALIDATION_RUN,binding.jobId) as any;
    if(validation?.status!=="completed")throw new Error("qr_evidence_expansion_validation_missing");
    const output=JSON.parse(validation.output_json??"{}");
    const validatedClaimIds=new Set<string>((output.scriptEvidence?.claims??[]).map((claim:any)=>claim.claimId));
    if(output.validation?.passed!==true||output.scriptEvidence?.claims?.length!==2||validatedClaimIds.size!==2||
        !validatedClaimIds.has("68fec69a-c1cb-4e42-b62b-82eee35461c7")||!validatedClaimIds.has("1d4b2f90-b1b8-4c75-87fb-c91e6657a417"))
        throw new Error("qr_evidence_expansion_validation_invalid");
    const source=db.prepare("SELECT status,content_text,content_sha256 FROM research_sources WHERE id=? AND job_id=?").get(QR_EVIDENCE_DENSO_SOURCE,binding.jobId) as any;
    if(source?.status!=="fetched"||!source.content_text||source.content_sha256!=="51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36"||
        createHash("sha256").update(source.content_text,"utf8").digest("hex")!==source.content_sha256)
        throw new Error("qr_evidence_expansion_source_invalid");
    const scripts=db.prepare("SELECT COUNT(*) AS n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(binding.jobId) as {n:number};
    if(scripts.n!==7||db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>7").get(binding.jobId))
        throw new Error("qr_evidence_expansion_script_history_changed");
    const attempt7=db.prepare("SELECT id,status,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt=7").get(binding.jobId) as any;
    if(attempt7?.id!=="997192f2-21d1-441f-843d-5648cb7eb056"||attempt7.status!=="failed"||attempt7.output_json!==null)
        throw new Error("qr_evidence_expansion_attempt_7_mismatch");
    if(db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(binding.jobId))throw new Error("qr_evidence_expansion_script_approval_exists");
    if(!db.prepare(`SELECT 1 FROM approvals a JOIN stage_runs s ON s.id=a.stage_run_id AND s.job_id=a.job_id
        WHERE a.job_id=? AND a.stage='topic_approval' AND a.status='approved' AND s.status='completed'`).get(binding.jobId))
        throw new Error("qr_evidence_expansion_topic_approval_missing");
    const rejectionRows=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").all(binding.jobId) as {payload_json:string}[];
    if(!rejectionRows.some(row=>{try{const p=JSON.parse(row.payload_json);return p.reviewId==="e041e29a-52ed-4b27-bbe4-6e45b4e75d02"&&p.decision==="reject_ambiguous";}catch{return false;}}))
        throw new Error("qr_evidence_expansion_human_rejection_missing");
    if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage IN ('voice_generation','voice_qa','asset_planning','asset_acquisition','render','render_qa','final_approval')").get(binding.jobId))
        throw new Error("qr_evidence_expansion_downstream_history_exists");
    const ledger=new Database(binding.ledgerPath,{readonly:true,fileMustExist:true});
    try {
        const budget=ledger.prepare("SELECT allowance FROM research_phase_budget WHERE phase_id='4C.4H'").get() as {allowance:number}|undefined;
        const calls=(ledger.prepare("SELECT COUNT(*) AS n FROM research_phase_llm_calls WHERE phase_id='4C.4H'").get() as {n:number}).n;
        const reconciled=(ledger.prepare("SELECT COALESCE(SUM(quantity),0) AS n FROM research_phase_reconciliations WHERE phase_id='4C.4H'").get() as {n:number}).n;
        if(budget?.allowance!==128||128-calls-reconciled<QR_EVIDENCE_RECOVERY_LIMIT)throw new Error("qr_evidence_expansion_budget_insufficient");
    } finally {ledger.close();}
}

export async function runQrEvidenceExpansion(binding:QrEvidenceExpansionBinding,dependencies:{now?:Date;pidIsAlive?:(pid:number)=>boolean}={}) {
    if(!fs.existsSync(binding.databasePath)||!fs.existsSync(binding.artifactRoot)||!fs.existsSync(binding.ledgerPath))throw new Error("qr_evidence_expansion_storage_missing");
    const read=new Database(binding.databasePath,{readonly:true,fileMustExist:true});
    try{assertQrEvidenceExpansionPreflight(read,binding);}finally{read.close();}
    return withResearchInvocationLock(binding.artifactRoot,async(ownedLock)=>{
        const db=new Database(binding.databasePath,{fileMustExist:true});
        try {
            assertQrEvidenceExpansionPreflight(db,binding);
            const disposition=applyGuardedQrStaleDiscoveryDisposition(db,binding.artifactRoot,{phaseId:binding.phaseId,attemptId:binding.attemptId,
                ownedLock,...(dependencies.now?{now:dependencies.now}:{}),...(dependencies.pidIsAlive?{pidIsAlive:dependencies.pidIsAlive}:{})});
            ResearchPhaseLedger.migrateInvocationSchemaDurable();
            const retry=retryQrEvidenceResearchAfterStaleDiscovery(db);
            const phaseBinding={phaseId:binding.phaseId,attemptId:binding.attemptId,jobId:binding.jobId,databasePath:binding.databasePath,
                artifactRoot:binding.artifactRoot,ledgerPath:binding.ledgerPath};
            const run=await withPhaseLauncherBudget(phaseBinding,async ledger=>{
                const phaseLlm={ledger,attemptId:binding.attemptId,artifactRoot:binding.artifactRoot};
                const config={...boundedQrEvidenceRecoveryConfig(),max_targeted_extractions:2,max_targeted_chunks:2};
                let research;
                try {
                    research=await runResearchStage(db,binding.jobId,{config,phaseLlm,
                        provider:{name:"disabled_no_network",async search(){throw new Error("qr_evidence_expansion_network_disabled");}}});
                    if(research.status!=="completed"){
                        const current=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(binding.jobId) as any;
                        if(current?.status==="running"&&current.current_stage==="research")failCurrentStage(db,binding.jobId,`Targeted evidence research did not complete: ${research.status}`);
                        return {research,validation:null};
                    }
                    // Persist and evaluate the normal validation output, but keep the
                    // checkpoint before script_generation. Attempt 8 is not authorized.
                    const validation=await runWithoutPipelineAdvance(()=>runResearchValidationStage(db,binding.jobId));
                    return {research,validation};
                } catch(error) {
                    const current=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(binding.jobId) as any;
                    if(current?.status==="running"&&["research","research_validation"].includes(current.current_stage))
                        try{failCurrentStage(db,binding.jobId,(error instanceof Error?error.message:"QR evidence expansion failed").slice(0,500));}catch{/* keep the primary error */}
                    throw error;
                }
            },{maxLlmCalls:QR_EVIDENCE_RECOVERY_LIMIT,invocationId:retry.stageRunId,stageRunId:retry.stageRunId});
            appendResearchEvent(db,binding.jobId,"qr_targeted_evidence_expansion_finished",{recoveryStageRunId:retry.stageRunId,attempt:retry.attempt,
                discoveryDisposition:disposition.disposition,discoveryRunId:disposition.discoveryRunId,researchStatus:run.research.status,
                validationStatus:run.validation?.status??null,validationAdvanceSuppressed:true,scriptAttemptCreated:false,
                newProviderHttpLimit:QR_EVIDENCE_RECOVERY_LIMIT});
            return {...run,researchStageRunId:retry.stageRunId,attempt:retry.attempt,disposition};
        } finally {db.close();}
    });
}
