import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { stdin, stdout } from "node:process";
import { hasResearchSourceCaptureSchema, createResearchSourceCaptureSchemaV15 } from "../db/research-source-captures-v15.js";
import { assertSqliteIntegrity } from "../db/integrity.js";
import { createOperatorSession, hasOperatorAuthSchema, resolveOperatorSession, revokeOperatorSession, assertActiveOperator } from "../operator/api/auth.js";
import { hasAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { inspectResearchExecutionWorkers } from "../db/operator-research-execution-recovery.js";

const JOB="13dfa86d-cbab-4290-a789-a8ae34de7aa6";
const RUN="phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7";
const CONFIRM="MIGRATE ISOLATED RESEARCH SOURCE CAPTURE SCHEMA V15";
const REPO=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..","..");
const ROOT=path.resolve(REPO,"data","phase-runs",RUN,"harness.sqlite");
const hash=(value:string|Buffer)=>crypto.createHash("sha256").update(value).digest("hex");
const count=(db:Database.Database,table:string)=>Number((db.prepare(`SELECT count(*) n FROM ${table}`).get() as {n:number}).n);
async function isolatedApiListening(){return await new Promise<boolean>((resolve,reject)=>{const socket=net.createConnection({host:"127.0.0.1",port:4311});const timer=setTimeout(()=>{socket.destroy();reject(new Error("Could not establish whether the isolated API port is free; stop safely"))},750);socket.once("connect",()=>{clearTimeout(timer);socket.destroy();resolve(true)});socket.once("error",error=>{clearTimeout(timer);if((error as NodeJS.ErrnoException).code==="ECONNREFUSED")resolve(false);else reject(error)})})}
async function hidden(label:string){if(!stdin.isTTY||typeof stdin.setRawMode!=="function")throw new Error("Audited isolated migration requires an interactive terminal");stdout.write(label);stdin.setEncoding("utf8");stdin.setRawMode(true);stdin.resume();return await new Promise<string>((resolve,reject)=>{let value="";const finish=(error?:Error)=>{stdin.off("data",onData);stdin.setRawMode(false);stdout.write("\n");error?reject(error):resolve(value)};const onData=(chunk:string)=>{for(const c of chunk){if(c==="\u0003"){finish(new Error("Authentication cancelled"));return}if(c==="\r"||c==="\n"){finish();return}if(c==="\u007f"||c==="\b")value=value.slice(0,-1);else if(c>=" "&&value.length<1024)value+=c}};stdin.on("data",onData)});}
function fingerprint(db:Database.Database,table:string){const rows=db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();return hash(JSON.stringify(rows));}
async function main(){
 if(!stdin.isTTY||!stdout.isTTY)throw new Error("Audited isolated source-capture migration must be interactive");
 const databasePath=ROOT;if(!fs.existsSync(databasePath))throw new Error("isolated_source_capture_database_missing");if(await isolatedApiListening())throw new Error("Gracefully stop the isolated Operator API on 4311 before this migration; no service was stopped by this command");
 const db=new Database(databasePath);db.pragma("foreign_keys=ON");db.pragma("busy_timeout=5000");let token:string|undefined;
 try{
  const job=db.prepare("SELECT topic FROM jobs WHERE id=?").get(JOB) as {topic:string}|undefined;if(!job||!job.topic.toLowerCase().includes("thermos"))throw new Error("isolated_source_capture_target_job_mismatch");
  if(!hasOperatorAuthSchema(db)||!hasAutonomousProductionSchema(db))throw new Error("isolated_source_capture_audited_migration_prerequisite_missing");
  assertSqliteIntegrity(db,"isolated_source_capture_pre_migration");if((db.pragma("foreign_key_check") as unknown[]).length)throw new Error("isolated_source_capture_pre_migration_foreign_key_failure");
  const version=Number(db.pragma("user_version",{simple:true}));if(hasResearchSourceCaptureSchema(db)){console.log("The isolated source-capture extension is already installed; no migration performed.");return}if(version!==14)throw new Error(`Expected isolated core schema v14, found v${version}`);
  if(db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND status IN('queued','executing') LIMIT 1").get(JOB))throw new Error("isolated_source_capture_active_operator_execution");
  if(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running' UNION ALL SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running' LIMIT 1").get(JOB,JOB))throw new Error("isolated_source_capture_active_research_child");
  const activeStage=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC LIMIT 1").get(JOB) as {id:string}|undefined;if(!activeStage||inspectResearchExecutionWorkers(JOB,activeStage.id).state!=="absent")throw new Error("isolated_source_capture_research_worker_present_or_unknown");
  const rl=readline.createInterface({input:stdin,output:stdout});let username:string;try{username=(await rl.question("Isolated administrator username: ")).trim()}finally{rl.close()}
  token=(await createOperatorSession(db,username,await hidden("Isolated administrator password (hidden): "),"127.0.0.1"))?.token;if(!token)throw new Error("Isolated administrator authentication failed");const actor=resolveOperatorSession(db,token);if(!actor)throw new Error("Authenticated administrator session is unavailable");assertActiveOperator(db,actor);if(actor.role!=="admin")throw new Error("administrator_required");revokeOperatorSession(db,token);token=undefined;
  const preservedTables=["jobs","stage_runs","approvals","events","artifacts","research_sources","research_claim_extractions","research_claims","research_verification_runs","research_claim_group_verifications","research_claim_group_sources","autonomous_editorial_policies","autonomous_editorial_policy_events"];
  const before=Object.fromEntries(preservedTables.map(table=>[table,{count:count(db,table),sha256:fingerprint(db,table)}]));
  const backups=path.resolve(REPO,"data","phase-runs",RUN,"backups");fs.mkdirSync(backups,{recursive:true});const backupPath=path.join(backups,`before-source-capture-v15-${new Date().toISOString().replace(/[:.]/gu,"-")}-${crypto.randomUUID()}.sqlite`);await db.backup(backupPath);
  const backup=new Database(backupPath,{readonly:true,fileMustExist:true});try{assertSqliteIntegrity(backup,"isolated_source_capture_backup");if((backup.pragma("foreign_key_check") as unknown[]).length)throw new Error("isolated_source_capture_backup_foreign_key_failure");for(const table of preservedTables)if(count(backup,table)!==before[table]!.count||fingerprint(backup,table)!==before[table]!.sha256)throw new Error("isolated_source_capture_backup_snapshot_mismatch")}finally{backup.close()}
  const migrationId=crypto.randomUUID(),schemaPath=path.resolve(REPO,"src","db","research-source-captures-v15.ts"),schemaSha=hash(fs.readFileSync(schemaPath)),backupSha=hash(fs.readFileSync(backupPath));
  const confirmation=readline.createInterface({input:stdin,output:stdout});let answer:string;try{answer=await confirmation.question(`Type exactly: ${CONFIRM}\n`)}finally{confirmation.close()}if(answer!==CONFIRM)throw new Error("Migration confirmation did not match; database unchanged");
  db.transaction(()=>{createResearchSourceCaptureSchemaV15(db);if(!hasResearchSourceCaptureSchema(db)||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='research_source_refresh_success_requires_capture'").get())throw new Error("isolated_source_capture_schema_verification_failed");for(const table of preservedTables)if(count(db,table)!==before[table]!.count||fingerprint(db,table)!==before[table]!.sha256)throw new Error("isolated_source_capture_data_changed");assertSqliteIntegrity(db,"isolated_source_capture_post_migration");if((db.pragma("foreign_key_check") as unknown[]).length)throw new Error("isolated_source_capture_post_migration_foreign_key_failure");db.prepare("INSERT INTO autonomous_production_migrations(id,status,actor_operator_id,database_path,backup_path,backup_sha256,schema_sha256,integrity,foreign_key_violations,created_at) VALUES(?,'SUCCEEDED',?,?,?,?,?,'ok',0,?)").run(migrationId,actor.id,databasePath,backupPath,backupSha,schemaSha,new Date().toISOString());db.prepare("INSERT INTO autonomous_production_audit(id,event_type,actor_kind,actor_id,payload_json,created_at) VALUES(?,'isolated_research_source_capture_schema_migrated','operator',?,?,?)").run(crypto.randomUUID(),actor.id,JSON.stringify({migrationId,backupPath,backupSha256:backupSha,schemaSha256:schemaSha,coreSchemaVersion:14,extension:"research_source_captures_v15",targetJobId:JOB,providerCalls:0,researchStarted:false}),new Date().toISOString())}).immediate();
  console.log(`Isolated source-capture schema migration SUCCEEDED: ${migrationId}`);console.log(`Backup: ${backupPath}`);console.log(`Backup SHA-256: ${backupSha}`);
 }finally{if(token)revokeOperatorSession(db,token);db.close()}
}
main().catch(error=>{console.error(error instanceof Error?error.message:"Isolated source capture migration failed");process.exitCode=1});
