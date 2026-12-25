import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

export const HOOK_DIAGNOSTIC_MAX_ADMISSIONS = 12;
export interface HookDiagnosticBinding {
  diagnosticId: string;
  phaseAttemptId: string;
  jobId: string;
  validationStageRunId: string;
  validationOutputSha256: string;
}

const context = new AsyncLocalStorage<HookDiagnosticLedger>();

export class HookDiagnosticBudgetExceeded extends Error {
  constructor() { super("hook_diagnostic_http_admission_limit_exceeded"); }
}

export class HookDiagnosticLedger {
  readonly db: Database.Database;
  readonly binding: HookDiagnosticBinding;
  constructor(db: Database.Database, binding: HookDiagnosticBinding) {
    this.db = db;
    this.binding = binding;
    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = FULL");
    db.pragma("busy_timeout = 5000");
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE IF NOT EXISTS diagnostic_operation (
        diagnostic_id TEXT PRIMARY KEY,
        phase_attempt_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        validation_stage_run_id TEXT NOT NULL,
        validation_output_sha256 TEXT NOT NULL,
        max_admissions INTEGER NOT NULL CHECK(max_admissions = 12),
        status TEXT NOT NULL CHECK(status IN ('ready','running','completed','failed','interrupted')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_admission (
        admission_id TEXT PRIMARY KEY,
        diagnostic_id TEXT NOT NULL REFERENCES diagnostic_operation(diagnostic_id),
        ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 12),
        method TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        admitted_at TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('admitted','succeeded','failed','interrupted')),
        outcome_detail TEXT,
        UNIQUE(diagnostic_id, ordinal)
      );
    `);
    const existing = db.prepare("SELECT * FROM diagnostic_operation WHERE diagnostic_id=?").get(binding.diagnosticId) as any;
    if (existing) {
      if (existing.phase_attempt_id !== binding.phaseAttemptId || existing.job_id !== binding.jobId ||
          existing.validation_stage_run_id !== binding.validationStageRunId || existing.validation_output_sha256 !== binding.validationOutputSha256 || existing.max_admissions !== HOOK_DIAGNOSTIC_MAX_ADMISSIONS)
        throw new Error("hook_diagnostic_binding_mismatch");
    } else {
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO diagnostic_operation(diagnostic_id,phase_attempt_id,job_id,validation_stage_run_id,validation_output_sha256,max_admissions,status,created_at,updated_at) VALUES(?,?,?,?,?,12,'ready',?,?)`)
        .run(binding.diagnosticId,binding.phaseAttemptId,binding.jobId,binding.validationStageRunId,binding.validationOutputSha256,now,now);
    }
  }
  admit(input: { method: string; endpoint: string; provider: string; model: string }): string {
    const tx = this.db.transaction(() => {
      const op = this.db.prepare("SELECT status FROM diagnostic_operation WHERE diagnostic_id=?").get(this.binding.diagnosticId) as any;
      if (!op || !["ready","running"].includes(op.status)) throw new Error("hook_diagnostic_not_active");
      const count = (this.db.prepare("SELECT count(*) AS n FROM provider_admission WHERE diagnostic_id=?").get(this.binding.diagnosticId) as any).n as number;
      if (count >= HOOK_DIAGNOSTIC_MAX_ADMISSIONS) throw new HookDiagnosticBudgetExceeded();
      const id = randomUUID();
      this.db.prepare(`INSERT INTO provider_admission(admission_id,diagnostic_id,ordinal,method,endpoint,provider,model,admitted_at,outcome) VALUES(?,?,?,?,?,?,?,?, 'admitted')`)
        .run(id,this.binding.diagnosticId,count+1,input.method,input.endpoint,input.provider,input.model,new Date().toISOString());
      this.db.prepare("UPDATE diagnostic_operation SET status='running',updated_at=? WHERE diagnostic_id=?").run(new Date().toISOString(),this.binding.diagnosticId);
      return id;
    });
    return tx.immediate();
  }
  finish(id: string, outcome: "succeeded"|"failed"|"interrupted", detail?: string): void {
    const changed = this.db.prepare("UPDATE provider_admission SET outcome=?,outcome_detail=? WHERE admission_id=? AND diagnostic_id=? AND outcome='admitted'")
      .run(outcome,detail?.slice(0,500) ?? null,id,this.binding.diagnosticId).changes;
    if (changed !== 1) throw new Error("hook_diagnostic_admission_not_pending");
    this.db.prepare("UPDATE diagnostic_operation SET updated_at=? WHERE diagnostic_id=?").run(new Date().toISOString(),this.binding.diagnosticId);
  }
  finalize(status: "completed"|"failed"|"interrupted"): void {
    const pending=(this.db.prepare("SELECT count(*) AS n FROM provider_admission WHERE diagnostic_id=? AND outcome='admitted'").get(this.binding.diagnosticId) as any).n as number;
    if (pending) throw new Error("hook_diagnostic_has_unresolved_provider_admissions");
    const result=this.db.prepare("UPDATE diagnostic_operation SET status=?,updated_at=? WHERE diagnostic_id=? AND status IN ('ready','running')")
      .run(status,new Date().toISOString(),this.binding.diagnosticId);
    if (result.changes !== 1) throw new Error("hook_diagnostic_already_finalized");
  }
  summary() {
    const admissions=this.db.prepare("SELECT admission_id,ordinal,method,endpoint,provider,model,admitted_at,outcome,outcome_detail FROM provider_admission WHERE diagnostic_id=? ORDER BY ordinal").all(this.binding.diagnosticId);
    const operation=this.db.prepare("SELECT * FROM diagnostic_operation WHERE diagnostic_id=?").get(this.binding.diagnosticId);
    return { operation, admissions };
  }
}

export function currentHookDiagnosticLedger(): HookDiagnosticLedger | undefined { return context.getStore(); }
export function withHookDiagnosticLedger<T>(ledger: HookDiagnosticLedger, action: () => T): T {
  if (context.getStore()) throw new Error("nested_hook_diagnostic_context");
  return context.run(ledger, action);
}
