import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { hasOperatorExecutionSchema, hasOperatorExecutionLlmLedgerSchema, hasOperatorOrchestrationSchema } from "../db/operator-execution-schema.js";
import { createOperatorSession, resolveOperatorSession } from "../operator/api/auth.js";
import { executeAuditedOperatorExecutionMigration, OPERATOR_EXECUTION_MIGRATION_CONFIRMATION, prepareOperatorExecutionMigration } from "../core/operator-execution-migration.js";
import { createTestOperator, TEST_OPERATOR_PASSWORD } from "./helpers/operator-auth.js";

const JOB="8e648c43-2631-478f-b514-c57c3e5249f2", STAGE="094181b8-1c65-443a-a3fc-e6935619a8c5";

async function fixture() {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"harness-audited-exec-migration-"));
  const db=new Database(path.join(dir,"harness.db")); initializeSchema(db); db.pragma("foreign_keys=ON");
  db.prepare("INSERT INTO jobs(id,brand_id,content_type,topic,status,current_stage) VALUES(?,?,'short','Migration fixture','running','asset_planning')").run(JOB,"oddly-technical");
  db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt) VALUES(?,?,'asset_planning','running',3)").run(STAGE,JOB);
  db.exec("CREATE TABLE operator_executions(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id),stage_run_id TEXT NOT NULL REFERENCES stage_runs(id),stage TEXT NOT NULL,status TEXT NOT NULL,started_at TEXT,finished_at TEXT,error TEXT,result_json TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  createTestOperator(db);
  const baseline=path.join(dir,"verified-baseline.db"); await db.backup(baseline);
  const session=await createOperatorSession(db,"test-operator",TEST_OPERATOR_PASSWORD,"127.0.0.1"); assert.ok(session);
  const principal=resolveOperatorSession(db,session.token); assert.ok(principal);
  const prepared=await prepareOperatorExecutionMigration({db,databasePath:path.join(dir,"harness.db"),baselineBackupPath:baseline,backupDirectory:path.join(dir,"backups"),jobId:JOB,stageRunId:STAGE});
  return {dir,db,session,principal,prepared};
}

test("audited migration requires the authenticated local administrator and exact interactive confirmation",async()=>{
  const f=await fixture();
  try {
    const wrong=await createOperatorSession(f.db,"test-operator","incorrect isolated password","127.0.0.1"); assert.equal(wrong,null);
    await assert.rejects(()=>executeAuditedOperatorExecutionMigration({db:f.db,operator:f.principal,prepared:f.prepared,confirmation:""}),/confirmation_mismatch/);
    assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE type LIKE 'operator_execution_schema_migration_%'").get() as {n:number}).n,0);
    assert.equal(f.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_execution_llm_ledgers'").get(),undefined);
  } finally {f.db.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test("authenticated migration audits server identity and commits schema plus SUCCEEDED atomically",async()=>{
  const f=await fixture();
  try {
    const result=await executeAuditedOperatorExecutionMigration({db:f.db,operator:f.principal,prepared:f.prepared,confirmation:OPERATOR_EXECUTION_MIGRATION_CONFIRMATION});
    assert.equal(result.changeId,f.prepared.changeId); assert.equal(result.actor.id,f.principal.id);
    const rows=f.db.prepare("SELECT type,payload_json FROM events WHERE type LIKE 'operator_execution_schema_migration_%' ORDER BY id").all() as {type:string;payload_json:string}[];
    assert.deepEqual(rows.map(x=>x.type),["operator_execution_schema_migration_authorized","operator_execution_schema_migration_started","operator_execution_schema_migration_succeeded"]);
    const payload=JSON.parse(rows[0]!.payload_json); assert.equal(payload.operatorId,f.principal.id); assert.equal(payload.operatorUsername,"test-operator");
    assert.equal(payload.status,"AUTHORIZED"); assert.equal(payload.verifiedBackupSha256,f.prepared.verifiedBackupSha256);
    assert.ok(f.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_execution_llm_requests'").get());
    assert.equal(f.db.pragma("integrity_check",{simple:true}),"ok"); assert.deepEqual(f.db.pragma("foreign_key_check"),[]);
    assert.deepEqual(f.db.prepare("SELECT status,attempt,output_json FROM stage_runs WHERE id=?").get(STAGE),{status:"running",attempt:3,output_json:null});
    assert.throws(()=>f.db.prepare("UPDATE events SET payload_json='{}' WHERE type=?").run(rows[0]!.type),/operator execution migration audit is immutable/);
    assert.throws(()=>f.db.prepare("DELETE FROM events WHERE type=?").run(rows[0]!.type),/operator execution migration audit is immutable/);
  } finally {f.db.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test("audited migration supports the exact isolated Research attempt before the execution table exists",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"harness-isolated-research-exec-migration-"));
  const databasePath=path.join(dir,"harness.sqlite");
  const db=new Database(databasePath); initializeSchema(db); db.pragma("foreign_keys=ON");
  try {
    const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Isolated research migration fixture"});
    db.prepare("UPDATE jobs SET status='running',current_stage='research' WHERE id=?").run(job.id);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt) VALUES('research-run',?,'research','running',2)").run(job.id);
    createTestOperator(db);
    const baseline=path.join(dir,"baseline.sqlite"); await db.backup(baseline);
    const session=await createOperatorSession(db,"test-operator",TEST_OPERATOR_PASSWORD,"127.0.0.1"); assert.ok(session);
    const principal=resolveOperatorSession(db,session.token); assert.ok(principal);
    const prepared=await prepareOperatorExecutionMigration({db,databasePath,baselineBackupPath:baseline,backupDirectory:path.join(dir,"backups"),jobId:job.id,stageRunId:"research-run",expectedStage:"research",expectedAttempt:2});
    const result=await executeAuditedOperatorExecutionMigration({db,operator:principal,prepared,confirmation:OPERATOR_EXECUTION_MIGRATION_CONFIRMATION});
    assert.equal(result.changeId,prepared.changeId);
    assert.equal(hasOperatorExecutionSchema(db),true);
    assert.equal(hasOperatorOrchestrationSchema(db),true);
    assert.equal(hasOperatorExecutionLlmLedgerSchema(db),true);
    assert.deepEqual(db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(job.id),{status:"running",current_stage:"research"});
    assert.deepEqual(db.prepare("SELECT status,attempt,output_json FROM stage_runs WHERE id='research-run'").get(),{status:"running",attempt:2,output_json:null});
    const event=db.prepare("SELECT payload_json FROM events WHERE type='operator_execution_schema_migration_succeeded'").get() as {payload_json:string};
    assert.deepEqual({targetStage:JSON.parse(event.payload_json).targetStage,targetAttempt:JSON.parse(event.payload_json).targetAttempt},{targetStage:"research",targetAttempt:2});
    assert.equal(db.pragma("integrity_check",{simple:true}),"ok");
    assert.deepEqual(db.pragma("foreign_key_check"),[]);
  } finally {db.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test("failed migration records FAILED and never leaves schema or a false success",async()=>{
  const f=await fixture();
  try {
    await assert.rejects(()=>executeAuditedOperatorExecutionMigration({db:f.db,operator:f.principal,prepared:f.prepared,confirmation:OPERATOR_EXECUTION_MIGRATION_CONFIRMATION,migrate:()=>{throw new Error("fixture migration failure");}}),/fixture migration failure/);
    const rows=f.db.prepare("SELECT type,payload_json FROM events WHERE type LIKE 'operator_execution_schema_migration_%' ORDER BY id").all() as {type:string;payload_json:string}[];
    assert.deepEqual(rows.map(x=>x.type),["operator_execution_schema_migration_authorized","operator_execution_schema_migration_started","operator_execution_schema_migration_failed"]);
    assert.equal(JSON.parse(rows.at(-1)!.payload_json).status,"FAILED");
    assert.equal(f.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_execution_llm_ledgers'").get(),undefined);
    assert.equal(f.db.pragma("integrity_check",{simple:true}),"ok");
  } finally {f.db.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test("change after verified backup is rejected before authorization events",async()=>{
  const f=await fixture();
  try {
    f.db.prepare("UPDATE jobs SET topic='changed after backup' WHERE id=?").run(JOB);
    await assert.rejects(()=>executeAuditedOperatorExecutionMigration({db:f.db,operator:f.principal,prepared:f.prepared,confirmation:OPERATOR_EXECUTION_MIGRATION_CONFIRMATION}),/database_changed_after_confirmation/);
    assert.equal((f.db.prepare("SELECT count(*) n FROM events WHERE type LIKE 'operator_execution_schema_migration_%'").get() as {n:number}).n,0);
  } finally {f.db.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
