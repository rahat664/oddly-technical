import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { OperatorLlmAdmissionContext, OperatorLlmRequestOutcome } from "../core/operator-llm-admission-context.js";
import { hasOperatorExecutionLlmLedgerSchema } from "./operator-execution-schema.js";

export interface OperatorAssetPlanningLedgerBinding {
  jobId: string;
  stageRunId: string;
  executionId: string;
  requestLimit: number;
}

export function createOperatorAssetPlanningLedger(db: Database.Database, binding: OperatorAssetPlanningLedgerBinding): void {
  if (!hasOperatorExecutionLlmLedgerSchema(db)) throw new Error("operator_llm_ledger_schema_unavailable");
  if (!Number.isInteger(binding.requestLimit) || binding.requestLimit < 1 || binding.requestLimit > 16)
    throw new Error("operator_llm_request_limit_invalid");
  const execution = db.prepare(`SELECT id,job_id,stage_run_id,stage,status FROM operator_executions WHERE id=?`).get(binding.executionId) as
    {id:string;job_id:string;stage_run_id:string;stage:string;status:string}|undefined;
  if (!execution || execution.job_id !== binding.jobId || execution.stage_run_id !== binding.stageRunId || execution.stage !== "asset_planning" || execution.status !== "queued")
    throw new Error("operator_llm_ledger_execution_binding_invalid");
  db.prepare(`INSERT INTO operator_execution_llm_ledgers(execution_id,job_id,stage_run_id,stage,request_limit)
    VALUES(?,?,?,'asset_planning',?)`).run(binding.executionId,binding.jobId,binding.stageRunId,binding.requestLimit);
}

export class OperatorAssetPlanningLlmLedger implements OperatorLlmAdmissionContext {
  readonly jobId: string;
  readonly stageRunId: string;
  readonly executionId: string;
  readonly requestLimit: number;

  constructor(private readonly db: Database.Database, binding: OperatorAssetPlanningLedgerBinding) {
    this.jobId = binding.jobId;
    this.stageRunId = binding.stageRunId;
    this.executionId = binding.executionId;
    this.requestLimit = binding.requestLimit;
    this.assertCurrentOwner();
    const row = db.prepare(`SELECT request_limit FROM operator_execution_llm_ledgers
      WHERE execution_id=? AND job_id=? AND stage_run_id=? AND stage='asset_planning'`).get(this.executionId,this.jobId,this.stageRunId) as {request_limit:number}|undefined;
    if (!row || row.request_limit !== this.requestLimit) throw new Error("operator_llm_ledger_binding_or_limit_mismatch");
  }

  private assertCurrentOwner(): void {
    const row = this.db.prepare(`SELECT e.status AS execution_status,e.worker_pid,e.job_id,e.stage_run_id,e.stage,
        j.status AS job_status,j.current_stage,s.status AS stage_status
      FROM operator_executions e
      JOIN jobs j ON j.id=e.job_id
      JOIN stage_runs s ON s.id=e.stage_run_id AND s.job_id=e.job_id
      WHERE e.id=?`).get(this.executionId) as {execution_status:string;worker_pid:number|null;job_id:string;stage_run_id:string;stage:string;job_status:string;current_stage:string|null;stage_status:string}|undefined;
    if (!row || row.job_id !== this.jobId || row.stage_run_id !== this.stageRunId || row.stage !== "asset_planning" ||
        row.execution_status !== "executing" || row.worker_pid !== process.pid || row.job_status !== "running" ||
        row.current_stage !== "asset_planning" || row.stage_status !== "running")
      throw new Error("operator_llm_ledger_execution_owner_invalid");
  }

  admit(input: {operation:"llm_inference";provider:string;model:string}): string {
    if (!input.provider.trim() || !input.model.trim()) throw new Error("operator_llm_provider_identity_invalid");
    const requestId = randomUUID();
    const reserve = this.db.transaction(() => {
      this.assertCurrentOwner();
      const ledger = this.db.prepare(`SELECT request_limit FROM operator_execution_llm_ledgers
        WHERE execution_id=? AND job_id=? AND stage_run_id=? AND stage='asset_planning'`).get(this.executionId,this.jobId,this.stageRunId) as {request_limit:number}|undefined;
      if (!ledger || ledger.request_limit !== this.requestLimit) throw new Error("operator_llm_ledger_binding_or_limit_mismatch");
      const sequence = (this.db.prepare(`SELECT COALESCE(MAX(request_sequence),0)+1 AS next FROM operator_execution_llm_requests WHERE execution_id=?`).get(this.executionId) as {next:number}).next;
      const admitted = (this.db.prepare(`SELECT COUNT(*) AS n FROM operator_execution_llm_requests WHERE execution_id=? AND status!='denied'`).get(this.executionId) as {n:number}).n;
      if (admitted >= this.requestLimit) {
        this.db.prepare(`INSERT INTO operator_execution_llm_requests(request_id,execution_id,job_id,stage_run_id,request_sequence,operation,provider,model,status,failure_code)
          VALUES(?,?,?,?,?,'llm_inference',?,?,'denied','request_budget_exhausted')`).run(requestId,this.executionId,this.jobId,this.stageRunId,sequence,input.provider,input.model);
        return false;
      }
      this.db.prepare(`INSERT INTO operator_execution_llm_requests(request_id,execution_id,job_id,stage_run_id,request_sequence,operation,provider,model,status)
        VALUES(?,?,?,?,?,'llm_inference',?,?,'admitted')`).run(requestId,this.executionId,this.jobId,this.stageRunId,sequence,input.provider,input.model);
      return true;
    });
    let admitted: boolean;
    try { admitted = reserve.immediate() as boolean; }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("operator_llm_")) throw error;
      throw new Error("operator_llm_admission_persistence_failed");
    }
    if (!admitted) throw new Error("operator_llm_request_budget_exhausted");
    return requestId;
  }

  finish(requestId: string, outcome: OperatorLlmRequestOutcome, failureCode?: string): void {
    this.assertCurrentOwner();
    const code = failureCode?.toLowerCase().replace(/[^a-z0-9_-]/gu, "").slice(0,64) ?? null;
    const result = this.db.prepare(`UPDATE operator_execution_llm_requests SET status=?,failure_code=?,finished_at=CURRENT_TIMESTAMP
      WHERE request_id=? AND execution_id=? AND job_id=? AND stage_run_id=? AND status='admitted'`).run(
        outcome,code,requestId,this.executionId,this.jobId,this.stageRunId);
    if (result.changes !== 1) throw new Error("operator_llm_request_outcome_update_failed");
  }
}

export function operatorAssetPlanningLedgerSnapshot(db: Database.Database, stageRunId: string): {
  executionId:string;jobId:string;requestLimit:number;admitted:number;succeeded:number;failed:number;interrupted:number;unresolved:number;denied:number;
}|undefined {
  if (!hasOperatorExecutionLlmLedgerSchema(db)) return undefined;
  return db.prepare(`SELECT l.execution_id AS executionId,l.job_id AS jobId,l.request_limit AS requestLimit,
      SUM(CASE WHEN r.request_id IS NOT NULL AND r.status!='denied' THEN 1 ELSE 0 END) AS admitted,
      SUM(CASE WHEN r.status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
      SUM(CASE WHEN r.status='failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN r.status='interrupted' THEN 1 ELSE 0 END) AS interrupted,
      SUM(CASE WHEN r.status='admitted' THEN 1 ELSE 0 END) AS unresolved,
      SUM(CASE WHEN r.status='denied' THEN 1 ELSE 0 END) AS denied
    FROM operator_execution_llm_ledgers l LEFT JOIN operator_execution_llm_requests r ON r.execution_id=l.execution_id
    WHERE l.stage_run_id=? GROUP BY l.execution_id,l.job_id,l.request_limit`).get(stageRunId) as any;
}
