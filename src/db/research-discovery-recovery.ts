import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { retryCurrentStage } from "./stages.js";
import { appendResearchEvent } from "./research-audit.js";

export const QR_STALE_DISCOVERY_ID="57e13d99-7fa3-4763-a17a-a3be0a0e3d35" as const;
export const QR_STALE_DISCOVERY_PARENT_ID="daf02043-ed7f-4025-83f5-6d34550f0552" as const;
export const QR_STALE_DISCOVERY_JOB_ID="2f41f11c-bb62-479e-8d82-6f587ce18c94" as const;

export type StaleDiscoveryDisposition={disposition:"abandoned"|"already_abandoned";discoveryRunId:string;parentStageRunId:string};

/** Terminally abandons only the exact stale run. The caller must first prove its synchronous owner is gone. */
export function abandonStaleQrResearchDiscovery(db:Database.Database,input:{nowIso:string;minimumAgeMinutes:number;ownerPid:number;ownerStartedAt:string;ownerArchiveName:string}):StaleDiscoveryDisposition {
    if(!Number.isFinite(Date.parse(input.nowIso))||!Number.isInteger(input.minimumAgeMinutes)||input.minimumAgeMinutes<60||
        !Number.isInteger(input.ownerPid)||input.ownerPid<1||!input.ownerStartedAt||!input.ownerArchiveName)
        throw new Error("qr_stale_discovery_disposition_attestation_invalid");
    const tx=db.transaction(()=>{
        const run=db.prepare("SELECT id,job_id,research_stage_run_id,status,result_json,created_at,finished_at FROM research_discovery_runs WHERE id=?")
            .get(QR_STALE_DISCOVERY_ID) as any;
        if(!run||run.job_id!==QR_STALE_DISCOVERY_JOB_ID||run.research_stage_run_id!==QR_STALE_DISCOVERY_PARENT_ID)
            throw new Error("qr_stale_discovery_identity_mismatch");
        if(run.status==="failed"&&run.finished_at&&run.result_json){
            try{const result=JSON.parse(run.result_json);if(result?.maintenanceDisposition==="abandoned"&&result?.reasonCode==="stale_parent_failed_owner_gone")
                return {disposition:"already_abandoned" as const,discoveryRunId:run.id,parentStageRunId:run.research_stage_run_id};}catch{/* malformed terminal history is not ours */}
        }
        if(run.status!=="running"||run.result_json!==null||run.finished_at!==null)throw new Error("qr_stale_discovery_not_abandonable_state");
        const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(QR_STALE_DISCOVERY_JOB_ID) as any;
        const parent=db.prepare("SELECT id,job_id,stage,status,error,started_at,finished_at FROM stage_runs WHERE id=?").get(QR_STALE_DISCOVERY_PARENT_ID) as any;
        if(job?.status!=="failed"||job.current_stage!=="research"||!parent||parent.job_id!==QR_STALE_DISCOVERY_JOB_ID||
            parent.stage!=="research"||parent.status!=="failed"||!parent.finished_at||
            !String(parent.error??"").includes("per-operation request cap was exceeded"))
            throw new Error("qr_stale_discovery_parent_not_terminal_failed");
        if(run.created_at>parent.finished_at)throw new Error("qr_stale_discovery_parent_lineage_time_invalid");
        const staleMinutes=db.prepare("SELECT (julianday(?) - julianday(?))*24*60 AS minutes").get(input.nowIso,run.created_at) as {minutes:number|null};
        if(staleMinutes.minutes===null||staleMinutes.minutes<input.minimumAgeMinutes)throw new Error("qr_stale_discovery_age_not_proven");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID))
            throw new Error("qr_stale_discovery_active_stage_exists");
        if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID))
            throw new Error("qr_stale_discovery_active_verification_exists");
        if(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running' AND id<>?").get(QR_STALE_DISCOVERY_JOB_ID,QR_STALE_DISCOVERY_ID))
            throw new Error("qr_stale_discovery_conflicting_run_exists");
        const partialCounts={queries:(db.prepare("SELECT COUNT(*) AS n FROM research_queries WHERE research_run_id=?").get(run.id) as {n:number}).n,
            candidates:(db.prepare("SELECT COUNT(*) AS n FROM research_discovery_candidates WHERE research_run_id=?").get(run.id) as {n:number}).n,
            actions:(db.prepare("SELECT COUNT(*) AS n FROM research_discovery_actions WHERE research_run_id=?").get(run.id) as {n:number}).n,
            rounds:(db.prepare("SELECT COUNT(*) AS n FROM research_discovery_rounds WHERE research_run_id=?").get(run.id) as {n:number}).n};
        const result={maintenanceDisposition:"abandoned",reasonCode:"stale_parent_failed_owner_gone",discoveryRunId:run.id,
            parentResearchStageRunId:parent.id,ownerPid:input.ownerPid,ownerStartedAt:input.ownerStartedAt,ownerArchiveName:input.ownerArchiveName,
            staleAgeMinutes:Math.floor(staleMinutes.minutes),priorResultPresent:false,partialCounts};
        const update=db.prepare("UPDATE research_discovery_runs SET status='failed',result_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND result_json IS NULL AND finished_at IS NULL")
            .run(JSON.stringify(result),run.id);
        if(update.changes!==1)throw new Error("qr_stale_discovery_state_changed");
        db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?, 'research_discovery_abandoned', ?)")
            .run(QR_STALE_DISCOVERY_JOB_ID,JSON.stringify({action:"research_discovery_abandoned",actor:"harness",tool:"research",risk_class:"low",result:"abandoned",
                disposition:"maintenance_stale_run_after_terminal_parent",reasonCode:result.reasonCode,discoveryRunId:run.id,parentResearchStageRunId:parent.id,
                ownerPid:input.ownerPid,ownerStartedAt:input.ownerStartedAt,ownerArchiveName:input.ownerArchiveName,partialCounts}));
        return {disposition:"abandoned" as const,discoveryRunId:run.id,parentStageRunId:parent.id};
    });
    return tx.immediate();
}

/** Opens one retry of the exact terminal recovery stage, after the stale child was explicitly abandoned. */
export function retryQrEvidenceResearchAfterStaleDiscovery(db:Database.Database):{stageRunId:string;attempt:number} {
    const tx=db.transaction(()=>{
        const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(QR_STALE_DISCOVERY_JOB_ID) as any;
        const failed=db.prepare("SELECT id,attempt,status,error,output_json,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research'")
            .get("b10dfa12-176a-4fec-b587-dd421a1fb73d",QR_STALE_DISCOVERY_JOB_ID) as any;
        const discovery=db.prepare("SELECT status,result_json,research_stage_run_id FROM research_discovery_runs WHERE id=? AND job_id=?")
            .get(QR_STALE_DISCOVERY_ID,QR_STALE_DISCOVERY_JOB_ID) as any;
        if(job?.status!=="failed"||job.current_stage!=="research"||!failed||failed.attempt!==5||failed.status!=="failed"||
            failed.error!=="Research discovery already running for this job"||failed.output_json!==null)
            throw new Error("qr_evidence_recovery_retry_checkpoint_mismatch");
        if(!discovery||discovery.status!=="failed"||discovery.research_stage_run_id!==QR_STALE_DISCOVERY_PARENT_ID)
            throw new Error("qr_evidence_recovery_stale_discovery_not_terminal");
        let disposition:any;try{disposition=JSON.parse(discovery.result_json??"{}");}catch{throw new Error("qr_evidence_recovery_disposition_invalid");}
        if(disposition.maintenanceDisposition!=="abandoned"||disposition.reasonCode!=="stale_parent_failed_owner_gone")
            throw new Error("qr_evidence_recovery_disposition_invalid");
        const input=JSON.parse(failed.input_json??"{}");
        const context=input.reworkContext;
        if(context?.sourceScriptGenerationStageRunId!=="997192f2-21d1-441f-843d-5648cb7eb056"||
            context?.sourceResearchValidationStageRunId!=="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5")
            throw new Error("qr_evidence_recovery_retry_lineage_mismatch");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research' AND attempt>5").get(QR_STALE_DISCOVERY_JOB_ID))
            throw new Error("qr_evidence_recovery_retry_already_consumed");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID))
            throw new Error("qr_evidence_recovery_retry_active_stage");
        if(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID)||
            db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(QR_STALE_DISCOVERY_JOB_ID))
            throw new Error("qr_evidence_recovery_retry_active_research_operation");
        const validation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'")
            .get("97d4332d-83bd-470e-b0d9-cfbf6a2a79a5",QR_STALE_DISCOVERY_JOB_ID) as any;
        if(validation?.status!=="completed"||!validation.output_json)throw new Error("qr_evidence_recovery_original_validation_missing");
        const validationOutput=JSON.parse(validation.output_json);
        if(validationOutput.validation?.passed!==true||validationOutput.scriptEvidence?.claims?.length!==2||
            validationOutput.scriptEvidence.claims.some((claim:any)=>!["68fec69a-c1cb-4e42-b62b-82eee35461c7","1d4b2f90-b1b8-4c75-87fb-c91e6657a417"].includes(claim.claimId)))
            throw new Error("qr_evidence_recovery_original_validation_invalid");
        const source=db.prepare("SELECT status,content_text,content_sha256 FROM research_sources WHERE id=? AND job_id=?")
            .get("422a2a0b-5167-4217-9d4a-acb157c7d204",QR_STALE_DISCOVERY_JOB_ID) as any;
        if(source?.status!=="fetched"||!source.content_text||source.content_sha256!=="51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36"||
            createHash("sha256").update(source.content_text,"utf8").digest("hex")!==source.content_sha256)
            throw new Error("qr_evidence_recovery_denso_source_invalid");
        const rejectionRows=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").all(QR_STALE_DISCOVERY_JOB_ID) as {payload_json:string}[];
        if(!rejectionRows.some(row=>{try{const payload=JSON.parse(row.payload_json);return payload.reviewId==="e041e29a-52ed-4b27-bbe4-6e45b4e75d02"&&payload.decision==="reject_ambiguous";}catch{return false;}}))
            throw new Error("qr_evidence_recovery_human_rejection_missing");
        const topicApproval=db.prepare(`SELECT 1 FROM approvals a JOIN stage_runs s ON s.id=a.stage_run_id AND s.job_id=a.job_id
            WHERE a.job_id=? AND a.stage='topic_approval' AND a.status='approved' AND s.status='completed'`).get(QR_STALE_DISCOVERY_JOB_ID);
        if(!topicApproval)throw new Error("qr_evidence_recovery_topic_approval_missing");
        const scripts=db.prepare("SELECT attempt,status FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(QR_STALE_DISCOVERY_JOB_ID) as Array<{attempt:number;status:string}>;
        if(scripts.length!==7||scripts.some((run,index)=>run.attempt!==index+1||!["failed","blocked"].includes(run.status))||
            db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>7").get(QR_STALE_DISCOVERY_JOB_ID))
            throw new Error("qr_evidence_recovery_script_history_changed");
        if(db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(QR_STALE_DISCOVERY_JOB_ID))
            throw new Error("qr_evidence_recovery_script_approval_exists");
        const started=db.prepare("SELECT id FROM events WHERE job_id=? AND type='research_discovery_abandoned' AND payload_json LIKE ?")
            .get(QR_STALE_DISCOVERY_JOB_ID,`%${QR_STALE_DISCOVERY_ID}%`);
        if(!started)throw new Error("qr_evidence_recovery_disposition_audit_missing");
        const updated=retryCurrentStage(db,QR_STALE_DISCOVERY_JOB_ID,"research",failed.id);
        const next=db.prepare("SELECT id,attempt,status FROM stage_runs WHERE job_id=? AND stage='research' ORDER BY attempt DESC LIMIT 1")
            .get(QR_STALE_DISCOVERY_JOB_ID) as {id:string;attempt:number;status:string};
        if(next.attempt!==6||next.status!=="running"||updated.status!=="running"||updated.current_stage!=="research")
            throw new Error("qr_evidence_recovery_retry_creation_failed");
        appendResearchEvent(db,QR_STALE_DISCOVERY_JOB_ID,"qr_targeted_research_retry_started",{
            previousResearchStageRunId:failed.id,newResearchStageRunId:next.id,attempt:next.attempt,
            staleDiscoveryRunId:QR_STALE_DISCOVERY_ID,sourceScriptGenerationStageRunId:context.sourceScriptGenerationStageRunId,
            sourceResearchValidationStageRunId:context.sourceResearchValidationStageRunId,sourceFetch:false,discoveryNetworkRequests:0,
            durableInvocationLimit:20,totalLedgerLimit:128,
        });
        return {stageRunId:next.id,attempt:next.attempt};
    });
    return tx.immediate();
}

export type OrphanedResearchDiscoveryRecovery = {
    disposition: "interrupted" | "already_interrupted";
    jobId: string;
    stageRunId: string;
    discoveryRunId: string;
    unresolvedQueryIds: string[];
    requestAccounting: "unknown";
};

export type ResearchDiscoveryRecoveryInspection = {
    eligible: boolean;
    reasons: string[];
    jobId: string;
    jobStatus: string;
    currentStage: string | null;
    discovery: null | {
        id: string;
        stageRunId: string | null;
        status: string;
        createdAt: string;
        finishedAt: string | null;
        maintenanceDisposition: string | null;
        reasonCode: string | null;
        unresolvedQueryIds: string[];
        requestAccounting: "unknown" | null;
    };
};

/** Read-only eligibility snapshot for the Operator UI. The mutation repeats
 * every check transactionally; this snapshot is presentation, never authority. */
export function inspectResearchDiscoveryRecovery(db:Database.Database,jobId:string):ResearchDiscoveryRecoveryInspection {
    const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(jobId) as {status:string;current_stage:string|null}|undefined;
    if(!job)throw new Error("research_job_not_found");
    const active=(db.prepare(`SELECT id,job_id,research_stage_run_id,status,result_json,created_at,finished_at
        FROM research_discovery_runs WHERE job_id=? AND status='running' ORDER BY rowid DESC LIMIT 1`).get(jobId) as any)
        ?? db.prepare(`SELECT id,job_id,research_stage_run_id,status,result_json,created_at,finished_at
            FROM research_discovery_runs WHERE job_id=? ORDER BY rowid DESC LIMIT 1`).get(jobId) as any;
    const reasons:string[]=[];
    let result:any=null;
    if(active?.result_json){try{result=JSON.parse(active.result_json);}catch{/* malformed diagnostic data stays unavailable */}}
    const alreadyInterrupted=active?.status==="failed"&&result?.maintenanceDisposition==="interrupted"&&result?.reasonCode==="orphaned_worker_absent";
    if(!active)reasons.push("discovery_run_not_found");
    else if(alreadyInterrupted)reasons.push("already_interrupted");
    else {
        if(active.status!=="running"||active.result_json!==null||active.finished_at!==null)reasons.push("discovery_not_active");
        if(!active.research_stage_run_id||job.status!=="running"||job.current_stage!=="research")reasons.push("job_not_active_at_research");
        const age=db.prepare("SELECT (julianday(CURRENT_TIMESTAMP)-julianday(?))*24*60 AS minutes").get(active.created_at) as {minutes:number|null};
        if(age.minutes===null||age.minutes<60)reasons.push("discovery_not_stale");
        const stages=db.prepare("SELECT id,output_json,error FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").all(jobId) as any[];
        if(stages.length!==1||stages[0]?.id!==active.research_stage_run_id||stages[0]?.output_json!==null||stages[0]?.error!==null)reasons.push("research_stage_not_recoverable");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research' AND rowid>(SELECT rowid FROM stage_runs WHERE id=? AND job_id=?)").get(jobId,active.research_stage_run_id,jobId))reasons.push("newer_research_stage_exists");
        const activeRuns=db.prepare("SELECT id FROM research_discovery_runs WHERE job_id=? AND status='running'").all(jobId) as {id:string}[];
        if(activeRuns.length!==1||activeRuns[0]?.id!==active.id)reasons.push("conflicting_active_discovery");
        if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(jobId))reasons.push("active_verification_exists");
        const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
        if(tables.has("operator_executions")&&db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND status IN ('queued','executing') LIMIT 1").get(jobId))reasons.push("active_operator_execution");
        if(tables.has("operator_orchestrations")&&db.prepare("SELECT 1 FROM operator_orchestrations WHERE job_id=? AND status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted') LIMIT 1").get(jobId))reasons.push("active_orchestration");
        if(db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='research_discovery_completed' AND payload_json LIKE ? LIMIT 1").get(jobId,`%${active.id}%`))reasons.push("completion_event_exists");
    }
    const recovery=alreadyInterrupted?result:null;
    return {eligible:reasons.length===0,reasons,jobId,jobStatus:job.status,currentStage:job.current_stage,
        discovery:active?{id:active.id,stageRunId:active.research_stage_run_id??null,status:active.status,createdAt:active.created_at,
            finishedAt:active.finished_at??null,maintenanceDisposition:recovery?.maintenanceDisposition??null,reasonCode:recovery?.reasonCode??null,
            unresolvedQueryIds:Array.isArray(recovery?.unresolvedQueryIds)?recovery.unresolvedQueryIds:[],
            requestAccounting:recovery?.requestAccounting?.status==="unknown"?"unknown":null}:null};
}

/**
 * Reconciles only a stale, still-running discovery child after an authenticated
 * operator confirms that its worker is absent. It does not change the active
 * stage, retry discovery, or infer provider admission/transport totals.
 */
export function interruptOrphanedResearchDiscovery(db:Database.Database,input:{
    jobId:string;stageRunId:string;discoveryRunId:string;expectedCreatedAt:string;
    confirmedNoActiveWorker:true;operator:{id:string;username:string;role:string};
}):OrphanedResearchDiscoveryRecovery {
    if(!input.jobId||!input.stageRunId||!input.discoveryRunId||!input.expectedCreatedAt||
        input.confirmedNoActiveWorker!==true||input.operator.role!=="admin"||!input.operator.id||!input.operator.username)
        throw new Error("research_discovery_recovery_authorization_or_binding_invalid");
    const tx=db.transaction(()=>{
        const run=db.prepare(`SELECT id,job_id,research_stage_run_id,status,result_json,created_at,finished_at
            FROM research_discovery_runs WHERE id=? AND job_id=?`).get(input.discoveryRunId,input.jobId) as any;
        if(!run)throw new Error("research_discovery_run_not_found_for_job");
        if(run.status==="failed"&&run.finished_at&&run.result_json){
            let result:any;try{result=JSON.parse(run.result_json);}catch{throw new Error("research_discovery_terminal_record_invalid");}
            if(result?.maintenanceDisposition==="interrupted"&&result?.reasonCode==="orphaned_worker_absent"&&
                run.research_stage_run_id===input.stageRunId){
                const audit=db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='research_discovery_interrupted' AND payload_json LIKE ?")
                    .get(input.jobId,`%${input.discoveryRunId}%`);
                if(!audit)throw new Error("research_discovery_interruption_audit_missing");
                return {disposition:"already_interrupted" as const,jobId:input.jobId,stageRunId:input.stageRunId,
                    discoveryRunId:input.discoveryRunId,unresolvedQueryIds:Array.isArray(result.unresolvedQueryIds)?result.unresolvedQueryIds:[],requestAccounting:"unknown" as const};
            }
            throw new Error("research_discovery_run_is_already_terminal");
        }
        if(run.status!=="running"||run.result_json!==null||run.finished_at!==null||
            run.research_stage_run_id!==input.stageRunId||run.created_at!==input.expectedCreatedAt)
            throw new Error("research_discovery_run_state_or_binding_changed");
        const age=db.prepare("SELECT (julianday(CURRENT_TIMESTAMP)-julianday(?))*24*60 AS minutes").get(run.created_at) as {minutes:number|null};
        if(age.minutes===null||age.minutes<60)throw new Error("research_discovery_run_not_stale");
        const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(input.jobId) as any;
        if(job?.status!=="running"||job.current_stage!=="research")throw new Error("research_job_not_active_at_research");
        const activeStages=db.prepare("SELECT id,output_json,error FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'")
            .all(input.jobId) as any[];
        if(activeStages.length!==1||activeStages[0]!.id!==input.stageRunId||activeStages[0]!.output_json!==null||activeStages[0]!.error!==null)
            throw new Error("research_stage_binding_not_recoverable");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research' AND rowid>(SELECT rowid FROM stage_runs WHERE id=? AND job_id=?)")
            .get(input.jobId,input.stageRunId,input.jobId))throw new Error("newer_research_stage_exists");
        const activeDiscoveries=db.prepare("SELECT id FROM research_discovery_runs WHERE job_id=? AND status='running'").all(input.jobId) as {id:string}[];
        if(activeDiscoveries.length!==1||activeDiscoveries[0]!.id!==input.discoveryRunId)
            throw new Error("conflicting_active_research_discovery_exists");
        if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(input.jobId))
            throw new Error("active_research_verification_exists");
        const tables=new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
        if(tables.has("operator_executions")&&db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND status IN ('queued','executing') LIMIT 1").get(input.jobId))
            throw new Error("active_operator_execution_owns_job");
        if(tables.has("operator_orchestrations")&&db.prepare("SELECT 1 FROM operator_orchestrations WHERE job_id=? AND status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted') LIMIT 1").get(input.jobId))
            throw new Error("active_operator_orchestration_owns_job");
        if(db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='research_discovery_completed' AND payload_json LIKE ? LIMIT 1")
            .get(input.jobId,`%${input.discoveryRunId}%`))throw new Error("completed_research_discovery_event_exists");
        const queryIds=(db.prepare("SELECT id FROM research_queries WHERE research_run_id=? ORDER BY created_at,id").all(input.discoveryRunId) as {id:string}[]).map(row=>row.id);
        const eventRows=db.prepare("SELECT type,payload_json FROM events WHERE job_id=? AND payload_json LIKE ? ORDER BY id")
            .all(input.jobId,`%${input.discoveryRunId}%`) as {type:string;payload_json:string}[];
        const failedQueryIds=new Set<string>();
        const startedQueryIds=new Set<string>();
        for(const row of eventRows){try{const payload=JSON.parse(row.payload_json);if(payload.runId!==input.discoveryRunId||typeof payload.queryId!=="string")continue;
            if(row.type==="research_discovery_query_started")startedQueryIds.add(payload.queryId);
            if(row.type==="research_discovery_query_failed")failedQueryIds.add(payload.queryId);
        }catch{/* malformed unrelated audit payloads do not become accounting evidence */}}
        // There is no per-query success event, so a started query without an
        // explicit failure is deliberately recorded as outcome-unknown.
        const unresolvedQueryIds=[...startedQueryIds].filter(id=>!failedQueryIds.has(id)).sort();
        const partial={queryRows:queryIds.length,candidateRows:(db.prepare("SELECT COUNT(*) n FROM research_discovery_candidates WHERE research_run_id=?").get(input.discoveryRunId) as {n:number}).n,
            actionRows:(db.prepare("SELECT COUNT(*) n FROM research_discovery_actions WHERE research_run_id=?").get(input.discoveryRunId) as {n:number}).n,
            completedRoundRows:(db.prepare("SELECT COUNT(*) n FROM research_discovery_rounds WHERE research_run_id=?").get(input.discoveryRunId) as {n:number}).n};
        const observedAt=new Date().toISOString();
        const recovery={maintenanceDisposition:"interrupted",reasonCode:"orphaned_worker_absent",jobId:input.jobId,
            researchStageRunId:input.stageRunId,discoveryRunId:input.discoveryRunId,operatorId:input.operator.id,
            operatorUsername:input.operator.username,observedAt,staleAgeMinutes:Math.floor(age.minutes),
            workerPresence:"operator_confirmed_absent_and_no_database_execution_lease",partial,
            failedQueryIds:[...failedQueryIds].sort(),unresolvedQueryIds,
            requestAccounting:{status:"unknown",admittedRequests:null,successfulTransports:null,failedTransports:null,unresolvedAdmissions:null}};
        const update=db.prepare(`UPDATE research_discovery_runs SET status='failed',result_json=?,finished_at=CURRENT_TIMESTAMP
            WHERE id=? AND job_id=? AND research_stage_run_id=? AND status='running' AND result_json IS NULL AND finished_at IS NULL AND created_at=?`)
            .run(JSON.stringify(recovery),input.discoveryRunId,input.jobId,input.stageRunId,input.expectedCreatedAt);
        if(update.changes!==1)throw new Error("research_discovery_recovery_concurrent_state_change");
        db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(input.jobId,"research_discovery_interrupted",JSON.stringify({
            action:"research_discovery_interrupted",actor:"operator",tool:"operator",risk_class:"low",result:"interrupted",
            operatorId:input.operator.id,operatorUsername:input.operator.username,stageRunId:input.stageRunId,discoveryRunId:input.discoveryRunId,
            reasonCode:recovery.reasonCode,workerPresence:recovery.workerPresence,observedAt,partial,failedQueryIds:recovery.failedQueryIds,
            unresolvedQueryIds,requestAccounting:recovery.requestAccounting,stageAdvanced:false,researchInvoked:false}));
        return {disposition:"interrupted" as const,jobId:input.jobId,stageRunId:input.stageRunId,
            discoveryRunId:input.discoveryRunId,unresolvedQueryIds,requestAccounting:"unknown" as const};
    });
    return tx.immediate();
}
