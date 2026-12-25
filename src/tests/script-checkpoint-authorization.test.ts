import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { authorizeScriptGenerationFromValidationCheckpoint } from "../db/stages.js";
import { assertScriptCheckpoint, type PhaseScriptBinding } from "../core/phase-4c4h-script-runner.js";

const PHASE_ATTEMPT_ID="4a42dbdb-121f-4944-8208-86f58c7ba2df";
const JOB_ID="2f41f11c-bb62-479e-8d82-6f587ce18c94";
const VALIDATION_STAGE_RUN_ID="0f6bf881-35a9-4320-ae33-decd91e41a1f";
const VALIDATION_OUTPUT_SHA256="205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d";
const CLAIM_IDS=["fd21cec5-44a1-4fa3-90a1-d3b7139a2307","c7fcb030-ee88-48a8-b3d0-21def2cd79b3","715d3df8-19c0-4aa1-8350-8fd0b6d8df06","68fec69a-c1cb-4e42-b62b-82eee35461c7","1d4b2f90-b1b8-4c75-87fb-c91e6657a417"];
const INPUT={jobId:JOB_ID,phaseAttemptId:PHASE_ATTEMPT_ID,validationStageRunId:VALIDATION_STAGE_RUN_ID,validationOutputSha256:VALIDATION_OUTPUT_SHA256,checkpointAuditEventId:172,expectedClaimIds:CLAIM_IDS,expectedPriorScriptAttempts:7};

function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"phase-script-checkpoint-"));
  const source=path.resolve("data/phase-runs/phase-4c4h-"+PHASE_ATTEMPT_ID,"harness.sqlite");
  const dbPath=path.join(root,"harness.sqlite");fs.copyFileSync(source,dbPath);
  const db=new Database(dbPath,{timeout:10_000});
  // The protected source database contains later real attempts. Reconstruct
  // the held pre-authorization checkpoint only in this disposable fixture.
  db.pragma("foreign_keys=OFF");
  for(const trigger of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[])
    db.exec(`DROP TRIGGER "${trigger.name.replaceAll('"','""')}"`);
  const laterAttempts=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>=8").all(JOB_ID) as {id:string}[];
  if(laterAttempts.length){
    db.prepare("DELETE FROM events WHERE job_id=? AND id>=173").run(JOB_ID);
    db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>=8").run(JOB_ID);
    db.prepare("UPDATE jobs SET status='running',current_stage='research_validation' WHERE id=?").run(JOB_ID);
  }
  db.pragma("foreign_keys=ON");
  return{root,db,dbPath,cleanup(){try{db.close()}catch{}fs.rmSync(root,{recursive:true,force:true})}};
}

test("guarded forward transition binds Script Attempt 8 to the exact five-claim validation",()=>{
  const f=fixture();
  try{
    const before=JSON.parse((f.db.prepare("SELECT payload_json FROM events WHERE id=171").get() as any).payload_json);
    const correction=(f.db.prepare("SELECT payload_json FROM events WHERE id=172").get() as any).payload_json;
    const result=authorizeScriptGenerationFromValidationCheckpoint(f.db,INPUT);
    assert.equal(result.attempt,8);assert.equal(result.validationStageRunId,VALIDATION_STAGE_RUN_ID);
    const job=f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(JOB_ID);
    assert.deepEqual(job,{status:"running",current_stage:"script_generation"});
    const stage=f.db.prepare("SELECT id,attempt,status,input_json,output_json FROM stage_runs WHERE id=?").get(result.stageRunId) as any;
    assert.equal(stage.attempt,8);assert.equal(stage.status,"running");assert.equal(stage.output_json,null);
    const input=JSON.parse(stage.input_json);
    assert.equal(input.parentResearchValidationStageRunId,VALIDATION_STAGE_RUN_ID);
    assert.equal(input.parentResearchValidationOutputSha256,VALIDATION_OUTPUT_SHA256);
    assertScriptCheckpoint(f.db,{phaseId:"4C.4H",attemptId:PHASE_ATTEMPT_ID,jobId:JOB_ID,stageRunId:result.stageRunId,
      databasePath:f.dbPath,artifactRoot:f.root,ledgerPath:path.join(f.root,"ledger.sqlite")} as PhaseScriptBinding);
    assert.deepEqual(JSON.parse((f.db.prepare("SELECT payload_json FROM events WHERE id=171").get() as any).payload_json),before);
    assert.equal((f.db.prepare("SELECT payload_json FROM events WHERE id=172").get() as any).payload_json,correction);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='script_generation_authorized_from_validation_checkpoint'").get() as any).n,1);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='script_generation'").get() as any).n,8);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage IN ('voice_generation','voice_qa','asset_planning','asset_acquisition','render','render_qa','final_approval')").get() as any).n,0);
  }finally{f.cleanup();}
});

test("bad validation binding and claim set fail before job or stage mutation",()=>{
  for(const overrides of [{validationOutputSha256:"bad-hash"},{validationStageRunId:"97d4332d-83bd-470e-b0d9-fcbf6a2a79a5"},{expectedClaimIds:CLAIM_IDS.slice(0,2)},{checkpointAuditEventId:171}]){
    const f=fixture();
    try{
      assert.throws(()=>authorizeScriptGenerationFromValidationCheckpoint(f.db,{...INPUT,...overrides} as typeof INPUT));
      assert.deepEqual(f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(JOB_ID),{status:"running",current_stage:"research_validation"});
      assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='script_generation'").get() as any).n,7);
      assert.equal((f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='script_generation_authorized_from_validation_checkpoint'").get() as any).n,0);
    }finally{f.cleanup();}
  }
});

test("audit failure rolls back the job transition and Attempt 8 insert",()=>{
  const f=fixture();
  try{
    f.db.exec("CREATE TRIGGER reject_script_checkpoint_event BEFORE INSERT ON events WHEN NEW.type='script_generation_authorized_from_validation_checkpoint' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END");
    assert.throws(()=>authorizeScriptGenerationFromValidationCheckpoint(f.db,INPUT),/fixture audit failure/u);
    assert.deepEqual(f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(JOB_ID),{status:"running",current_stage:"research_validation"});
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='script_generation'").get() as any).n,7);
  }finally{f.cleanup();}
});

test("simultaneous forward transitions create at most one Script Attempt 8",async()=>{
  const f=fixture();
  try{
    f.db.close();
    const results=await Promise.all([1,2].map(()=>new Promise<any>((resolve,reject)=>{
      const worker=new Worker(new URL("./helpers/script-checkpoint-authorize-worker.ts",import.meta.url),{workerData:{dbPath:f.dbPath,input:INPUT},execArgv:["--import","tsx"]});
      worker.once("message",resolve);worker.once("error",reject);worker.once("exit",code=>{if(code!==0)reject(new Error(`checkpoint_worker_exit_${code}`));});
    })));
    assert.equal(results.filter(x=>x.ok).length,1,JSON.stringify(results));
    const check=new Database(f.dbPath,{readonly:true});
    try{assert.equal((check.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='script_generation'").get() as any).n,8);assert.equal((check.prepare("SELECT COUNT(*) n FROM events WHERE type='script_generation_authorized_from_validation_checkpoint'").get() as any).n,1);}finally{check.close();}
  }finally{f.cleanup();}
});
