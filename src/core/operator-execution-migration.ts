import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import Sqlite from "better-sqlite3";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";
import { hasOperatorExecutionLlmLedgerSchema, hasOperatorExecutionSchema, hasOperatorOrchestrationSchema, initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { PipelineStageSchema, type PipelineStage } from "./pipeline-stage.js";

export const OPERATOR_EXECUTION_MIGRATION_CONFIRMATION = "MIGRATE OPERATOR EXECUTION SCHEMA";
export const OPERATOR_EXECUTION_MIGRATION_TYPES = [
  "operator_execution_schema_migration_authorized",
  "operator_execution_schema_migration_started",
  "operator_execution_schema_migration_succeeded",
  "operator_execution_schema_migration_failed",
] as const;

export type PreparedExecutionMigration = {
  changeId: string;
  databasePath: string;
  baselineBackupPath: string;
  baselineBackupSha256: string;
  verifiedBackupPath: string;
  verifiedBackupSha256: string;
  dataFingerprint: string;
  createdAt: string;
  jobId: string;
  stageRunId: string;
  targetStage: PipelineStage;
  targetAttempt: number;
};

const sha256File = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const q = (value: string) => `"${value.replaceAll('"', '""')}"`;

function tables(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
}

/** Fingerprints durable application rows; session and this workflow's own audit rows are intentionally volatile. */
export function operatorMigrationDataFingerprint(db: Database.Database): string {
  const chunks: string[] = [];
  for (const table of tables(db)) {
    if (table === "operator_sessions") continue;
    const rows = db.prepare(`SELECT * FROM ${q(table)}${table === "events" ? " WHERE type NOT LIKE 'operator_execution_schema_migration_%'" : ""} ORDER BY rowid`).all();
    chunks.push(JSON.stringify([table, rows], (_key, value) => Buffer.isBuffer(value) ? { $buffer: value.toString("base64") } : value));
  }
  return hash(chunks.join("\n"));
}

function verifySnapshot(db: Database.Database): void {
  if (db.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("operator_migration_backup_integrity_failed");
  if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("operator_migration_backup_foreign_key_check_failed");
}

function verifyTargetState(db: Database.Database, jobId: string, stageRunId: string, targetStage: PipelineStage, targetAttempt: number): void {
  const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(jobId) as { status: string; current_stage: string } | undefined;
  const stage = db.prepare("SELECT job_id,stage,status,attempt,output_json FROM stage_runs WHERE id=?").get(stageRunId) as { job_id: string; stage: string; status: string; attempt: number; output_json: string | null } | undefined;
  if (!job || job.status !== "running" || job.current_stage !== targetStage || !stage || stage.job_id !== jobId || stage.stage !== targetStage || stage.status !== "running" || stage.attempt !== targetAttempt || stage.output_json !== null) {
    throw new Error("operator_migration_target_attempt_changed");
  }
  const executionTableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get();
  if (executionTableExists && db.prepare("SELECT 1 FROM operator_executions WHERE stage_run_id=? AND status IN ('queued','executing')").get(stageRunId)) {
    throw new Error("operator_migration_target_execution_active");
  }
}

export async function prepareOperatorExecutionMigration(input: {
  db: Database.Database;
  databasePath: string;
  baselineBackupPath: string;
  backupDirectory: string;
  jobId: string;
  stageRunId: string;
  expectedStage?: PipelineStage;
  expectedAttempt?: number;
  now?: () => Date;
}): Promise<PreparedExecutionMigration> {
  const databasePath = path.resolve(input.databasePath);
  const baselineBackupPath = path.resolve(input.baselineBackupPath);
  const targetStage = PipelineStageSchema.parse(input.expectedStage ?? "asset_planning");
  const targetAttempt = input.expectedAttempt ?? 3;
  if (!Number.isSafeInteger(targetAttempt) || targetAttempt < 1) throw new Error("operator_migration_target_attempt_invalid");
  if (!fs.existsSync(baselineBackupPath)) throw new Error("operator_migration_baseline_backup_missing");
  const baseline = new Sqlite(baselineBackupPath, { readonly: true, fileMustExist: true });
  try {
    verifySnapshot(baseline);
    verifyTargetState(input.db, input.jobId, input.stageRunId, targetStage, targetAttempt);
    const baselineFingerprint = operatorMigrationDataFingerprint(baseline);
    const currentFingerprint = operatorMigrationDataFingerprint(input.db);
    if (baselineFingerprint !== currentFingerprint) throw new Error("operator_migration_database_changed_since_baseline_backup");
  } finally { baseline.close(); }

  const changeId = crypto.randomUUID();
  const verifiedBackupPath = path.resolve(input.backupDirectory, `harness-before-operator-execution-${changeId}.db`);
  fs.mkdirSync(path.dirname(verifiedBackupPath), { recursive: true });
  await input.db.backup(verifiedBackupPath);
  const backup = new Sqlite(verifiedBackupPath, { readonly: true, fileMustExist: true });
  try {
    verifySnapshot(backup);
    if (operatorMigrationDataFingerprint(backup) !== operatorMigrationDataFingerprint(input.db)) throw new Error("operator_migration_backup_snapshot_mismatch");
    verifyTargetState(backup, input.jobId, input.stageRunId, targetStage, targetAttempt);
  } finally { backup.close(); }
  return {
    changeId, databasePath, baselineBackupPath, baselineBackupSha256: sha256File(baselineBackupPath),
    verifiedBackupPath, verifiedBackupSha256: sha256File(verifiedBackupPath),
    dataFingerprint: operatorMigrationDataFingerprint(input.db), createdAt: (input.now?.() ?? new Date()).toISOString(),
    jobId: input.jobId, stageRunId: input.stageRunId, targetStage, targetAttempt,
  };
}

function appendMigrationEvent(db: Database.Database, type: typeof OPERATOR_EXECUTION_MIGRATION_TYPES[number], payload: Record<string, unknown>): number {
  return Number(db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(NULL,?,?)").run(type, JSON.stringify(payload)).lastInsertRowid);
}

function installAuditImmutability(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS operator_execution_migration_audit_no_update BEFORE UPDATE ON events
    WHEN OLD.type LIKE 'operator_execution_schema_migration_%'
    BEGIN SELECT RAISE(ABORT,'operator execution migration audit is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS operator_execution_migration_audit_no_delete BEFORE DELETE ON events
    WHEN OLD.type LIKE 'operator_execution_schema_migration_%'
    BEGIN SELECT RAISE(ABORT,'operator execution migration audit is immutable'); END;
  `);
}

export async function executeAuditedOperatorExecutionMigration(input: {
  db: Database.Database;
  operator: OperatorPrincipal;
  prepared: PreparedExecutionMigration;
  confirmation: string;
  migrate?: (db: Database.Database) => { schemaSha256: string };
  now?: () => Date;
}): Promise<{ changeId: string; actor: OperatorPrincipal; authorizedAt: string; startedAt: string; completedAt: string; schemaSha256: string }> {
  assertActiveOperator(input.db, input.operator);
  if (input.confirmation !== OPERATOR_EXECUTION_MIGRATION_CONFIRMATION) throw new Error("operator_migration_confirmation_mismatch");
  if (sha256File(input.prepared.baselineBackupPath) !== input.prepared.baselineBackupSha256 ||
      sha256File(input.prepared.verifiedBackupPath) !== input.prepared.verifiedBackupSha256) throw new Error("operator_migration_backup_changed_after_confirmation");
  if (operatorMigrationDataFingerprint(input.db) !== input.prepared.dataFingerprint) throw new Error("operator_migration_database_changed_after_confirmation");
  const actor = { id: input.operator.id, username: input.operator.username, role: "admin" as const };
  const base = {
    action: "operator_execution_schema_migration", actor: "operator", operatorId: actor.id, operatorUsername: actor.username,
    changeId: input.prepared.changeId, purpose: "Install additive Operator execution, orchestration, and durable LLM admission schema",
    databasePath: input.prepared.databasePath, baselineBackupPath: input.prepared.baselineBackupPath,
    baselineBackupSha256: input.prepared.baselineBackupSha256, verifiedBackupPath: input.prepared.verifiedBackupPath,
    verifiedBackupSha256: input.prepared.verifiedBackupSha256, jobId: input.prepared.jobId, stageRunId: input.prepared.stageRunId,
    targetStage: input.prepared.targetStage, targetAttempt: input.prepared.targetAttempt,
  };
  const authorizedAt = (input.now?.() ?? new Date()).toISOString();
  input.db.pragma("synchronous = FULL");
  const auditStart = input.db.transaction(() => {
    installAuditImmutability(input.db);
    appendMigrationEvent(input.db, OPERATOR_EXECUTION_MIGRATION_TYPES[0], { ...base, status: "AUTHORIZED", timestamp: authorizedAt });
    const startedAt = (input.now?.() ?? new Date()).toISOString();
    appendMigrationEvent(input.db, OPERATOR_EXECUTION_MIGRATION_TYPES[1], { ...base, status: "STARTED", timestamp: startedAt });
    return startedAt;
  });
  const startedAt = auditStart.immediate();
  try {
    const migrate = input.migrate ?? runOperatorExecutionSchemaMigration;
    let result!: { schemaSha256: string };
    let completedAt = "";
    const transaction = input.db.transaction(() => {
      if (operatorMigrationDataFingerprint(input.db) !== input.prepared.dataFingerprint) throw new Error("operator_migration_database_changed_before_schema_transaction");
      verifyTargetState(input.db, input.prepared.jobId, input.prepared.stageRunId, input.prepared.targetStage, input.prepared.targetAttempt);
      result = migrate(input.db);
      if (!hasOperatorExecutionSchema(input.db) || !hasOperatorOrchestrationSchema(input.db) || !hasOperatorExecutionLlmLedgerSchema(input.db)) throw new Error("operator_migration_schema_verification_failed");
      verifySnapshot(input.db);
      completedAt = (input.now?.() ?? new Date()).toISOString();
      verifyTargetState(input.db, input.prepared.jobId, input.prepared.stageRunId, input.prepared.targetStage, input.prepared.targetAttempt);
      appendMigrationEvent(input.db, OPERATOR_EXECUTION_MIGRATION_TYPES[2], { ...base, status: "SUCCEEDED", timestamp: completedAt, schemaSha256: result.schemaSha256, integrity: "ok", foreignKeyViolations: 0 });
    });
    transaction.immediate();
    return { changeId: input.prepared.changeId, actor, authorizedAt, startedAt, completedAt, schemaSha256: result.schemaSha256 };
  } catch (error) {
    const failedAt = (input.now?.() ?? new Date()).toISOString();
    try {
      input.db.transaction(() => appendMigrationEvent(input.db, OPERATOR_EXECUTION_MIGRATION_TYPES[3], {
        ...base, status: "FAILED", timestamp: failedAt,
        error: error instanceof Error ? error.message.slice(0, 500) : "unknown_migration_failure",
      })).immediate();
    } catch { /* durable STARTED event remains truthful if failure recording is unavailable */ }
    throw error;
  }
}

export function runOperatorExecutionSchemaMigration(db: Database.Database): { schemaSha256: string } {
  initializeOperatorExecutionSchema(db);
  if (!hasOperatorExecutionSchema(db) || !hasOperatorOrchestrationSchema(db) || !hasOperatorExecutionLlmLedgerSchema(db)) throw new Error("operator_execution_migration_schema_incomplete");
  const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name LIKE 'operator_execution%' OR name LIKE 'operator_orchestration%' ORDER BY type,name").all();
  return { schemaSha256: hash(JSON.stringify(schema)) };
}
