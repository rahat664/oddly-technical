import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { stdin, stdout } from "node:process";
import { getDatabasePath } from "../db/database.js";
import { assertSqliteIntegrity } from "../db/integrity.js";
import { hasOperatorAuthSchema, createOperatorSession, resolveOperatorSession, revokeOperatorSession, assertActiveOperator } from "../operator/api/auth.js";
import { hasAutonomousProductionSchema, initializeAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { hasAutonomousResearchSourceRuntimeSchema, initializeAutonomousResearchSourceRuntimeSchema } from "../db/autonomous-research-source-runtime-schema.js";
import { hasAutonomousEditorialProgressionSchema } from "../db/autonomous-editorial-schema.js";
import { resolvePhase6BIsolatedDatabase } from "../core/isolated-phase6b-path.js";
import { verifyIsolatedPhase6BTarget } from "../core/isolated-phase6b-migration.js";

const CONFIRM = "MIGRATE ISOLATED RESEARCH SOURCE POLICY RUNTIME";
const TARGET_JOB = "d1b77e91-e878-4d2c-ae41-289e940105b9";
const TARGET_TOPIC = "Why Airplane Windows Have a Tiny Hole";
const sha = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

async function hidden(label: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("Audited isolated migration requires an interactive local terminal");
  stdout.write(label); stdin.setEncoding("utf8"); stdin.setRawMode(true); stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => { stdin.off("data", onData); stdin.setRawMode(false); stdout.write("\n"); error ? reject(error) : resolve(value); };
    const onData = (chunk: string) => { for (const c of chunk) { if (c === "\u0003") { finish(new Error("Authentication cancelled")); return; } if (c === "\r" || c === "\n") { finish(); return; } if (c === "\u007f" || c === "\b") value = value.slice(0, -1); else if (c >= " " && value.length < 1024) value += c; } };
    stdin.on("data", onData);
  });
}

async function main() {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Isolated schema migration must run in an interactive local terminal");
  const repositoryRoot = process.cwd();
  const databasePath = resolvePhase6BIsolatedDatabase(getDatabasePath(), repositoryRoot);
  if (!fs.existsSync(databasePath)) throw new Error("Isolated phase-6B database does not exist");
  const runDirectory = path.dirname(databasePath);
  if (path.resolve(runDirectory) !== path.resolve(repositoryRoot, "data", "phase-runs", path.basename(runDirectory))) throw new Error("isolated_phase6b_run_directory_invalid");

  const db = new Database(databasePath);
  db.pragma("foreign_keys=ON"); db.pragma("busy_timeout=5000");
  let authToken: string | undefined;
  try {
    verifyIsolatedPhase6BTarget(db);
    if (!hasOperatorAuthSchema(db)) throw new Error("Initialize the isolated local administrator first with HARNESS_DATABASE_PATH=<isolated-db> pnpm operator:auth:bootstrap");
    assertSqliteIntegrity(db, "isolated_phase6b_pre_migration");
    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("isolated_phase6b_pre_migration_foreign_keys_failed");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get()) {
      const active=(db.prepare("SELECT count(*) AS n FROM operator_executions WHERE status IN('queued','executing')").get() as {n:number}).n;
      if (active) throw new Error("isolated_phase6b_active_operator_execution");
    }
    const rl=readline.createInterface({input:stdin,output:stdout}); let username:string;
    try { username=(await rl.question("Isolated local administrator username: ")).trim(); } finally { rl.close(); }
    const password=await hidden("Isolated local administrator password (hidden): ");
    const session=await createOperatorSession(db,username,password,"127.0.0.1");
    if (!session) throw new Error("Isolated administrator authentication failed");
    authToken=session.token;
    const actor=resolveOperatorSession(db,authToken);
    if (!actor || actor.role!=="admin") throw new Error("Isolated administrator could not be verified");
    assertActiveOperator(db,actor);
    revokeOperatorSession(db,authToken); authToken=undefined;

    if (hasAutonomousProductionSchema(db) && hasAutonomousEditorialProgressionSchema(db) && hasAutonomousResearchSourceRuntimeSchema(db)) {
      console.log("Isolated autonomous schema is already ready; no changes made.");
      return;
    }
    const integrityBefore=db.pragma("integrity_check") as Array<{integrity_check:string}>;
    if (integrityBefore.length!==1 || integrityBefore[0]?.integrity_check!=="ok") throw new Error("isolated_phase6b_pre_migration_integrity_failed");
    const before={jobs:(db.prepare("SELECT count(*) n FROM jobs").get() as {n:number}).n,approvals:(db.prepare("SELECT count(*) n FROM approvals").get() as {n:number}).n,events:(db.prepare("SELECT count(*) n FROM events").get() as {n:number}).n};
    const backupDirectory=path.join(runDirectory,"backups"); fs.mkdirSync(backupDirectory,{recursive:true});
    const backupPath=path.join(backupDirectory,`before-autonomous-schema-${new Date().toISOString().replace(/[:.]/gu,"-")}-${crypto.randomUUID()}.sqlite`);
    await db.backup(backupPath);
    const backup=new Database(backupPath,{readonly:true,fileMustExist:true});
    try {
      assertSqliteIntegrity(backup,"isolated_phase6b_backup");
      if ((backup.pragma("foreign_key_check") as unknown[]).length) throw new Error("isolated_phase6b_backup_foreign_keys_failed");
      const after={jobs:(backup.prepare("SELECT count(*) n FROM jobs").get() as {n:number}).n,approvals:(backup.prepare("SELECT count(*) n FROM approvals").get() as {n:number}).n,events:(backup.prepare("SELECT count(*) n FROM events").get() as {n:number}).n};
      if (JSON.stringify(before)!==JSON.stringify(after)) throw new Error("isolated_phase6b_backup_snapshot_mismatch");
    } finally { backup.close(); }
    const backupSha=sha(backupPath),schemaFiles=["autonomous-production-schema.ts","autonomous-editorial-schema.ts","autonomous-research-source-runtime-schema.ts"].map(name=>path.resolve(repositoryRoot,"src","db",name)),schemaSha=crypto.createHash("sha256").update(schemaFiles.map(file=>`${path.basename(file)}:${sha(file)}`).join("\n")).digest("hex"),migrationId=crypto.randomUUID();
    console.log(`Isolated database: ${databasePath}`);
    console.log(`Target job: ${TARGET_JOB} (pending topic approval preserved)`);
    console.log(`Verified backup: ${backupPath}`);
    console.log(`Backup SHA-256: ${backupSha}`);
    console.log("Scope: add the separate research-source runtime pointer in this isolated database only. An already-active approved source policy is adopted once without changing its definition or approval. No policy is created, approved, or newly activated. Machine editorial progression, scheduling, and publication remain OFF.");
    const confirm=readline.createInterface({input:stdin,output:stdout}); let answer:string;
    try { answer=await confirm.question(`Type exactly \"${CONFIRM}\" to apply: `); } finally { confirm.close(); }
    if (answer!==CONFIRM) throw new Error("Confirmation did not match; no isolated schema changes applied");

    db.transaction(()=>{
      verifyIsolatedPhase6BTarget(db);
      initializeAutonomousProductionSchema(db);
      initializeAutonomousResearchSourceRuntimeSchema(db);
      if (!hasAutonomousProductionSchema(db)||!hasAutonomousEditorialProgressionSchema(db)||!hasAutonomousResearchSourceRuntimeSchema(db)) throw new Error("isolated_autonomous_schema_verification_failed");
      assertSqliteIntegrity(db,"isolated_phase6b_post_migration");
      const violations=db.pragma("foreign_key_check") as unknown[]; if(violations.length)throw new Error("isolated_phase6b_post_migration_foreign_keys_failed");
      const switches=db.prepare("SELECT enabled,auto_editorial_approval_enabled FROM autonomous_production_config WHERE id='local'").get() as {enabled:number;auto_editorial_approval_enabled:number};
      if(switches.enabled!==0||switches.auto_editorial_approval_enabled!==0)throw new Error("isolated_autonomous_defaults_not_disabled");
      db.prepare("INSERT INTO autonomous_production_migrations(id,status,actor_operator_id,database_path,backup_path,backup_sha256,schema_sha256,integrity,foreign_key_violations,created_at) VALUES(?,'SUCCEEDED',?,?,?,?,?,'ok',0,?)").run(migrationId,actor.id,databasePath,backupPath,backupSha,schemaSha,new Date().toISOString());
      db.prepare("INSERT INTO autonomous_production_audit(id,event_type,actor_kind,actor_id,payload_json,created_at) VALUES(?, 'isolated_schema_migration_succeeded','operator',?,?,?)").run(crypto.randomUUID(),actor.id,JSON.stringify({migrationId,backupSha256:backupSha,schemaSha256:schemaSha,schedulerEnabled:false,automaticEditorialApprovalEnabled:false,providerPublicationEnabled:false,targetJobId:TARGET_JOB}),new Date().toISOString());
    }).immediate();
    console.log(`Isolated schema migration SUCCEEDED (${migrationId}). No topic decision or source policy decision was made.`);
  } finally { if(authToken)revokeOperatorSession(db,authToken); db.close(); }
}

main().catch(error=>{console.error(error instanceof Error?error.message:"Isolated autonomous schema migration failed");process.exitCode=1;});
