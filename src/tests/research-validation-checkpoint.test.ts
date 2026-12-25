import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { runWithoutPipelineAdvance } from "../core/stage-execution-context.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { finalizeResearchValidationCheckpoint } from "../db/stages.js";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import Database from "better-sqlite3";

async function passingCheckpoint(db:Database.Database){
    const result=await runWithoutPipelineAdvance(()=>import("../core/run-research-validation-stage.js").then(m=>m.runResearchValidationStage(db,"job")));
    assert.equal(result.status,"completed");
    assert.equal(result.stageRunId,"validation-stage");
    assert.equal(result.output.validation.passed,true);
    const eventId=appendResearchEvent(db,"job","phase_4c4h_fresh_validation_completed",{
        researchStageRunId:"research-stage",validationStageRunId:"research-stage",verificationRunId:"verification",
        validationPassed:true,scriptClaimIds:result.output.scriptEvidence.claims.map(c=>c.claimId),pipelineAdvanceSuppressed:true,scriptStageCreated:false,
    });
    return {eventId,output:result.output};
}

function finalize(db:Database.Database,eventId:number,overrides:Partial<{jobId:string;researchStageRunId:string;validationStageRunId:string;verificationRunId:string}>={}){
    return finalizeResearchValidationCheckpoint(db,{jobId:"job",researchStageRunId:"research-stage",validationStageRunId:"validation-stage",
        verificationRunId:"verification",completionAuditEventId:eventId,...overrides});
}

test("checkpoint-only finalization completes the validation row and appends an audit correction without advancing",async()=>{
    const db=researchValidationFixture();
    try{
        const {eventId}=await passingCheckpoint(db);
        const original=(db.prepare("SELECT payload_json FROM events WHERE id=?").get(eventId) as {payload_json:string}).payload_json;
        const result=finalize(db,eventId);
        assert.equal(result.status,"completed");assert.equal(result.alreadyFinalized,false);
        assert.equal((db.prepare("SELECT status,output_json,finished_at FROM stage_runs WHERE id='validation-stage'").get() as any).status,"completed");
        assert.ok((db.prepare("SELECT finished_at FROM stage_runs WHERE id='validation-stage'").get() as any).finished_at);
        assert.deepEqual(db.prepare("SELECT status,current_stage FROM jobs WHERE id='job'").get(),{status:"running",current_stage:"research_validation"});
        assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE stage='script_generation'").get() as any).n,0);
        assert.equal((db.prepare("SELECT payload_json FROM events WHERE id=?").get(eventId) as any).payload_json,original);
        const audit=JSON.parse((db.prepare("SELECT payload_json FROM events WHERE id=?").get(result.auditEventId) as any).payload_json);
        assert.equal(audit.action,"research_validation_checkpoint_finalized");
        assert.equal(audit.originalCompletionAuditEventId,eventId);
        assert.equal(audit.previouslyRecordedValue,"research-stage");
        assert.equal(audit.correctValue,"validation-stage");
        assert.equal(audit.auditReferenceCorrected,true);
        assert.equal(audit.completionMode,"checkpoint_only_no_pipeline_advance");
        assert.equal(audit.scriptStageCreated,false);
    }finally{db.close();}
});

test("concurrent finalizers on separate SQLite connections commit one correction",async()=>{
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),"research-validation-finalize-race-"));
    const dbPath=path.join(directory,"harness.sqlite");
    const db=researchValidationFixture(new Database(dbPath));
    try{
        const {eventId}=await passingCheckpoint(db);
        db.close();
        const input={jobId:"job",researchStageRunId:"research-stage",validationStageRunId:"validation-stage",verificationRunId:"verification",completionAuditEventId:eventId};
        const results=await Promise.all([1,2].map(()=>new Promise<any>((resolve,reject)=>{
            const worker=new Worker(new URL("./helpers/research-validation-checkpoint-worker.ts",import.meta.url),{workerData:{dbPath,input},execArgv:["--import","tsx"]});
            worker.once("message",resolve);worker.once("error",reject);worker.once("exit",code=>{if(code!==0)reject(new Error(`finalizer_worker_exit_${code}`));});
        })));
        assert.ok(results.every(x=>x.ok),JSON.stringify(results));
        assert.equal(results.filter(x=>x.result.alreadyFinalized===false).length,1);
        assert.equal(results.filter(x=>x.result.alreadyFinalized===true).length,1);
        assert.equal(results[0].result.auditEventId,results[1].result.auditEventId);
        const check=new Database(dbPath,{readonly:true});
        try{assert.equal((check.prepare("SELECT COUNT(*) n FROM events WHERE type='research_validation_checkpoint_finalized'").get() as any).n,1);}finally{check.close();}
    }finally{try{db.close();}catch{} fs.rmSync(directory,{recursive:true,force:true});}
});

test("wrong stage, research, verification, or completion-event identities fail closed",async()=>{
    const db=researchValidationFixture();
    try{
        const {eventId}=await passingCheckpoint(db);
        assert.throws(()=>finalize(db,eventId,{validationStageRunId:"research-stage"}),/stage_identity_mismatch/u);
        assert.throws(()=>finalize(db,eventId,{researchStageRunId:"wrong-research"}),/output_binding_mismatch/u);
        assert.throws(()=>finalize(db,eventId,{verificationRunId:"wrong-verification"}),/output_binding_mismatch/u);
        assert.throws(()=>finalize(db,eventId+100),/completion_event_missing/u);
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='validation-stage'").get() as any).status,"running");
    }finally{db.close();}
});

test("failed validation output cannot be finalized",async()=>{
    const db=researchValidationFixture();
    try{
        const {eventId}=await passingCheckpoint(db);
        const output=JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id='validation-stage'").get() as any).output_json);
        output.validation={passed:false,enoughEvidenceForScript:false,blockers:["fixture_blocker"]};
        db.prepare("UPDATE stage_runs SET output_json=? WHERE id='validation-stage'").run(JSON.stringify(output));
        assert.throws(()=>finalize(db,eventId),/invalid_value|Too big/u);
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id='validation-stage'").get() as any).status,"running");
    }finally{db.close();}
});

test("audit insertion failure rolls back the stage completion",async()=>{
    const db=researchValidationFixture();
    try{
        const {eventId}=await passingCheckpoint(db);
        db.exec("CREATE TRIGGER reject_checkpoint_audit BEFORE INSERT ON events WHEN NEW.type='research_validation_checkpoint_finalized' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END");
        assert.throws(()=>finalize(db,eventId),/fixture audit failure/u);
        assert.equal((db.prepare("SELECT status,finished_at FROM stage_runs WHERE id='validation-stage'").get() as any).status,"running");
        assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE type='research_validation_checkpoint_finalized'").get() as any).n,0);
    }finally{db.close();}
});
