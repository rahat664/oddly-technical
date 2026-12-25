import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { publishingQueueFixture } from "./helpers/publishing-queue-fixture.js";

const root=process.cwd(),launcher=path.join(root,"scripts","publishing-scheduler-launcher.mjs");
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until<T>(read:()=>T|Promise<T>,ok:(value:T)=>boolean,description:string,timeoutMs=15_000):Promise<T>{const stop=Date.now()+timeoutMs;while(Date.now()<stop){const value=await read();if(ok(value))return value;await sleep(100);}throw new Error(`Timed out waiting for ${description}`);}
function start(dbPath:string,localAppData:string,extraEnv:NodeJS.ProcessEnv={}):{child:ChildProcess;output:()=>string;done:Promise<{code:number|null;signal:NodeJS.Signals|null}>}{
 const child=spawn(process.execPath,[launcher,"--database-path",dbPath,"--dry-run"],{cwd:root,env:{...process.env,LOCALAPPDATA:localAppData,HARNESS_DATABASE_PATH:dbPath,...extraEnv},windowsHide:true,stdio:["ignore","pipe","pipe"]});let stdout="",stderr="";child.stdout?.on("data",data=>stdout+=data.toString());child.stderr?.on("data",data=>stderr+=data.toString());const done=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve=>child.once("exit",(code,signal)=>resolve({code,signal})));return{child,output:()=>stdout+stderr,done};
}
function dbState(file:string){const db=new Database(file,{readonly:true,fileMustExist:true,timeout:5000});try{return db.prepare("SELECT worker_id,process_id,generation,last_error_code FROM publishing_scheduler_worker_state WHERE id='local'").get() as any;}finally{db.close();}}
async function makeDb(file:string){const f=publishingQueueFixture();f.db.prepare("UPDATE publishing_scheduler_config SET scheduler_enabled=1,mode='DRY_RUN',public_execution_enabled=0 WHERE id='local'").run();await f.db.backup(file);f.cleanup();}
async function stopByRequest(localAppData:string,child:ChildProcess,done:Promise<{code:number|null;signal:NodeJS.Signals|null}>){
 const stateDir=path.join(localAppData,"OddlyTechnical","Harness","Scheduler");
 await until(()=>fs.existsSync(stateDir)?fs.readdirSync(stateDir).filter(name=>name.endsWith(".lock.json")):[],rows=>rows.length===1,"launcher lock");
 const lock=JSON.parse(fs.readFileSync(path.join(stateDir,fs.readdirSync(stateDir).find(name=>name.endsWith(".lock.json"))!),"utf8"));
 fs.writeFileSync(lock.stopFile,JSON.stringify({requestedAt:new Date().toISOString(),reason:"test_stop"}));
 const result=await Promise.race([done,sleep(12_000).then(()=>{throw new Error("Worker did not stop gracefully")})]);assert.equal(result.code,0);assert.equal(child.exitCode,0);
}

test("Windows launcher is single-instance, DRY_RUN-only, stoppable and restart-recovers an expired lease",{timeout:60_000},async t=>{
 if(process.platform!=="win32"){t.skip("Windows process and Task Scheduler lifecycle test");return;}
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"harness-scheduler-launcher-test-")),dbPath=path.join(temp,"scheduler.sqlite"),localAppData=path.join(temp,"local");fs.mkdirSync(localAppData,{recursive:true});await makeDb(dbPath);
 try{
  const first=start(dbPath,localAppData);await until(()=>dbState(dbPath),row=>Boolean(row.worker_id),"first worker heartbeat");
  const duplicate=start(dbPath,localAppData),duplicateResult=await duplicate.done;assert.notEqual(duplicateResult.code,0);assert.match(duplicate.output(),/launcher_worker_lease_already_active|launcher_instance_already_running/);
  await stopByRequest(localAppData,first.child,first.done);assert.equal(dbState(dbPath).worker_id,null);assert.match(first.output(),/scheduler_started/);assert.match(first.output(),/scheduler_stopped/);

  const db=new Database(dbPath);try{db.prepare("UPDATE publishing_scheduler_worker_state SET worker_id='crashed-test-worker',process_id=2147483000,generation=generation+1,lease_expires_at=?,heartbeat_at=? WHERE id='local'").run(new Date(Date.now()-120_000).toISOString(),new Date(Date.now()-120_000).toISOString());}finally{db.close();}
  const stateDir=path.join(localAppData,"OddlyTechnical","Harness","Scheduler"),lockName=`${(await import("node:crypto")).createHash("sha256").update(dbPath.toLowerCase()).digest("hex").slice(0,24)}.lock.json`;fs.writeFileSync(path.join(stateDir,lockName),JSON.stringify({instanceId:"dead-launcher",launcherPid:2147483000,databasePath:dbPath,stopFile:path.join(stateDir,"dead.stop"),startedAt:new Date(Date.now()-120_000).toISOString()}));
  const restarted=start(dbPath,localAppData);await until(()=>dbState(dbPath),row=>row.worker_id&&row.worker_id!=="crashed-test-worker","recovered worker heartbeat");
  const audit=new Database(dbPath,{readonly:true});try{assert.ok((audit.prepare("SELECT count(*) n FROM publishing_audit_events WHERE event_type='publishing_scheduler_worker_lease_recovered'").get() as any).n>=1);}finally{audit.close();}
  await stopByRequest(localAppData,restarted.child,restarted.done);assert.equal(dbState(dbPath).worker_id,null);

  const invalidDb=new Database(dbPath);try{invalidDb.prepare("UPDATE publishing_scheduler_config SET mode='REVIEW_REQUIRED' WHERE id='local'").run();}finally{invalidDb.close();}
  const invalid=start(dbPath,path.join(temp,"invalid-local")),invalidResult=await invalid.done;assert.notEqual(invalidResult.code,0);assert.match(invalid.output(),/launcher_mode_must_be_dry_run/);assert.equal(dbState(dbPath).worker_id,null);assert.match(dbState(dbPath).last_error_code,/launcher_launcher_mode_must_be_dry_run/);

  const restoreDb=new Database(dbPath);try{restoreDb.prepare("UPDATE publishing_scheduler_config SET mode='DRY_RUN' WHERE id='local'").run();}finally{restoreDb.close();}
  const noPnpm=start(dbPath,path.join(temp,"missing-pnpm-local"),{PATH:`${process.env.SystemRoot??"C:\\Windows"}\\System32`});const noPnpmResult=await noPnpm.done;assert.notEqual(noPnpmResult.code,0);assert.match(noPnpm.output(),/launcher_pnpm_executable_not_found/);
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
});

test("launcher requires an explicit database path and DRY_RUN confirmation",{skip:process.platform!=="win32"},()=>{
 const result=spawnSync(process.execPath,[launcher],{cwd:root,encoding:"utf8",windowsHide:true});assert.notEqual(result.status,0);assert.match(`${result.stdout}${result.stderr}`,/launcher_requires_database_path_and_explicit_dry_run/);
});

test("launcher log sanitizer redacts credential-shaped values",async()=>{
 const {sanitizeSchedulerLogMessage}=await import(pathToFileURL(path.join(root,"scripts","publishing-scheduler-log.mjs")).href);
 const sanitized=sanitizeSchedulerLogMessage('authorization: Bearer abc access_token=secret refresh_token=secret2 client_secret=secret3 https://example.test/callback?code=hidden');
 assert.doesNotMatch(sanitized,/Bearer abc|access_token=secret|refresh_token=secret2|client_secret=secret3|code=hidden/);assert.match(sanitized,/REDACTED/);
});
