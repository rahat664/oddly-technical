import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { isApprovalStage, PipelineStageSchema, type PipelineStage } from "../../core/pipeline-stage.js";
import { advancePipelineStage } from "../../db/stages.js";
import { decideAndAdvanceMachineEditorialStage } from "../../core/autonomous-editorial-progression.js";
import { isAutonomousEditorialStageActivated } from "../../db/autonomous-editorial-schema.js";
import { getJobById } from "../../db/jobs.js";
import { StageExecutionManager, getExecution, type ExecutionRecord } from "./stage-execution.js";

export const ORCHESTRATION_LIMITS = Object.freeze({ maxTransitions: 13, maxRuntimeMs: 4 * 60 * 60 * 1000, maxConsecutiveFailures: 3, pollIntervalMs: 100 });
export type OrchestrationLimits = { maxTransitions:number; maxRuntimeMs:number; maxConsecutiveFailures:number; pollIntervalMs:number };
export type OrchestrationStatus = "running" | "waiting_approval" | "blocked_prerequisite" | "paused_failure" | "paused_operator" | "interrupted" | "completed";
export type OrchestrationRecord = { id:string; jobId:string; status:OrchestrationStatus; currentStage:string|null; currentStageRunId:string|null; lastExecutionId:string|null; pauseReason:string|null; pauseRequested:boolean; transitions:number; consecutiveFailures:number; error:string|null; startedAt:string; updatedAt:string; finishedAt:string|null };
type Row = { id:string; job_id:string; status:OrchestrationStatus; current_stage:string|null; current_stage_run_id:string|null; last_execution_id:string|null; pause_reason:string|null; pause_requested:number; transitions:number; consecutive_failures:number; error:string|null; started_at:string; updated_at:string; finished_at:string|null };
const selectRow = "SELECT id,job_id,status,current_stage,current_stage_run_id,last_execution_id,pause_reason,pause_requested,transitions,consecutive_failures,error,started_at,updated_at,finished_at FROM operator_orchestrations";
function record(row:Row):OrchestrationRecord { return {id:row.id,jobId:row.job_id,status:row.status,currentStage:row.current_stage,currentStageRunId:row.current_stage_run_id,lastExecutionId:row.last_execution_id,pauseReason:row.pause_reason,pauseRequested:row.pause_requested===1,transitions:row.transitions,consecutiveFailures:row.consecutive_failures,error:row.error,startedAt:row.started_at,updatedAt:row.updated_at,finishedAt:row.finished_at}; }
function stageRun(db:Database.Database,jobId:string,stage:PipelineStage):{id:string;status:string;output_json:string|null}|undefined { return db.prepare("SELECT id,status,output_json FROM stage_runs WHERE job_id=? AND stage=? AND status IN ('running','failed') ORDER BY rowid DESC LIMIT 1").get(jobId,stage) as any; }
function addEvent(db:Database.Database,jobId:string,type:string,payload:unknown):void { db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(jobId,type,JSON.stringify(payload)); }
function safeError(value:string):string { return value.replace(/\b(api[_-]?key|token|authorization|password|secret)\s*[:=]\s*[^\s,;]+/giu,"$1=[redacted]").replace(/[A-Za-z]:\\(?:[^\s"']+\\?)+/gu,"[local path]").slice(0,1000); }
const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
function utcTimestamp(value:string):number { return Date.parse(/[zZ]|[+-]\d\d:\d\d$/u.test(value)?value:`${value.replace(" ","T")}Z`); }

/** Durable coordinator over StageExecutionManager and the ordinary completion gate. */
export class OrchestrationManager {
  constructor(private readonly db:Database.Database, private readonly executions:StageExecutionManager, private readonly limits:OrchestrationLimits=ORCHESTRATION_LIMITS) {}
  get(id:string):OrchestrationRecord|undefined { const row=this.db.prepare(`${selectRow} WHERE id=?`).get(id) as Row|undefined; return row?record(row):undefined; }
  list(jobId:string):OrchestrationRecord[] { try { return (this.db.prepare(`${selectRow} WHERE job_id=? ORDER BY started_at,id`).all(jobId) as Row[]).map(record); } catch(e) { if(e instanceof Error&&/no such table/i.test(e.message))return []; throw e; } }

  async start(jobId:string, expectedStage:string, expectedRunId:string, confirmed:boolean):Promise<OrchestrationRecord> {
    if(!confirmed)throw new Error("Explicit orchestration confirmation is required");
    const stage=PipelineStageSchema.parse(expectedStage);
    const id=randomUUID();
    const tx=this.db.transaction(()=>{
      const job=getJobById(this.db,jobId);
      if(!job)throw new Error("Job not found");
      if(job.status==="completed"||!job.current_stage||job.current_stage!==stage)throw new Error("Job is not at the expected active stage");
      if(job.status!=="running"&&job.status!=="waiting_approval")throw new Error(`Job status ${job.status} cannot be orchestrated`);
      const run=stageRun(this.db,jobId,stage);
      if(!run||run.id!==expectedRunId||run.status!=="running")throw new Error("Current stage run is stale or is not running");
      if(isApprovalStage(stage)){const approval=this.db.prepare("SELECT status FROM approvals WHERE job_id=? AND stage=? AND stage_run_id=?").get(jobId,stage,expectedRunId) as {status:string}|undefined;if(!approval||approval.status!=="pending")throw new Error("Orchestration can only pause at an exact pending approval");}
      else if(!this.executions.adapter(stage))throw new Error(`Stage is not supported for orchestration: ${stage}`);
      const active=this.db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND status IN ('queued','executing') LIMIT 1").get(jobId);
      if(active)throw new Error("A stage execution is already active for this job");
      this.db.prepare("INSERT INTO operator_orchestrations(id,job_id,status,current_stage,current_stage_run_id,pause_reason,request_json,worker_pid) VALUES(?,?,?,?,?,?,?,?)").run(id,jobId,isApprovalStage(stage)?"waiting_approval":"running",stage,expectedRunId,isApprovalStage(stage)?`Human approval required at ${stage}`:null,JSON.stringify({stage,stageRunId:expectedRunId}),process.pid);
      addEvent(this.db,jobId,"operator_orchestration_started",{orchestrationId:id,stage,stageRunId:expectedRunId});
    });
    tx();
    if(!isApprovalStage(stage))this.launch(id);
    return this.get(id)!;
  }

  async resume(jobId:string,id:string):Promise<OrchestrationRecord> {
    const current=this.get(id);
    if(!current||current.jobId!==jobId)throw new Error("Orchestration not found for this job");
    if(!["waiting_approval","blocked_prerequisite","paused_operator","interrupted","paused_failure"].includes(current.status))throw new Error(`Orchestration cannot resume from ${current.status}`);
    let shouldDrive=true;
    const tx=this.db.transaction(()=>{
      const fresh=this.get(id); if(!fresh||fresh.jobId!==jobId||fresh.status!==current.status)throw new Error("Orchestration changed; refresh and retry");
      const job=getJobById(this.db,jobId); if(!job||job.status==="completed")throw new Error("Completed or missing jobs cannot resume orchestration");
      if(fresh.status==="paused_failure"&&fresh.consecutiveFailures>=this.limits.maxConsecutiveFailures)throw new Error("Orchestration consecutive-failure budget is exhausted");
      if(fresh.status==="waiting_approval"){
        const stage=PipelineStageSchema.parse(fresh.currentStage);
        if(!isApprovalStage(stage)||job.status!=="waiting_approval"||job.current_stage!==stage)throw new Error("Approval pause no longer matches the active job stage");
        const approval=this.db.prepare("SELECT id,status,stage_run_id FROM approvals WHERE job_id=? AND stage=? AND stage_run_id=?").get(jobId,stage,fresh.currentStageRunId) as {id:string;status:string;stage_run_id:string}|undefined;
        if(!approval||approval.stage_run_id!==fresh.currentStageRunId)throw new Error("Exact stage-bound approval is missing");
        if(approval.status==="rejected")throw new Error("Rejected approval cannot resume orchestration");
        if(approval.status!=="approved")throw new Error("Approval must be approved before orchestration can resume");
        if(fresh.transitions>=this.limits.maxTransitions)throw new Error("Orchestration stage-transition limit reached");
        advancePipelineStage(this.db,jobId,stage,fresh.currentStageRunId!);
        this.db.prepare("UPDATE operator_orchestrations SET status='running',pause_reason=NULL,pause_requested=0,current_stage=NULL,current_stage_run_id=NULL,transitions=transitions+1,updated_at=CURRENT_TIMESTAMP,worker_pid=? WHERE id=? AND status='waiting_approval'").run(process.pid,id);
      } else {
        if(fresh.status==="interrupted") shouldDrive=this.reconcileInterrupted(fresh,job);
        if(fresh.status==="paused_failure") {
          if(!job.current_stage||job.status!=="running")throw new Error("Failed orchestration can resume only after an explicit retry or rework creates a running stage");
          const replacement=stageRun(this.db,jobId,PipelineStageSchema.parse(job.current_stage));
          if(!replacement||replacement.id===fresh.currentStageRunId)throw new Error("No explicit retry or rework stage attempt was found");
          this.db.prepare("UPDATE operator_orchestrations SET current_stage=?,current_stage_run_id=?,last_execution_id=NULL WHERE id=?").run(job.current_stage,replacement.id,id);
        }
        if(shouldDrive)this.db.prepare("UPDATE operator_orchestrations SET status='running',pause_reason=NULL,pause_requested=0,updated_at=CURRENT_TIMESTAMP,worker_pid=? WHERE id=? AND status=?").run(process.pid,id,fresh.status);
        else this.db.prepare("UPDATE operator_orchestrations SET status='waiting_approval',pause_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='interrupted'").run(`Human approval required at ${job.current_stage}`,id);
      }
      addEvent(this.db,jobId,"operator_orchestration_resumed",{orchestrationId:id,fromStatus:current.status});
    });
    tx();
    if(shouldDrive)this.launch(id);
    return this.get(id)!;
  }

  pause(jobId:string,id:string):OrchestrationRecord {
    const tx=this.db.transaction(()=>{
      const item=this.get(id); if(!item||item.jobId!==jobId)throw new Error("Orchestration not found for this job");
      if(item.status!=="running")throw new Error(`Orchestration is not executing (status: ${item.status})`);
      this.db.prepare("UPDATE operator_orchestrations SET pause_requested=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(id);
      addEvent(this.db,jobId,"operator_orchestration_pause_requested",{orchestrationId:id,stage:item.currentStage,stageRunId:item.currentStageRunId});
    }); tx(); return this.get(id)!;
  }

  /** Called only during explicitly enabled startup; does not rerun any stage. */
  recoverAfterRestart():void {
    const tx=this.db.transaction(()=>{
      const rows=this.db.prepare("SELECT id,job_id,status,current_stage,current_stage_run_id,worker_pid FROM operator_orchestrations WHERE status IN ('running')").all() as (Pick<Row,"id"|"job_id"|"status"|"current_stage"|"current_stage_run_id"> & {worker_pid:number|null})[];
      for(const row of rows){let alive=false;if(row.worker_pid!==null){try{process.kill(row.worker_pid,0);alive=true;}catch(error){alive=(error as NodeJS.ErrnoException).code==="EPERM";}}if(alive)continue;this.db.prepare("UPDATE operator_orchestrations SET status='interrupted',pause_reason='Process restarted while orchestration was active; explicit reconciliation is required',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(row.id);addEvent(this.db,row.job_id,"operator_orchestration_interrupted",{orchestrationId:row.id,stage:row.current_stage,stageRunId:row.current_stage_run_id});}
    }); tx();
  }

  private reconcileInterrupted(item:OrchestrationRecord,job:ReturnType<typeof getJobById>):boolean {
    if(!job)throw new Error("Job no longer exists");
    if(job.current_stage===null&&job.status==="completed") throw new Error("Pipeline is already complete; refresh orchestration history");
    if(job.status==="running"&&job.current_stage&&isApprovalStage(PipelineStageSchema.parse(job.current_stage))&&isAutonomousEditorialStageActivated(this.db,PipelineStageSchema.parse(job.current_stage))){const stage=PipelineStageSchema.parse(job.current_stage);const run=stageRun(this.db,item.jobId,stage);if(!run||run.status!=="running")throw new Error("Machine editorial stage run is missing during restart recovery");const decision=this.db.prepare("SELECT id,decision FROM autonomous_stage_decisions WHERE job_id=? AND stage=? AND stage_run_id=?").get(item.jobId,stage,run.id) as {id:string;decision:string}|undefined;if(decision?.decision==="held")throw new Error("Machine editorial policy previously held this exact stage; fresh stage evidence and review are required");if(decision?.decision==="approved"){advancePipelineStage(this.db,item.jobId,stage,run.id);this.db.prepare("UPDATE operator_orchestrations SET transitions=transitions+1,current_stage=NULL,current_stage_run_id=NULL WHERE id=?").run(item.id);}else this.db.prepare("UPDATE operator_orchestrations SET current_stage=?,current_stage_run_id=?,last_execution_id=NULL WHERE id=?").run(stage,run.id,item.id);return true;}
    if(job.status==="waiting_approval"&&job.current_stage&&isApprovalStage(PipelineStageSchema.parse(job.current_stage))){const run=stageRun(this.db,item.jobId,PipelineStageSchema.parse(job.current_stage));if(!run)throw new Error("Approval stage run is missing during interrupted-state reconciliation");const approval=this.db.prepare("SELECT status FROM approvals WHERE job_id=? AND stage=? AND stage_run_id=?").get(item.jobId,job.current_stage,run.id) as {status:string}|undefined;if(!approval)throw new Error("Exact approval is missing during interrupted-state reconciliation");if(approval.status==="pending"){this.db.prepare("UPDATE operator_orchestrations SET current_stage=?,current_stage_run_id=?,pause_reason=?,last_execution_id=NULL WHERE id=?").run(job.current_stage,run.id,`Human approval required at ${job.current_stage}`,item.id);return false;}if(approval.status==="rejected")throw new Error("Approval was rejected while orchestration was interrupted");advancePipelineStage(this.db,item.jobId,PipelineStageSchema.parse(job.current_stage),run.id);this.db.prepare("UPDATE operator_orchestrations SET transitions=transitions+1,current_stage=NULL,current_stage_run_id=NULL WHERE id=?").run(item.id);return true;}
    if(job.current_stage!==item.currentStage||job.status!=="running")throw new Error("Interrupted orchestration does not match current pipeline state; operator reconciliation is required");
    const run=this.db.prepare("SELECT id,status,output_json FROM stage_runs WHERE id=? AND job_id=?").get(item.currentStageRunId, item.jobId) as {id:string;status:string;output_json:string|null}|undefined;
    if(!run||run.status!=="running"||!run.output_json)throw new Error("Interrupted work has no authoritative persisted output; create a new attempt through the existing recovery workflow before resuming");
    // The ordinary completion gate is the only authority for recovering a persisted result.
    advancePipelineStage(this.db,item.jobId,PipelineStageSchema.parse(item.currentStage),item.currentStageRunId!);
    this.db.prepare("UPDATE operator_orchestrations SET transitions=transitions+1,current_stage=NULL,current_stage_run_id=NULL WHERE id=?").run(item.id);
    return true;
  }

  private async drive(id:string):Promise<void> {
    const started=utcTimestamp(this.get(id)?.startedAt ?? new Date().toISOString());
    while(true){
      const item=this.get(id); if(!item||item.status!=="running")return;
      const job=getJobById(this.db,item.jobId); if(!job){this.pauseState(item,"paused_failure","Job disappeared during orchestration");return;}
      if(job.status==="completed") { this.finish(item,"completed","Pipeline completed"); return; }
      if(Date.now()-started>this.limits.maxRuntimeMs){this.pauseState(item,"paused_failure","Orchestration runtime limit reached");return;}
      if(item.transitions>=this.limits.maxTransitions){this.pauseState(item,"paused_failure","Orchestration stage-transition limit reached");return;}
      if(item.pauseRequested){this.pauseState(item,"paused_operator","Paused at a safe stage boundary by operator request");return;}
      if(!job.current_stage){this.pauseState(item,"paused_failure","Job has no active stage");return;}
      const stage=PipelineStageSchema.parse(job.current_stage);
      const run=stageRun(this.db,item.jobId,stage);
      if(!run||run.status!=="running") { this.pauseState({...item,currentStage:stage,currentStageRunId:run?.id??null},"paused_failure","The current stage run is not active; no execution was started");return; }
      this.updateCurrent(item.id,stage,run.id);
      if(isApprovalStage(stage)) {
        if(isAutonomousEditorialStageActivated(this.db,stage)){
          try{const outcome=decideAndAdvanceMachineEditorialStage(this.db,item.jobId,run.id);if(outcome.decision!=="approved"){this.pauseState({...item,currentStage:stage,currentStageRunId:run.id},"blocked_prerequisite",`Machine editorial policy held this item: ${outcome.reason}`);return;}this.db.prepare("UPDATE operator_orchestrations SET transitions=transitions+1,updated_at=CURRENT_TIMESTAMP,current_stage=NULL,current_stage_run_id=NULL WHERE id=? AND status='running'").run(id);continue;}catch(error){this.pauseState({...item,currentStage:stage,currentStageRunId:run.id},"blocked_prerequisite",safeError(error instanceof Error?error.message:"Machine editorial decision failed"));return;}
        }
        this.pauseState({...item,currentStage:stage,currentStageRunId:run.id},"waiting_approval",`Human approval required at ${stage}`); return;
      }
      const preflight=await this.executions.preflight(item.jobId,stage,run.id);
      const afterPreflight=this.get(id);if(afterPreflight?.pauseRequested){this.pauseState({...afterPreflight,currentStage:stage,currentStageRunId:run.id},"paused_operator","Paused at the stage boundary before starting new work");return;}
      if(!preflight.ready){this.pauseState({...item,currentStage:stage,currentStageRunId:run.id},"blocked_prerequisite",preflight.diagnostics.join("; ")||"Stage prerequisites are unavailable");return;}
      let exec:ExecutionRecord|undefined;
      if(item.lastExecutionId)exec=getExecution(this.db,item.lastExecutionId);
      if(exec&&exec.stageRunId===run.id&&exec.status==="succeeded"){
        // A restart may have happened after execution persisted but before generic advancement.
      } else {
        try { exec=await this.executions.start(item.jobId,stage,run.id); this.setExecution(item.id,exec.id,stage,run.id); }
        catch(error){this.pauseState({...item,currentStage:stage,currentStageRunId:run.id},"blocked_prerequisite",safeError(error instanceof Error?error.message:"Stage execution could not be claimed"));return;}
        while(exec.status==="queued"||exec.status==="executing"){
          await delay(this.limits.pollIntervalMs);
          const latest=this.get(id); if(!latest||latest.status!=="running")return;
          exec=getExecution(this.db,exec.id); if(!exec)return;
        }
      }
      if(exec.status!=="succeeded"){
        let domainStatus:string|undefined; try{const stored=this.db.prepare("SELECT result_json FROM operator_executions WHERE id=?").get(exec.id) as {result_json:string|null}|undefined;domainStatus=stored?.result_json?JSON.parse(stored.result_json)?.domainStatus:undefined;}catch{}
        const persistedRun=this.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(run.id) as {output_json:string|null}|undefined; let qaFailed=false; try{qaFailed=stage==="render_qa"&&JSON.parse(persistedRun?.output_json??"null")?.verdict==="fail";}catch{}
        const state:OrchestrationStatus=domainStatus==="blocked"?"blocked_prerequisite":"paused_failure";
        this.pauseState({...item,currentStage:stage,currentStageRunId:run.id},state,qaFailed?"Render QA failed; explicit render rework is required":exec.error??"Stage execution failed"); return;
      }
      const beforeTransitions=item.transitions;
      try { this.db.transaction(()=>{ advancePipelineStage(this.db,item.jobId,stage,run.id); this.db.prepare("UPDATE operator_orchestrations SET transitions=transitions+1,current_stage=NULL,current_stage_run_id=NULL,consecutive_failures=0,pause_reason=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(id); })(); }
      catch(error){this.pauseState({...item,currentStage:stage,currentStageRunId:run.id},"paused_failure",safeError(error instanceof Error?error.message:"Stage completion gate rejected advancement"));return;}
      const fresh=this.get(id)!;
      if(fresh.pauseRequested){const nextJob=getJobById(this.db,item.jobId);if(nextJob?.current_stage){const nextStage=PipelineStageSchema.parse(nextJob.current_stage);const nextRun=stageRun(this.db,item.jobId,nextStage);if(nextRun)this.updateCurrent(id,nextStage,nextRun.id);}this.pauseState(this.get(id)!,"paused_operator","Paused after the completed stage at a safe pipeline boundary");return;}
      if(fresh.transitions<=beforeTransitions){this.pauseState(fresh,"paused_failure","Stage transition was not durably recorded");return;}
    }
  }

  private launch(id:string):void { void this.drive(id).catch(error=>{const item=this.get(id);if(item&&item.status==="running")this.pauseState(item,"paused_failure",safeError(error instanceof Error?error.message:"Unexpected orchestration failure"));}); }

  private updateCurrent(id:string,stage:string,runId:string):void { this.db.prepare("UPDATE operator_orchestrations SET current_stage=?,current_stage_run_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(stage,runId,id); }
  private setExecution(id:string,executionId:string,stage:string,runId:string):void { this.db.prepare("UPDATE operator_orchestrations SET last_execution_id=?,current_stage=?,current_stage_run_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(executionId,stage,runId,id); }
  private pauseState(item:OrchestrationRecord,status:OrchestrationStatus,reason:string):void { const safe=safeError(reason); const tx=this.db.transaction(()=>{const result=this.db.prepare("UPDATE operator_orchestrations SET status=?,pause_reason=?,error=CASE WHEN ?='paused_failure' THEN ? ELSE error END,consecutive_failures=consecutive_failures+CASE WHEN ?='paused_failure' THEN 1 ELSE 0 END,updated_at=CURRENT_TIMESTAMP,finished_at=CASE WHEN ?='completed' THEN CURRENT_TIMESTAMP ELSE finished_at END WHERE id=? AND status IN ('running','interrupted')").run(status,safe,status,safe,status,status,item.id);if(result.changes)addEvent(this.db,item.jobId,"operator_orchestration_paused",{orchestrationId:item.id,status,stage:item.currentStage,stageRunId:item.currentStageRunId,reason:safe});});tx(); }
  private finish(item:OrchestrationRecord,status:OrchestrationStatus,reason:string):void { const safe=safeError(reason);const tx=this.db.transaction(()=>{const changed=this.db.prepare("UPDATE operator_orchestrations SET status=?,pause_reason=?,updated_at=CURRENT_TIMESTAMP,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(status,safe,item.id);if(changed.changes)addEvent(this.db,item.jobId,"operator_orchestration_completed",{orchestrationId:item.id,status,reason:safe});});tx(); }
}
