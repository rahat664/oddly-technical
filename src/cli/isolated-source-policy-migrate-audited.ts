import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { stdin, stdout } from "node:process";
import { getDatabasePath } from "../db/database.js";
import { assertSqliteIntegrity } from "../db/integrity.js";
import { assertActiveOperator,createOperatorSession,hasOperatorAuthSchema,resolveOperatorSession,revokeOperatorSession } from "../operator/api/auth.js";
import { hasAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { hasAutonomousEditorialProgressionSchema } from "../db/autonomous-editorial-schema.js";
import { hasAutonomousResearchSourceRuntimeSchema,initializeAutonomousResearchSourceRuntimeSchema } from "../db/autonomous-research-source-runtime-schema.js";
import { resolvePhase6BIsolatedDatabase } from "../core/isolated-phase6b-path.js";

const CONFIRM="MIGRATE ISOLATED RESEARCH SOURCE POLICY RUNTIME";
const TARGET_JOB="d1b77e91-e878-4d2c-ae41-289e940105b9";
const TARGET_TOPIC="Why Airplane Windows Have a Tiny Hole";
const hashFile=(file:string)=>crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function count(db:Database.Database,table:string){return(db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {n:number}).n}
async function hidden(label:string):Promise<string>{
 if(!stdin.isTTY||typeof stdin.setRawMode!=="function")throw new Error("Audited isolated migration requires an interactive local terminal");
 stdout.write(label);stdin.setEncoding("utf8");stdin.setRawMode(true);stdin.resume();
 return new Promise((resolve,reject)=>{let value="";const finish=(error?:Error)=>{stdin.off("data",onData);stdin.setRawMode(false);stdout.write("\n");error?reject(error):resolve(value)};const onData=(chunk:string)=>{for(const c of chunk){if(c==="\u0003"){finish(new Error("Authentication cancelled"));return}if(c==="\r"||c==="\n"){finish();return}if(c==="\u007f"||c==="\b")value=value.slice(0,-1);else if(c>=" "&&value.length<1024)value+=c}};stdin.on("data",onData)});
}
async function main(){
 if(!stdin.isTTY||!stdout.isTTY)throw new Error("Isolated source-policy migration must run in an interactive local terminal");
 const root=process.cwd(),databasePath=resolvePhase6BIsolatedDatabase(getDatabasePath(),root);
 if(!fs.existsSync(databasePath))throw new Error("Isolated Phase 6B database does not exist");
 const runDirectory=path.dirname(databasePath);if(path.resolve(runDirectory)!==path.resolve(root,"data","phase-runs",path.basename(runDirectory)))throw new Error("isolated_phase6b_run_directory_invalid");
 const db=new Database(databasePath);db.pragma("foreign_keys=ON");db.pragma("busy_timeout=5000");let token:string|undefined;
 try{
  const job=db.prepare("SELECT topic FROM jobs WHERE id=?").get(TARGET_JOB) as {topic:string}|undefined;if(!job||job.topic!==TARGET_TOPIC)throw new Error("isolated_source_policy_target_identity_mismatch");
  if(!hasOperatorAuthSchema(db))throw new Error("Initialize the isolated local administrator first for this database");
  if(!hasAutonomousProductionSchema(db)||!hasAutonomousEditorialProgressionSchema(db))throw new Error("The existing isolated autonomous schema must be ready before the source-runtime extension");
  assertSqliteIntegrity(db,"isolated_source_policy_pre_migration");if((db.pragma("foreign_key_check") as unknown[]).length)throw new Error("isolated_source_policy_pre_migration_foreign_keys_failed");
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get()&&(db.prepare("SELECT count(*) n FROM operator_executions WHERE status IN('queued','executing')").get() as {n:number}).n>0)throw new Error("isolated_source_policy_active_operator_execution");
  if(hasAutonomousResearchSourceRuntimeSchema(db)){console.log("Dedicated isolated research-source runtime schema is already installed; no changes made.");return}
  const rl=readline.createInterface({input:stdin,output:stdout});let username:string;try{username=(await rl.question("Isolated local administrator username: ")).trim()}finally{rl.close()}
  token=await hidden("Isolated local administrator password (hidden): ");const session=await createOperatorSession(db,username,token,"127.0.0.1");token=session?.token;if(!session)throw new Error("Isolated administrator authentication failed");
  const actor=resolveOperatorSession(db,token);if(!actor||actor.role!=="admin")throw new Error("Isolated administrator could not be verified");assertActiveOperator(db,actor);revokeOperatorSession(db,token);token=undefined;
  const before={jobs:count(db,"jobs"),approvals:count(db,"approvals"),events:count(db,"events"),policies:count(db,"autonomous_editorial_policies"),policyEvents:count(db,"autonomous_editorial_policy_events"),audit:count(db,"autonomous_production_audit"),editorialRuntime:db.prepare("SELECT enabled,policy_id,policy_version,activated_by_operator_id,activated_at FROM autonomous_editorial_runtime WHERE id='local'").get(),config:db.prepare("SELECT enabled,auto_editorial_approval_enabled FROM autonomous_production_config WHERE id='local'").get()};
  const active=db.prepare(`SELECT p.id,p.version,p.definition_json,p.definition_sha256 FROM autonomous_editorial_runtime r JOIN autonomous_editorial_policies p ON p.id=r.policy_id AND p.version=r.policy_version WHERE r.id='local' AND r.enabled=1`).get() as any;
  const backupDirectory=path.join(runDirectory,"backups");fs.mkdirSync(backupDirectory,{recursive:true});const backupPath=path.join(backupDirectory,`before-source-policy-runtime-${new Date().toISOString().replace(/[:.]/gu,"-")}-${crypto.randomUUID()}.sqlite`);await db.backup(backupPath);
  const backup=new Database(backupPath,{readonly:true,fileMustExist:true});try{assertSqliteIntegrity(backup,"isolated_source_policy_backup");if((backup.pragma("foreign_key_check") as unknown[]).length)throw new Error("isolated_source_policy_backup_foreign_keys_failed");for(const [table,key] of [["jobs","jobs"],["approvals","approvals"],["events","events"],["autonomous_editorial_policies","policies"],["autonomous_editorial_policy_events","policyEvents"],["autonomous_production_audit","audit"]] as const)if(count(backup,table)!==before[key])throw new Error("isolated_source_policy_backup_snapshot_mismatch");}finally{backup.close()}
  const backupSha=hashFile(backupPath),schemaPath=path.resolve(root,"src/db/autonomous-research-source-runtime-schema.ts"),schemaSha=hashFile(schemaPath),migrationId=crypto.randomUUID();
  console.log(`Database: ${databasePath}`);console.log(`Target: ${TARGET_JOB} (${TARGET_TOPIC})`);console.log(`Verified backup: ${backupPath}`);console.log(`Backup SHA-256: ${backupSha}`);console.log("Only the additive source-policy runtime pointer and its no-delete trigger will be installed. Existing source access is adopted only when it was already active and approved; no new policy, approval, research run, machine editorial authority, schedule, or publication is created.");
  const confirm=readline.createInterface({input:stdin,output:stdout});let answer:string;try{answer=await confirm.question(`Type exactly \"${CONFIRM}\" to apply: `)}finally{confirm.close()}if(answer!==CONFIRM)throw new Error("Confirmation did not match; no schema changes applied");
  db.transaction(()=>{
   const current=db.prepare("SELECT topic FROM jobs WHERE id=?").get(TARGET_JOB) as {topic:string}|undefined;if(!current||current.topic!==TARGET_TOPIC)throw new Error("isolated_source_policy_target_identity_mismatch");
   initializeAutonomousResearchSourceRuntimeSchema(db);if(!hasAutonomousResearchSourceRuntimeSchema(db))throw new Error("isolated_source_policy_runtime_schema_verification_failed");
   const after={jobs:count(db,"jobs"),approvals:count(db,"approvals"),events:count(db,"events"),policies:count(db,"autonomous_editorial_policies"),policyEvents:count(db,"autonomous_editorial_policy_events"),audit:count(db,"autonomous_production_audit"),editorialRuntime:db.prepare("SELECT enabled,policy_id,policy_version,activated_by_operator_id,activated_at FROM autonomous_editorial_runtime WHERE id='local'").get(),config:db.prepare("SELECT enabled,auto_editorial_approval_enabled FROM autonomous_production_config WHERE id='local'").get()};
   for(const key of ["jobs","approvals","events","policies","policyEvents"] as const)if(before[key]!==after[key])throw new Error(`isolated_source_policy_data_changed:${key}`);
   if(JSON.stringify(before.editorialRuntime)!==JSON.stringify(after.editorialRuntime))throw new Error("isolated_source_policy_editorial_runtime_changed");
   if(JSON.stringify(before.config)!==JSON.stringify(after.config)||Number((after.config as any).enabled)!==0||Number((after.config as any).auto_editorial_approval_enabled)!==0)throw new Error("isolated_source_policy_runtime_gate_changed");
   const sourceRuntime=db.prepare("SELECT enabled,policy_id,policy_version,definition_sha256 FROM autonomous_research_source_runtime WHERE id='local'").get() as any;
   if(active){const def=JSON.parse(active.definition_json);if(def.automaticResearchSources?.enabled===true&&(sourceRuntime.enabled!==1||sourceRuntime.policy_id!==active.id||sourceRuntime.policy_version!==active.version||sourceRuntime.definition_sha256!==active.definition_sha256))throw new Error("existing_source_policy_activation_not_preserved");}
   if(active&&crypto.createHash("sha256").update(active.definition_json).digest("hex")!==active.definition_sha256)throw new Error("active_source_policy_hash_mismatch");
   assertSqliteIntegrity(db,"isolated_source_policy_post_migration");const fk=db.pragma("foreign_key_check") as unknown[];if(fk.length)throw new Error("isolated_source_policy_post_migration_foreign_keys_failed");
   db.prepare("INSERT INTO autonomous_production_migrations(id,status,actor_operator_id,database_path,backup_path,backup_sha256,schema_sha256,integrity,foreign_key_violations,created_at) VALUES(?,'SUCCEEDED',?,?,?,?,?,'ok',0,?)").run(migrationId,actor.id,databasePath,backupPath,backupSha,schemaSha,new Date().toISOString());
   db.prepare("INSERT INTO autonomous_production_audit(id,event_type,actor_kind,actor_id,policy_id,policy_version,payload_json,created_at) VALUES(?, 'isolated_source_policy_runtime_migration_succeeded','operator',?,?,?,?,?)").run(crypto.randomUUID(),actor.id,active?.id??null,active?.version??null,JSON.stringify({migrationId,backupSha256:backupSha,schemaSha256:schemaSha,sourceRuntimeEnabled:Boolean(sourceRuntime.enabled),preservedPolicyId:sourceRuntime.policy_id??null,preservedPolicyVersion:sourceRuntime.policy_version??null,machineEditorialRuntimeChanged:false,schedulerEnabled:false,publicProviderExecutionEnabled:false}),new Date().toISOString());
  }).immediate();
  console.log(`Isolated source-policy runtime migration SUCCEEDED (${migrationId}).`);
 }finally{if(token)revokeOperatorSession(db,token);db.close()}
}
main().catch(error=>{console.error(error instanceof Error?error.message:"Isolated source policy migration failed");process.exitCode=1});
