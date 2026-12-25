import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { stdin, stdout } from "node:process";
import { getDatabasePath } from "../db/database.js";
import { hasOperatorAuthSchema, createOperatorSession, resolveOperatorSession, revokeOperatorSession, assertActiveOperator } from "../operator/api/auth.js";
import { executeAuditedOperatorExecutionMigration, OPERATOR_EXECUTION_MIGRATION_CONFIRMATION, prepareOperatorExecutionMigration } from "../core/operator-execution-migration.js";

const JOB_ID = "8e648c43-2631-478f-b514-c57c3e5249f2";
const STAGE_RUN_ID = "094181b8-1c65-443a-a3fc-e6935619a8c5";

async function readHidden(label: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("Audited schema migration requires an interactive local terminal");
  stdout.write(label); stdin.setEncoding("utf8"); stdin.setRawMode(true); stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => { stdin.off("data", onData); stdin.setRawMode(false); stdout.write("\n"); error ? reject(error) : resolve(value); };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\u0003") { finish(new Error("Authentication cancelled")); return; }
        if (character === "\r" || character === "\n") { finish(); return; }
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else if (character >= " " && value.length < 1024) value += character;
      }
    };
    stdin.on("data", onData);
  });
}

function baselineArgument(argv: string[]): string {
  const index = argv.indexOf("--baseline-backup");
  if (index < 0 || !argv[index + 1]) throw new Error("Supply the verified pre-migration snapshot with --baseline-backup <path>");
  return path.resolve(argv[index + 1]!);
}

async function main(): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Audited schema migration must run in an interactive local terminal");
  const databasePath = getDatabasePath();
  const expectedPath = path.resolve(process.cwd(), "data", "harness.db");
  if (databasePath !== expectedPath) throw new Error(`Unexpected production database path: ${databasePath}`);
  const baselineBackupPath = baselineArgument(process.argv.slice(2));
  if (!fs.existsSync(databasePath)) throw new Error(`Production database not found: ${databasePath}`);
  const db = new Database(databasePath);
  db.pragma("foreign_keys = ON"); db.pragma("busy_timeout = 5000");
  let token: string | undefined;
  try {
    if (!hasOperatorAuthSchema(db)) throw new Error("Local administrator authentication is not initialized; no migration was made");
    const usernamePrompt = readline.createInterface({ input: stdin, output: stdout });
    let username: string;
    try { username = await usernamePrompt.question("Local administrator username: "); } finally { usernamePrompt.close(); }
    const password = await readHidden("Local administrator password (hidden): ");
    const session = await createOperatorSession(db, username, password, "127.0.0.1");
    if (!session) throw new Error("Authentication failed; no migration was made");
    token = session.token;
    const principal = resolveOperatorSession(db, token);
    if (!principal) throw new Error("Authenticated session could not be verified; no migration was made");
    assertActiveOperator(db, principal);

    const prepared = await prepareOperatorExecutionMigration({
      db, databasePath, baselineBackupPath, backupDirectory: path.resolve(process.cwd(), "data", "backups"),
      jobId: JOB_ID, stageRunId: STAGE_RUN_ID,
    });
    console.log(`Authenticated administrator: ${principal.username} (${principal.id})`);
    console.log(`Production database: ${prepared.databasePath}`);
    console.log("Migration scope: additive operator_executions columns/indexes, operator_orchestrations, and immutable asset_planning LLM admission ledgers (16 request maximum per stage run). No execution is enabled or dispatched.");
    console.log(`Target job/stage: ${prepared.jobId} / ${prepared.stageRunId} (Attempt 3; state must remain RUNNING without output)`);
    console.log(`Baseline backup: ${prepared.baselineBackupPath}`);
    console.log(`Baseline SHA-256: ${prepared.baselineBackupSha256}`);
    console.log(`Fresh verified backup: ${prepared.verifiedBackupPath}`);
    console.log(`Fresh backup SHA-256: ${prepared.verifiedBackupSha256}`);
    console.log(`Change identity: ${prepared.changeId}`);
    const confirmPrompt = readline.createInterface({ input: stdin, output: stdout });
    let confirmation: string;
    try { confirmation = await confirmPrompt.question(`Type exactly "${OPERATOR_EXECUTION_MIGRATION_CONFIRMATION}" to authorize and apply: `); } finally { confirmPrompt.close(); }
    const result = await executeAuditedOperatorExecutionMigration({ db, operator: principal, prepared, confirmation });
    console.log(`Migration SUCCEEDED. Change ${result.changeId}; actor ${result.actor.username} (${result.actor.id}); schema SHA-256 ${result.schemaSha256}.`);
    console.log("Execution and orchestration remain disabled; no stage was dispatched.");
  } finally {
    if (token) revokeOperatorSession(db, token);
    db.close();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Audited Operator schema migration failed"); process.exitCode = 1; });
