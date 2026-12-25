import crypto from "node:crypto";
import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import Database from "better-sqlite3";
import { stdin, stdout } from "node:process";
import { getDatabasePath } from "../db/database.js";
import { hasOperatorExecutionLlmLedgerSchema, hasOperatorExecutionSchema, hasOperatorOrchestrationSchema } from "../db/operator-execution-schema.js";
import { hasOperatorAuthSchema, createOperatorSession, resolveOperatorSession, revokeOperatorSession, assertActiveOperator } from "../operator/api/auth.js";
import { resolvePhase6BIsolatedDatabase } from "../core/isolated-phase6b-path.js";
import { executeAuditedOperatorExecutionMigration, OPERATOR_EXECUTION_MIGRATION_CONFIRMATION, prepareOperatorExecutionMigration } from "../core/operator-execution-migration.js";

const JOB_ID = "d1b77e91-e878-4d2c-ae41-289e940105b9";
const STAGE_RUN_ID = "7c998d77-d87b-4293-bb52-19d35a74c035";
const TARGET_STAGE = "research" as const;
const TARGET_ATTEMPT = 2;

async function requireIsolatedApiStopped(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: 4311 });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("isolated_operator_api_state_unknown_stop_it_gracefully_before_migration")); }, 1000);
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); reject(new Error("isolated_operator_api_must_be_stopped_gracefully_before_migration")); });
    socket.once("error", error => { clearTimeout(timer); if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") resolve(); else reject(new Error("isolated_operator_api_state_unknown_stop_it_gracefully_before_migration")); });
  });
}

async function readHidden(label: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("Isolated audited migration requires an interactive local terminal");
  stdout.write(label); stdin.setEncoding("utf8"); stdin.setRawMode(true); stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => { stdin.off("data", onData); stdin.setRawMode(false); stdout.write("\n"); error ? reject(error) : resolve(value); };
    const onData = (chunk: string) => { for (const character of chunk) { if (character === "\u0003") { finish(new Error("Authentication cancelled")); return; } if (character === "\r" || character === "\n") { finish(); return; } if (character === "\u007f" || character === "\b") value = value.slice(0, -1); else if (character >= " " && value.length < 1024) value += character; } };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Run this audited migration in an interactive local terminal");
  const repositoryRoot = path.resolve(process.cwd());
  const expectedPath = path.join(repositoryRoot, "data", "phase-runs", "phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7", "harness.sqlite");
  const databasePath = resolvePhase6BIsolatedDatabase(getDatabasePath(), repositoryRoot);
  if (databasePath !== expectedPath || !fs.existsSync(databasePath)) throw new Error("isolated_execution_migration_database_binding_mismatch");
  await requireIsolatedApiStopped();

  const db = new Database(databasePath);
  db.pragma("foreign_keys = ON"); db.pragma("busy_timeout = 5000");
  let token: string | undefined;
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    const foreignKeys = db.pragma("foreign_key_check") as unknown[];
    if (integrity !== "ok" || foreignKeys.length) throw new Error("isolated_execution_migration_database_integrity_failed");
    if (!hasOperatorAuthSchema(db)) throw new Error("isolated administrator authentication schema is unavailable; no migration was made");
    const target = db.prepare("SELECT j.status,j.current_stage,s.stage,s.status AS stage_status,s.attempt,s.output_json FROM jobs j JOIN stage_runs s ON s.job_id=j.id WHERE j.id=? AND s.id=?").get(JOB_ID, STAGE_RUN_ID) as {status:string;current_stage:string;stage:string;stage_status:string;attempt:number;output_json:string|null}|undefined;
    if (!target || target.status !== "running" || target.current_stage !== TARGET_STAGE || target.stage !== TARGET_STAGE || target.stage_status !== "running" || target.attempt !== TARGET_ATTEMPT || target.output_json !== null) throw new Error("isolated_execution_migration_target_attempt_changed");
    if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running' AND id!=?").get(JOB_ID, STAGE_RUN_ID)) throw new Error("isolated_execution_migration_unexpected_active_stage");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get() && db.prepare("SELECT 1 FROM operator_executions WHERE status IN ('queued','executing')").get()) throw new Error("isolated_execution_migration_active_execution_exists");
    if (hasOperatorExecutionSchema(db) && hasOperatorOrchestrationSchema(db) && hasOperatorExecutionLlmLedgerSchema(db)) { console.log("Isolated Operator execution schema is already ready; no migration run."); return; }

    const backupDirectory = path.join(path.dirname(databasePath), "operator-execution-backups");
    fs.mkdirSync(backupDirectory, { recursive: true });
    const baselineBackupPath = path.join(backupDirectory, `before-isolated-execution-${crypto.randomUUID()}.sqlite`);
    await db.backup(baselineBackupPath);
    const backup = new Database(baselineBackupPath, { readonly: true, fileMustExist: true });
    try {
      if (backup.pragma("integrity_check", { simple: true }) !== "ok" || (backup.pragma("foreign_key_check") as unknown[]).length) throw new Error("isolated_execution_baseline_backup_verification_failed");
      const backupTarget = backup.prepare("SELECT j.status,j.current_stage,s.stage,s.status AS stage_status,s.attempt,s.output_json FROM jobs j JOIN stage_runs s ON s.job_id=j.id WHERE j.id=? AND s.id=?").get(JOB_ID, STAGE_RUN_ID) as typeof target;
      if (JSON.stringify(backupTarget) !== JSON.stringify(target)) throw new Error("isolated_execution_baseline_target_mismatch");
    } finally { backup.close(); }
    const baselineSha256 = crypto.createHash("sha256").update(fs.readFileSync(baselineBackupPath)).digest("hex");

    const usernamePrompt = readline.createInterface({ input: stdin, output: stdout });
    let username: string;
    try { username = await usernamePrompt.question("Isolated local administrator username: "); } finally { usernamePrompt.close(); }
    const password = await readHidden("Isolated administrator password (hidden): ");
    const session = await createOperatorSession(db, username, password, "127.0.0.1");
    if (!session) throw new Error("Isolated administrator authentication failed; no migration was made");
    token = session.token;
    const principal = resolveOperatorSession(db, token);
    if (!principal) throw new Error("Isolated authenticated session could not be verified; no migration was made");
    assertActiveOperator(db, principal);

    const prepared = await prepareOperatorExecutionMigration({
      db, databasePath, baselineBackupPath, backupDirectory,
      jobId: JOB_ID, stageRunId: STAGE_RUN_ID, expectedStage: TARGET_STAGE, expectedAttempt: TARGET_ATTEMPT,
    });
    console.log(`Authenticated isolated administrator: ${principal.username} (${principal.id})`);
    console.log(`Isolated database: ${prepared.databasePath}`);
    console.log(`Target: ${prepared.jobId} / ${prepared.stageRunId} (${prepared.targetStage}, attempt ${prepared.targetAttempt})`);
    console.log(`Baseline SQLite backup: ${baselineBackupPath}`);
    console.log(`Baseline SHA-256: ${baselineSha256}`);
    console.log(`Verified pre-migration backup: ${prepared.verifiedBackupPath}`);
    console.log(`Verified backup SHA-256: ${prepared.verifiedBackupSha256}`);
    console.log(`Change ID: ${prepared.changeId}`);
    console.log("Scope: additive Operator execution, orchestration, and bounded LLM-ledger schema only. No stage dispatch or configuration enablement.");
    const confirmPrompt = readline.createInterface({ input: stdin, output: stdout });
    let confirmation: string;
    try { confirmation = await confirmPrompt.question(`Type exactly \"${OPERATOR_EXECUTION_MIGRATION_CONFIRMATION}\" to authorize and apply: `); } finally { confirmPrompt.close(); }
    const result = await executeAuditedOperatorExecutionMigration({ db, operator: principal, prepared, confirmation });
    console.log(`Migration SUCCEEDED. Audit/change ID ${result.changeId}; schema SHA-256 ${result.schemaSha256}.`);
    console.log("No stage was dispatched; service execution settings were not changed.");
  } finally {
    if (token) revokeOperatorSession(db, token);
    db.close();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Isolated audited Operator migration failed"); process.exitCode = 1; });
