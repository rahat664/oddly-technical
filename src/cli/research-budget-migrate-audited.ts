import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { stdin, stdout } from "node:process";
import { getDatabasePath } from "../db/database.js";
import { assertSqliteIntegrity } from "../db/integrity.js";
import { createOperatorSession, hasOperatorAuthSchema, resolveOperatorSession, revokeOperatorSession, assertActiveOperator } from "../operator/api/auth.js";
import { hasResearchStageBudgetLedgerSchema, initializeResearchStageBudgetLedgerSchema } from "../db/research-stage-budget-ledger.js";

const CONFIRM="MIGRATE RESEARCH STAGE BUDGET LEDGER";
const sha=(file:string)=>crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
async function hidden(label:string){if(!stdin.isTTY||typeof stdin.setRawMode!=="function")throw new Error("Audited migration requires an interactive local terminal");stdout.write(label);stdin.setEncoding("utf8");stdin.setRawMode(true);stdin.resume();return new Promise<string>((resolve,reject)=>{let value="";const finish=(error?:Error)=>{stdin.off("data",onData);stdin.setRawMode(false);stdout.write("\n");error?reject(error):resolve(value)};const onData=(chunk:string)=>{for(const c of chunk){if(c==="\u0003"){finish(new Error("Authentication cancelled"));return}if(c==="\r"||c==="\n"){finish();return}if(c==="\u007f"||c==="\b")value=value.slice(0,-1);else if(c>=" "&&value.length<1024)value+=c}};stdin.on("data",onData)})}
async function main(){
 if(!stdin.isTTY||!stdout.isTTY)throw new Error("Research budget migration must run in an interactive local terminal");
 const databasePath=getDatabasePath(),expected=path.resolve(process.cwd(),"data","harness.db");if(databasePath!==expected)throw new Error(`Unexpected production database path: ${databasePath}`);if(!fs.existsSync(databasePath))throw new Error("Production database does not exist");
 const db=new Database(databasePath);db.pragma("foreign_keys=ON");db.pragma("busy_timeout=5000");let token:string|undefined;
 try{
  if(!hasOperatorAuthSchema(db))throw new Error("Local administrator authentication is unavailable");
  const prompt=readline.createInterface({input:stdin,output:stdout});let username:string;try{username=await prompt.question("Local administrator username: ")}finally{prompt.close()}
  const password=await hidden("Local administrator password (hidden): ");const session=await createOperatorSession(db,username,password,"127.0.0.1");if(!session)throw new Error("Authentication failed");token=session.token;
  const actor=resolveOperatorSession(db,token);if(!actor||actor.role!=="admin")throw new Error("Authenticated administrator could not be verified");assertActiveOperator(db,actor);
  assertSqliteIntegrity(db,"research_budget_ledger_pre_migration");const preFk=db.pragma("foreign_key_check") as unknown[];if(preFk.length)throw new Error(`research_budget_pre_migration_foreign_keys_failed:${preFk.length}`);
  if(hasResearchStageBudgetLedgerSchema(db)){console.log("Research stage budget ledger is already installed; no change made.");return}
  const unresolved=(db.prepare(`SELECT id FROM research_discovery_runs WHERE status='running' LIMIT 20`).all() as {id:string}[]);
  if(unresolved.length)throw new Error(`Unfinished historical discovery runs require review before migration: ${unresolved.map(x=>x.id).join(", ")}`);
  const backupDir=path.resolve(process.cwd(),"data","backups");fs.mkdirSync(backupDir,{recursive:true});
  const backupPath=path.join(backupDir,`harness-before-research-budget-${new Date().toISOString().replace(/[:.]/gu,"-")}-${crypto.randomUUID()}.sqlite`);
  await db.backup(backupPath);const backup=new Database(backupPath,{readonly:true,fileMustExist:true});try{assertSqliteIntegrity(backup,"research_budget_backup");if((backup.pragma("foreign_key_check") as unknown[]).length)throw new Error("research_budget_backup_foreign_keys_failed")}finally{backup.close()}
  const schemaPath=path.resolve(process.cwd(),"src","db","research-stage-budget-ledger.ts"),backupSha256=sha(backupPath),schemaSha256=sha(schemaPath),migrationId=crypto.randomUUID();
  console.log(`Administrator: ${actor.username} (${actor.id})`);console.log(`Database: ${databasePath}`);console.log(`Verified backup: ${backupPath}`);console.log(`Backup SHA-256: ${backupSha256}`);console.log(`Schema SHA-256: ${schemaSha256}`);
  console.log("Historical discovery snapshots with exact usage telemetry will be reconciled as charged calls by their recorded research stage-run and operation. Snapshots with missing usage on a still-open, exactly identified stage run will be preserved as unresolved and that stage run quarantined from further budget consumption. Missing identity that could overlap an active stage remains a hard failure. No counters are reset. Current budget policy remains v1 (global 64, source extraction 8). v2 is not created, approved, activated, or applied by this migration.");
  const confirm=readline.createInterface({input:stdin,output:stdout});let answer:string;try{answer=await confirm.question(`Type exactly \"${CONFIRM}\" to apply: `)}finally{confirm.close()};if(answer!==CONFIRM)throw new Error("Confirmation did not match; no migration applied");
  db.transaction(()=>{initializeResearchStageBudgetLedgerSchema(db,actor);if(!hasResearchStageBudgetLedgerSchema(db))throw new Error("research_budget_ledger_schema_verification_failed");assertSqliteIntegrity(db,"research_budget_ledger_post_migration");const violations=db.pragma("foreign_key_check") as unknown[];if(violations.length)throw new Error(`research_budget_ledger_post_migration_foreign_keys_failed:${violations.length}`);
    db.prepare("INSERT INTO research_budget_schema_migrations(id,version,actor_operator_id,database_path,backup_path,backup_sha256,schema_sha256,integrity,foreign_key_violations,created_at) VALUES(?,1,?,?,?,?,?,'ok',0,?)")
      .run(migrationId,actor.id,databasePath,backupPath,backupSha256,schemaSha256,new Date().toISOString());
    const unreconciled=(db.prepare("SELECT count(*) AS n FROM research_budget_historical_unreconciled").get() as {n:number}).n;
    const quarantinedStageRuns=(db.prepare("SELECT count(DISTINCT stage_run_id) AS n FROM research_budget_historical_unreconciled WHERE reason='active_stage_run_usage_unreconciled'").get() as {n:number}).n;
    db.prepare("INSERT INTO research_budget_governance_audit(id,event_type,actor_operator_id,rationale,payload_json,created_at) VALUES(?,'schema_migrated',?,?,?,?)")
      .run(crypto.randomUUID(),actor.id,"Applied additive durable research budget ledger migration.",JSON.stringify({migrationId,backupSha256,schemaSha256,activePolicy:"v1",v2Activated:false,historicalSnapshotsUnreconciled:unreconciled,quarantinedStageRuns}),new Date().toISOString());
  }).immediate();
  const unreconciled=(db.prepare("SELECT count(*) AS n FROM research_budget_historical_unreconciled").get() as {n:number}).n;
  const quarantined=(db.prepare("SELECT stage_run_id,job_id,discovery_run_id FROM research_budget_historical_unreconciled JOIN stage_runs ON stage_runs.id=stage_run_id WHERE reason='active_stage_run_usage_unreconciled' GROUP BY stage_run_id,job_id,discovery_run_id").all() as {stage_run_id:string;job_id:string;discovery_run_id:string}[]);
  console.log(`Research budget ledger migration succeeded (${migrationId}); policy v2 remains inactive. Historical snapshots explicitly preserved as unreconciled: ${unreconciled}.`);
  if(quarantined.length)console.log(`Stage runs quarantined from further budget consumption pending exact audited reconciliation: ${JSON.stringify(quarantined)}.`);
 }finally{if(token)revokeOperatorSession(db,token);db.close()}
}
main().catch(error=>{console.error(error instanceof Error?error.message:"Research budget migration failed");process.exitCode=1});
