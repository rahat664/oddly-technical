import type Database from "better-sqlite3";

/** Explicit additive schema setup for operator execution tracking. */
export function initializeOperatorExecutionSchema(db: Database.Database): void {
  const required = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('jobs','stage_runs')").all() as {name:string}[]).map(row=>row.name));
  if (!required.has("jobs") || !required.has("stage_runs")) throw new Error("Initialize the harness database schema before operator execution setup");
  const transaction = db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS operator_executions (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','executing','succeeded','failed','interrupted')),
        started_at TEXT,
        finished_at TEXT,
        error TEXT,
        result_json TEXT,
        worker_pid INTEGER,
        heartbeat_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_operator_executions_job ON operator_executions(job_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_executions_active_stage_run
        ON operator_executions(stage_run_id)
        WHERE status IN ('queued','executing');
      CREATE TABLE IF NOT EXISTS operator_orchestrations (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted','completed')),
        current_stage TEXT,
        current_stage_run_id TEXT REFERENCES stage_runs(id),
        last_execution_id TEXT REFERENCES operator_executions(id),
        pause_reason TEXT,
        pause_requested INTEGER NOT NULL DEFAULT 0 CHECK (pause_requested IN (0,1)),
        transitions INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        request_json TEXT,
        error TEXT,
        worker_pid INTEGER,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_operator_orchestrations_job ON operator_orchestrations(job_id, started_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_orchestrations_one_active_job
        ON operator_orchestrations(job_id)
        WHERE status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted');
    `);
    const columns = new Set((db.prepare("PRAGMA table_info(operator_executions)").all() as {name:string}[]).map(row=>row.name));
    if (!columns.has("worker_pid")) db.exec("ALTER TABLE operator_executions ADD COLUMN worker_pid INTEGER");
    if (!columns.has("heartbeat_at")) db.exec("ALTER TABLE operator_executions ADD COLUMN heartbeat_at TEXT");
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_executions_binding
        ON operator_executions(id,job_id,stage_run_id);
      CREATE TABLE IF NOT EXISTS operator_execution_llm_ledgers (
        execution_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        stage_run_id TEXT NOT NULL UNIQUE,
        stage TEXT NOT NULL CHECK(stage='asset_planning'),
        request_limit INTEGER NOT NULL CHECK(request_limit BETWEEN 1 AND 16),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(execution_id,job_id,stage_run_id),
        FOREIGN KEY(execution_id,job_id,stage_run_id)
          REFERENCES operator_executions(id,job_id,stage_run_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS operator_execution_llm_requests (
        request_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        stage_run_id TEXT NOT NULL,
        request_sequence INTEGER NOT NULL CHECK(request_sequence > 0),
        operation TEXT NOT NULL CHECK(operation='llm_inference'),
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('admitted','succeeded','failed','interrupted','denied')),
        failure_code TEXT,
        admitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at TEXT,
        UNIQUE(execution_id,request_sequence),
        FOREIGN KEY(execution_id,job_id,stage_run_id)
          REFERENCES operator_execution_llm_ledgers(execution_id,job_id,stage_run_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_operator_execution_llm_requests_stage
        ON operator_execution_llm_requests(job_id,stage_run_id,request_sequence);
      CREATE TRIGGER IF NOT EXISTS operator_execution_llm_ledgers_no_update
        BEFORE UPDATE ON operator_execution_llm_ledgers
        BEGIN SELECT RAISE(ABORT,'operator_llm_ledger_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS operator_execution_llm_ledgers_no_delete
        BEFORE DELETE ON operator_execution_llm_ledgers
        BEGIN SELECT RAISE(ABORT,'operator_llm_ledger_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS operator_execution_llm_requests_terminal_only
        BEFORE UPDATE ON operator_execution_llm_requests
        WHEN OLD.status!='admitted' OR NEW.status NOT IN ('succeeded','failed','interrupted') OR
          NEW.request_id!=OLD.request_id OR NEW.execution_id!=OLD.execution_id OR NEW.job_id!=OLD.job_id OR
          NEW.stage_run_id!=OLD.stage_run_id OR NEW.request_sequence!=OLD.request_sequence OR NEW.operation!=OLD.operation OR
          NEW.provider!=OLD.provider OR NEW.model!=OLD.model OR NEW.admitted_at!=OLD.admitted_at
        BEGIN SELECT RAISE(ABORT,'operator_llm_request_history_immutable'); END;
      CREATE TRIGGER IF NOT EXISTS operator_execution_llm_requests_no_delete
        BEFORE DELETE ON operator_execution_llm_requests
        BEGIN SELECT RAISE(ABORT,'operator_llm_request_history_immutable'); END;
    `);
    if (!hasOperatorExecutionLlmLedgerSchema(db)) throw new Error("Operator execution LLM ledger schema is incomplete");
    const issues = db.pragma("foreign_key_check") as unknown[];
    if (issues.length) throw new Error("Operator execution schema foreign-key check failed");
  });
  transaction();
}

export function hasOperatorExecutionLlmLedgerSchema(db: Database.Database): boolean {
  const required: Record<string, string[]> = {
    operator_execution_llm_ledgers: ["execution_id", "job_id", "stage_run_id", "stage", "request_limit", "created_at"],
    operator_execution_llm_requests: ["request_id", "execution_id", "job_id", "stage_run_id", "request_sequence", "operation", "provider", "model", "status", "failure_code", "admitted_at", "finished_at"],
  };
  for (const [table, columns] of Object.entries(required)) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return false;
    const present = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(row => row.name));
    if (columns.some(column => !present.has(column))) return false;
  }
  const indexes = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as {name:string}[]).map(row => row.name));
  const triggers = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(row => row.name));
  return indexes.has("idx_operator_executions_binding") && indexes.has("idx_operator_execution_llm_requests_stage") &&
    triggers.has("operator_execution_llm_ledgers_no_update") && triggers.has("operator_execution_llm_ledgers_no_delete") &&
    triggers.has("operator_execution_llm_requests_terminal_only") && triggers.has("operator_execution_llm_requests_no_delete");
}

export function hasOperatorExecutionSchema(db: Database.Database): boolean {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get();
  if (!table) return false;
  const columns = new Set((db.prepare("PRAGMA table_info(operator_executions)").all() as { name: string }[]).map(row => row.name));
  return ["id", "job_id", "stage_run_id", "stage", "status", "created_at", "started_at", "finished_at", "error", "result_json", "worker_pid", "heartbeat_at"].every(column => columns.has(column));
}

export function hasOperatorOrchestrationSchema(db: Database.Database): boolean {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_orchestrations'").get();
  if (!table) return false;
  const columns = new Set((db.prepare("PRAGMA table_info(operator_orchestrations)").all() as { name: string }[]).map(row => row.name));
  return ["id", "job_id", "status", "current_stage", "current_stage_run_id", "last_execution_id", "pause_reason", "pause_requested", "transitions", "consecutive_failures", "request_json", "error", "worker_pid", "started_at", "updated_at", "finished_at"].every(column => columns.has(column));
}
