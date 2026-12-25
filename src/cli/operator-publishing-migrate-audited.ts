import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { stdin, stdout } from "node:process";
import { getDatabasePath } from "../db/database.js";
import { initializePublishingSchema, hasPublishingSchema } from "../db/publishing-schema.js";
import { hasPublishingQueueSchema, hasPublishingSchedulerWorkerSchema, hasFacebookNewReelQueueSchema, hasFacebookNewReelDeliverySchema, initializeFacebookNewReelQueueSchema, initializeFacebookNewReelDeliverySchema } from "../db/publishing-queue-schema.js";
import { assertSqliteIntegrity } from "../db/integrity.js";
import { createOperatorSession, hasOperatorAuthSchema, resolveOperatorSession, revokeOperatorSession } from "../operator/api/auth.js";

const CONFIRM = "MIGRATE PUBLISHING SCHEMA";
async function hidden(label: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("Publishing migration requires an interactive local terminal");
  stdout.write(label); stdin.setEncoding("utf8"); stdin.setRawMode(true); stdin.resume();
  return new Promise((resolve,reject)=>{let value="";const finish=(err?:Error)=>{stdin.off("data",onData);stdin.setRawMode(false);stdout.write("\n");err?reject(err):resolve(value);};const onData=(chunk:string)=>{for(const c of chunk){if(c==="\u0003"){finish(new Error("Authentication cancelled"));return;}if(c==="\r"||c==="\n"){finish();return;}if(c==="\u007f"||c==="\b")value=value.slice(0,-1);else if(c>=" "&&value.length<1024)value+=c;}};stdin.on("data",onData);});
}
const digest=(p:string)=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
function event(db:Database.Database,changeId:string,actor:{id:string;username:string},state:string,payload:unknown){db.prepare("INSERT INTO events(job_id,type,payload_json,created_at) VALUES(NULL,?,?,?)").run(`operator_publishing_schema_${state.toLowerCase()}`,JSON.stringify({changeId,actorId:actor.id,actorUsername:actor.username,...payload as object}),new Date().toISOString());}
async function main(){
  if(!stdin.isTTY||!stdout.isTTY)throw new Error("Publishing schema migration must run in an interactive local terminal");
  const databasePath=getDatabasePath(),expected=path.resolve(process.cwd(),"data","harness.db");
  if(databasePath!==expected)throw new Error(`Unexpected production database path: ${databasePath}`);
  if(!fs.existsSync(databasePath))throw new Error("Production database does not exist");
  const db=new Database(databasePath);db.pragma("foreign_keys=ON");db.pragma("busy_timeout=5000");
  let sessionToken:string|undefined;
  try{
    if(!hasOperatorAuthSchema(db))throw new Error("Operator administrator authentication is unavailable");
    const prompt=readline.createInterface({input:stdin,output:stdout});let username:string;try{username=await prompt.question("Local administrator username: ");}finally{prompt.close();}
    const password=await hidden("Local administrator password (hidden): ");const session=await createOperatorSession(db,username,password,"127.0.0.1");if(!session)throw new Error("Authentication failed");sessionToken=session.token;
    const actor=resolveOperatorSession(db,sessionToken);if(!actor||actor.role!=="admin")throw new Error("Authenticated administrator session could not be verified");
    assertSqliteIntegrity(db,"production_database");
    if(hasPublishingSchema(db)&&hasPublishingQueueSchema(db)&&hasPublishingSchedulerWorkerSchema(db)&&hasFacebookNewReelQueueSchema(db)&&hasFacebookNewReelDeliverySchema(db)){console.log("Publishing queue, scheduler-worker, and Facebook new-Reel lifecycle schemas are already installed; no change made.");return;}
    const backupDir=path.resolve(process.cwd(),"data","backups");fs.mkdirSync(backupDir,{recursive:true});
    const timestamp=new Date().toISOString().replace(/[:.]/gu,"-");const backupPath=path.join(backupDir,`harness-publishing-${timestamp}.sqlite`);await db.backup(backupPath);
    const backup=new Database(backupPath,{readonly:true,fileMustExist:true});try{assertSqliteIntegrity(backup,"publishing_migration_backup");const foreignKeys=backup.pragma("foreign_key_check") as unknown[];if(foreignKeys.length)throw new Error(`publishing_migration_backup_foreign_key_check_failed:${foreignKeys.length}`);}finally{backup.close();}
    const backupSha256=digest(backupPath),changeId=crypto.randomUUID();
    console.log(`Administrator: ${actor.username} (${actor.id})`);console.log(`Database: ${databasePath}`);console.log("Scope: additive scheduler worker state, queue bindings, and Facebook new-Reel upload/finish lifecycle fields and guards. Existing publishing records are preserved; scheduler and public execution remain disabled. No provider connection, credential, upload, update, or publication is performed.");console.log(`Verified backup: ${backupPath}`);console.log(`Backup SHA-256: ${backupSha256}`);console.log(`Change ID: ${changeId}`);
    const confirm=readline.createInterface({input:stdin,output:stdout});let answer:string;try{answer=await confirm.question(`Type exactly "${CONFIRM}" to apply: `);}finally{confirm.close();}if(answer!==CONFIRM)throw new Error("Confirmation did not match; no migration applied");
    event(db,changeId,actor,"AUTHORIZED",{databasePath,backupPath,backupSha256,scope:"publishing_schema_v5_facebook_new_reel_delivery_additive"});event(db,changeId,actor,"STARTED",{databasePath,backupPath,backupSha256});
    try{db.transaction(()=>{initializePublishingSchema(db);initializeFacebookNewReelQueueSchema(db);initializeFacebookNewReelDeliverySchema(db);if(!hasPublishingSchema(db)||!hasPublishingQueueSchema(db)||!hasPublishingSchedulerWorkerSchema(db)||!hasFacebookNewReelQueueSchema(db)||!hasFacebookNewReelDeliverySchema(db))throw new Error("Publishing schema verification failed");const check=db.pragma("foreign_key_check") as unknown[];if(check.length)throw new Error("Publishing schema foreign key check failed");event(db,changeId,actor,"SUCCEEDED",{databasePath,backupPath,backupSha256,schema:"publishing_schema_v5_facebook_new_reel_delivery_additive"});}).immediate();console.log(`Publishing schema migration SUCCEEDED (${changeId}).`);}
    catch(cause){event(db,changeId,actor,"FAILED",{databasePath,backupPath,backupSha256,error:cause instanceof Error?cause.message:"unknown"});throw cause;}
  }finally{if(sessionToken)revokeOperatorSession(db,sessionToken);db.close();}
}
main().catch(e=>{console.error(e instanceof Error?e.message:"Publishing migration failed");process.exitCode=1;});
