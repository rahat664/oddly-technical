import { spawnSync } from "node:child_process";
import type Database from "better-sqlite3";
import { failCurrentStage } from "./stages.js";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";

export type ResearchWorkerInspection={state:"absent"|"present"|"unknown";processIds:number[]};
export type FailedResearchExecutionRecoveryStatus={eligible:boolean;reasons:string[];jobId:string;stageRunId:string;executionId:string;
    jobStatus:string|null;currentStage:string|null;stageStatus:string|null;executionStatus:string|null;executionError:string|null;
    executionFinishedAt:string|null;worker:ResearchWorkerInspection;disposition:"recovered"|null;recoveryEventId:number|null;
    operatorUsername:string|null;recoveredAt:string|null};
export type FailedResearchExecutionRecoveryResult={disposition:"recovered"|"already_recovered";jobId:string;stageRunId:string;executionId:string;recoveryEventId:number};

/** Finds only external research processes carrying this exact job and stage-run binding. */
export function inspectResearchExecutionWorkers(jobId:string,stageRunId:string):ResearchWorkerInspection{
    if(process.platform!=="win32"||!isUuid(jobId)||!isUuid(stageRunId))return{state:"unknown",processIds:[]};
    // CLI workers can carry the exact job ID without carrying a stage-run argument;
    // any research command bound to this job therefore blocks this stage recovery.
    const script=`$ErrorActionPreference='Stop'; $job='${jobId}'; $self=$PID; $pattern='pipeline-research|pipeline:research|research:discover|research-discover|research:recover|research-recover|research:verify|research-verify|run-research-stage|phase-4c4h-research|phase:4c4h:research'; $rows=@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $self -and $_.CommandLine -and $_.CommandLine.Contains($job) -and $_.CommandLine -match $pattern } | Select-Object -ExpandProperty ProcessId); ConvertTo-Json -InputObject @($rows) -Compress`;
    const result=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{encoding:"utf8",windowsHide:true,timeout:5000});
    if(result.error||result.status!==0)return{state:"unknown",processIds:[]};
    try{const parsed=JSON.parse(result.stdout.trim()||"[]") as unknown;const values=Array.isArray(parsed)?parsed:[parsed];if(!values.every(value=>Number.isInteger(Number(value))))return{state:"unknown",processIds:[]};const processIds=values.map(Number);return{state:processIds.length?"present":"absent",processIds};}catch{return{state:"unknown",processIds:[]};}
}
const isUuid=(value:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
function hasTable(db:Database.Database,name:string){return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));}
function recoveryEvent(db:Database.Database,jobId:string,executionId:string){
    for(const row of db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='operator_research_execution_recovered' ORDER BY id DESC").all(jobId) as Array<{id:number;payload_json:string}>){
        try{const payload=JSON.parse(row.payload_json);if(payload.executionId===executionId)return{id:row.id,payload};}catch{/* Invalid audit cannot authorize idempotence. */}
    }
    return undefined;
}

/** Readiness is advisory; the mutation repeats every check under BEGIN IMMEDIATE. */
export function inspectFailedResearchExecutionRecovery(db:Database.Database,input:{jobId:string;stageRunId:string;executionId:string;inspectWorkers?:typeof inspectResearchExecutionWorkers}):FailedResearchExecutionRecoveryStatus{
    const reasons:string[]=[];const worker=(input.inspectWorkers??inspectResearchExecutionWorkers)(input.jobId,input.stageRunId);
    const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(input.jobId) as any;
    const stage=db.prepare("SELECT rowid,id,job_id,stage,status,attempt,output_json,error,finished_at FROM stage_runs WHERE id=? AND job_id=?").get(input.stageRunId,input.jobId) as any;
    const execTable=hasTable(db,"operator_executions");
    const execution=execTable?db.prepare("SELECT id,job_id,stage_run_id,stage,status,error,result_json,finished_at,worker_pid,heartbeat_at FROM operator_executions WHERE id=? AND job_id=? AND stage_run_id=?").get(input.executionId,input.jobId,input.stageRunId) as any:undefined;
    const prior=recoveryEvent(db,input.jobId,input.executionId);
    if(!job)reasons.push("job_not_found");if(!stage)reasons.push("stage_run_binding_missing");if(!execTable)reasons.push("operator_execution_schema_missing");if(execTable&&!execution)reasons.push("execution_binding_missing");
    if(stage&&stage.stage!=="research")reasons.push("stage_is_not_research");
    if(job&&(job.status!=="running"||job.current_stage!=="research"))reasons.push("job_not_running_at_research");
    if(stage&&(stage.status!=="running"||stage.output_json!==null||stage.error!==null||stage.finished_at!==null))reasons.push("research_stage_not_active_without_output");
    if(execution&&(execution.stage!=="research"||execution.status!=="failed"||!execution.finished_at||!String(execution.error??"").trim()))reasons.push("execution_not_terminal_failed");
    if(execution&&execution.worker_pid!==null&&execution.status==="executing")reasons.push("execution_worker_active");
    if(stage){
        const latest=db.prepare("SELECT id,rowid,attempt FROM stage_runs WHERE job_id=? AND stage='research' ORDER BY rowid DESC LIMIT 1").get(input.jobId) as any;
        if(!latest||latest.id!==stage.id||latest.rowid!==stage.rowid||latest.attempt!==stage.attempt)reasons.push("newer_research_attempt_exists");
        const activeStages=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND status='running'").all(input.jobId) as Array<{id:string}>;
        if(activeStages.length!==1||activeStages[0]?.id!==stage.id)reasons.push("conflicting_active_stage_run");
        if(hasTable(db,"artifacts")&&db.prepare("SELECT 1 FROM artifacts WHERE job_id=? AND stage='research' LIMIT 1").get(input.jobId))reasons.push("research_artifact_exists");
        if(db.prepare("SELECT 1 FROM events WHERE job_id=? AND type IN ('research_stage_completed','research_stage_completed_from_verification_recovery') AND (payload_json LIKE ? OR payload_json LIKE ?) LIMIT 1").get(input.jobId,`%${stage.id}%`,`%${input.executionId}%`))reasons.push("research_completion_audit_exists");
    }
    if(execution&&db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND status IN ('queued','executing') LIMIT 1").get(input.jobId))reasons.push("active_operator_execution_exists");
    if(worker.state==="present")reasons.push("research_worker_active");else if(worker.state!=="absent")reasons.push("research_worker_state_unknown");
    if(hasTable(db,"research_discovery_runs")){
        if(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running' LIMIT 1").get(input.jobId))reasons.push("active_discovery_exists");
        if(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status NOT IN ('completed','failed') LIMIT 1").get(input.jobId))reasons.push("discovery_history_not_terminal");
    }else reasons.push("discovery_history_unavailable");
    if(hasTable(db,"research_verification_runs")){
        if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running' LIMIT 1").get(input.jobId))reasons.push("active_verification_exists");
        if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status NOT IN ('completed','failed') LIMIT 1").get(input.jobId))reasons.push("verification_history_not_terminal");
    }else reasons.push("verification_history_unavailable");
    if(hasTable(db,"research_claim_extractions")&&db.prepare("SELECT 1 FROM research_claim_extractions WHERE job_id=? AND status='running' LIMIT 1").get(input.jobId))reasons.push("active_claim_extraction_exists");
    if(hasTable(db,"research_claim_extractions")&&db.prepare("SELECT 1 FROM research_claim_extractions WHERE job_id=? AND status NOT IN ('completed','failed','running') LIMIT 1").get(input.jobId))reasons.push("claim_extraction_history_not_terminal");
    if(hasTable(db,"operator_orchestrations")&&db.prepare("SELECT 1 FROM operator_orchestrations WHERE job_id=? AND status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted') LIMIT 1").get(input.jobId))reasons.push("active_orchestration_exists");
    if(prior){
        const coherent=prior.payload.stageRunId===input.stageRunId&&prior.payload.jobId===input.jobId&&prior.payload.originalExecutionStatus==="failed";
        if(!coherent)reasons.push("recovery_audit_binding_conflict");
        return{eligible:false,reasons:coherent?["already_recovered"]:reasons,jobId:input.jobId,stageRunId:input.stageRunId,executionId:input.executionId,
            jobStatus:job?.status??null,currentStage:job?.current_stage??null,stageStatus:stage?.status??null,executionStatus:execution?.status??null,
            executionError:execution?.error??null,executionFinishedAt:execution?.finished_at??null,worker,disposition:coherent?"recovered":null,recoveryEventId:rowId(prior.id),
            operatorUsername:typeof prior.payload.operatorUsername==="string"?prior.payload.operatorUsername:null,recoveredAt:typeof prior.payload.recoveredAt==="string"?prior.payload.recoveredAt:null};
    }
    return{eligible:reasons.length===0,reasons,jobId:input.jobId,stageRunId:input.stageRunId,executionId:input.executionId,jobStatus:job?.status??null,
        currentStage:job?.current_stage??null,stageStatus:stage?.status??null,executionStatus:execution?.status??null,executionError:execution?.error??null,
        executionFinishedAt:execution?.finished_at??null,worker,disposition:null,recoveryEventId:null,operatorUsername:null,recoveredAt:null};
}
const rowId=(value:number)=>value;

/** Converts only the exact failed-execution/running-Research mismatch into the ordinary failed/retryable state. */
export function recoverFailedResearchExecution(db:Database.Database,input:{jobId:string;stageRunId:string;executionId:string;expectedExecutionFinishedAt:string;
    confirmedNoActiveWorker:true;confirmation:"RECOVER FAILED RESEARCH EXECUTION";operator:OperatorPrincipal;inspectWorkers?:typeof inspectResearchExecutionWorkers;now?:()=>Date}):FailedResearchExecutionRecoveryResult{
    if(!input.confirmedNoActiveWorker||input.confirmation!=="RECOVER FAILED RESEARCH EXECUTION"||!input.expectedExecutionFinishedAt||!isUuid(input.jobId)||!isUuid(input.stageRunId)||!isUuid(input.executionId))throw new Error("research_execution_recovery_confirmation_invalid");
    assertActiveOperator(db,input.operator);const workerCheck=input.inspectWorkers??inspectResearchExecutionWorkers;
    const tx=db.transaction(()=>{
        assertActiveOperator(db,input.operator);
        const current=inspectFailedResearchExecutionRecovery(db,{jobId:input.jobId,stageRunId:input.stageRunId,executionId:input.executionId,inspectWorkers:workerCheck});
        if(current.disposition==="recovered")return{disposition:"already_recovered" as const,jobId:input.jobId,stageRunId:input.stageRunId,executionId:input.executionId,recoveryEventId:current.recoveryEventId!};
        if(!current.eligible)throw new Error(`research_execution_recovery_rejected:${current.reasons.join(",")}`);
        if(current.executionFinishedAt!==input.expectedExecutionFinishedAt)throw new Error("research_execution_recovery_execution_changed");
        const execution=db.prepare("SELECT error FROM operator_executions WHERE id=? AND job_id=? AND stage_run_id=? AND stage='research' AND status='failed'").get(input.executionId,input.jobId,input.stageRunId) as {error:string};
        const failure=String(execution.error).trim();
        const job=failCurrentStage(db,input.jobId,failure);
        const recoveredAt=(input.now??(()=>new Date()))().toISOString();
        const audit=db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(input.jobId,"operator_research_execution_recovered",JSON.stringify({action:"operator_research_execution_recovered",actor:"operator",tool:"operator",risk_class:"low",result:"recovered",jobId:input.jobId,stageRunId:input.stageRunId,executionId:input.executionId,originalExecutionStatus:"failed",failureCode:failure,operatorId:input.operator.id,operatorUsername:input.operator.username,recoveredAt,retryCreated:false,researchExecuted:false,outputFabricated:false,evidenceModified:false,jobStatus:job.status,stageStatus:"failed"}));
        if(!job||job.status!=="failed")throw new Error("research_execution_recovery_job_transition_failed");
        return{disposition:"recovered" as const,jobId:input.jobId,stageRunId:input.stageRunId,executionId:input.executionId,recoveryEventId:Number(audit.lastInsertRowid)};
    });
    return tx.immediate();
}
