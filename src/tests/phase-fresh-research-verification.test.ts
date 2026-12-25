import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { beginFreshResearchVerification, runAuthorizedFreshResearchVerification, FRESH_RESEARCH_VERIFICATION_JOB,
    FRESH_RESEARCH_VERIFICATION_ATTEMPT, FRESH_RESEARCH_VERIFICATION_HTTP_LIMIT } from "../core/phase-4c4h-fresh-research-verification.js";

const sourceDb=path.resolve("data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");

async function disposableCopy(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"fresh-research-verification-"));
    const dbPath=path.join(root,"harness.sqlite");
    const live=new Database(sourceDb,{readonly:true,fileMustExist:true});
    try{await live.backup(dbPath);}finally{live.close();}
    const db=new Database(dbPath);
    try{restorePreAttempt8Checkpoint(db);}finally{db.close();}
    return {root,dbPath,cleanup:()=>fs.rmSync(root,{recursive:true,force:true})};
}

/** Reconstruct the pre-verification checkpoint on the disposable copy only. */
function restorePreAttempt8Checkpoint(db:Database.Database){
    db.pragma("foreign_keys=OFF");
    for(const trigger of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[])
        db.exec(`DROP TRIGGER "${trigger.name.replaceAll('"','""')}"`);
    const verificationId="c6127096-93ca-4a83-ae72-b139206dc5c8";
    const researchStageRunId="9f463fab-e663-4439-b222-cb26af0a45dd";
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name:string}[];
    for(const targetColumn of ["run_id","verification_run_id","research_run_id","id"]){
    for(const row of tables){
        const columns=db.prepare(`PRAGMA table_info("${row.name.replaceAll('"','""')}")`).all() as {name:string}[];
        if(columns.some(c=>c.name===targetColumn))db.prepare(`DELETE FROM "${row.name.replaceAll('"','""')}" WHERE "${targetColumn}"=?`).run(verificationId);
    }}
    db.prepare("DELETE FROM stage_runs WHERE id IN (?,?)").run(researchStageRunId,"0f6bf881-35a9-4320-ae33-decd91e41a1f");
    db.prepare("DELETE FROM events WHERE payload_json LIKE ? OR payload_json LIKE ?").run(`%${verificationId}%`,`%${researchStageRunId}%`);
    // Reconstruct the pre-Attempt-8 research-recovery fixture on this copy.
    db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>=8").run(FRESH_RESEARCH_VERIFICATION_JOB);
    db.prepare("DELETE FROM events WHERE job_id=? AND id>=173").run(FRESH_RESEARCH_VERIFICATION_JOB);
    db.prepare("DELETE FROM events WHERE type='phase_4c4h_fresh_verification_started' AND json_extract(payload_json,'$.failedParentStageRunId')=?").run("55a18791-02fe-4977-85de-0cd795db4cf0");
    db.prepare("UPDATE jobs SET status='failed',current_stage='research' WHERE id=?").run(FRESH_RESEARCH_VERIFICATION_JOB);
    db.pragma("foreign_keys=ON");
}

test("guarded fresh verification recovery creates one attempt-8 checkpoint from terminal attempt 7",async()=>{
    const f=await disposableCopy();
    try{
        const db=new Database(f.dbPath);
        try{
            const recovered=beginFreshResearchVerification(db);
            assert.equal(recovered.attempt,8);
            assert.ok(recovered.stageRunId);
            assert.ok(recovered.researchRunId);
            const latest=db.prepare("SELECT id,attempt,status,input_json,output_json FROM stage_runs WHERE job_id=? AND stage='research' ORDER BY attempt DESC LIMIT 1")
                .get(FRESH_RESEARCH_VERIFICATION_JOB) as any;
            assert.equal(latest.id,recovered.stageRunId);
            assert.equal(latest.attempt,8);assert.equal(latest.status,"running");
            assert.equal(JSON.parse(latest.input_json).evidenceReuse.sourceResearchStageRunId,"f7dafab9-c360-45f8-83e8-e629ea04fa29");
            assert.equal(latest.output_json,null);
            assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='research'").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).n,8);
            assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).n,7);
            assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE job_id=? AND type='phase_4c4h_fresh_verification_started'").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).n,2);
        }finally{db.close();}
        const original=new Database(sourceDb,{readonly:true,fileMustExist:true});
        try{assert.equal((original.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='research'").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).n,8);}finally{original.close();}
    }finally{f.cleanup();}
});

test("verification-only runner uses one bounded attempt-8 invocation and fails closed before validation",async()=>{
    const f=await disposableCopy();
    try{
        const binding={phaseId:"4C.4H",attemptId:FRESH_RESEARCH_VERIFICATION_ATTEMPT,jobId:FRESH_RESEARCH_VERIFICATION_JOB,
            databasePath:f.dbPath,artifactRoot:path.join(f.root,"artifacts"),ledgerPath:path.join(f.root,"phase-ledger.sqlite")};
        fs.mkdirSync(binding.artifactRoot);fs.writeFileSync(binding.ledgerPath,"");
        let budgetCalls=0,verifyCalls=0,validationCalls=0;
        const result=await runAuthorizedFreshResearchVerification(binding,{
            validateStorage:()=>{},assertBudget:()=>{},
            openReadOnly:file=>new Database(file,{readonly:true,fileMustExist:true}),openWritable:file=>new Database(file,{fileMustExist:true}),
            lock:async(_root,action)=>action({pid:process.pid,startedAt:new Date().toISOString()}),
            recover:db=>beginFreshResearchVerification(db),
            withBudget:async(_binding,action,options)=>{
                budgetCalls++;
                assert.equal(options?.maxLlmCalls,FRESH_RESEARCH_VERIFICATION_HTTP_LIMIT);
                assert.equal(options?.stageRunId!==undefined,true);assert.equal(options?.invocationId!==undefined,true);
                return action({} as any);
            },
            verify:async()=>{verifyCalls++;
                return {runId:"mock-blocked-verification",gate:{enoughEvidenceForScript:false,gateBlockers:["core_group_unverified:fixture"],groupCount:5,coreGroupIds:["fixture"]},
                    metrics:{total_llm_calls:0}} as any;
            },
            validate:async()=>{validationCalls++;assert.fail("validation must not run for a consumed checkpoint");},
        });
        const final=new Database(f.dbPath,{readonly:true,fileMustExist:true});
        try{
            assert.equal(budgetCalls,1);assert.equal(verifyCalls,1);assert.equal(validationCalls,0);
            assert.equal(result.status,"blocked");
            assert.equal((final.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).status,"failed");
            assert.equal((final.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='research'").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).n,8);
            assert.equal((final.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='running'").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).n,0);
            assert.equal((final.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation'").get(FRESH_RESEARCH_VERIFICATION_JOB) as any).n,7);
        }finally{final.close();}
    }finally{f.cleanup();}
});
