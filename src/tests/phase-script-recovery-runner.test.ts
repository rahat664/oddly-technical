import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { assertScriptRecoveryCheckpoint, parsePhaseScriptRecoveryArguments, recoveryScriptLedgerPath, validatePhaseScriptRecoveryPaths, AUTHORIZED_SCRIPT_ATTEMPT_2_RUN } from "../core/phase-4c4h-script-recovery-runner.js";
import { initializeScriptGenerationLedger, invocationIdentity, SCRIPT_GENERATION_ATTEMPT_2_LEDGER_ID, SCRIPT_GENERATION_LEDGER_ID, ScriptGenerationLedger, scriptGenerationLedgerIdForBinding } from "../core/script-generation-ledger.js";

function fixture(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"phase-script-recovery-"));
    const isolated=path.join(root,"data","phase-runs","phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df");
    const ledgerDir=path.join(root,"data","phase-ledgers");
    fs.mkdirSync(path.join(isolated,"artifacts"),{recursive:true});fs.mkdirSync(ledgerDir,{recursive:true});
    const stageRunId="11111111-2222-4222-8222-123456789abc";
    const binding={phaseId:"4C.4H",attemptId:"4a42dbdb-121f-4944-8208-86f58c7ba2df",jobId:"2f41f11c-bb62-479e-8d82-6f587ce18c94",stageRunId,
        databasePath:path.join(isolated,"harness.sqlite"),artifactRoot:path.join(isolated,"artifacts"),ledgerPath:recoveryScriptLedgerPath(stageRunId,root)};
    fs.writeFileSync(binding.databasePath,"");
    return {root,binding,cleanup:()=>fs.rmSync(root,{recursive:true,force:true})};
}
const args=(b:ReturnType<typeof fixture>["binding"],confirm="--confirm-live-script-generation-recovery")=>[
    "--phase-id",b.phaseId,"--attempt-id",b.attemptId,"--job-id",b.jobId,"--stage-run-id",b.stageRunId,
    "--database-path",b.databasePath,"--artifact-root",b.artifactRoot,"--script-ledger-path",b.ledgerPath,confirm];

test("recovery ledger is uniquely bound to its new stage-run and parser requires explicit confirmation",()=>{
    const f=fixture();try{
        const parsed=parsePhaseScriptRecoveryArguments(args(f.binding),"--confirm-live-script-generation-recovery",true,f.root);
        assert.deepEqual(parsed,f.binding);
        assert.match(parsed.ledgerPath,new RegExp(`${f.binding.stageRunId}\\.sqlite$`));
        assert.throws(()=>parsePhaseScriptRecoveryArguments(args(f.binding).filter(x=>x!=="--confirm-live-script-generation-recovery"),"--confirm-live-script-generation-recovery",true,f.root),/arguments_incomplete/);
        assert.throws(()=>parsePhaseScriptRecoveryArguments(args(f.binding,"--wrong-confirmation"),"--confirm-live-script-generation-recovery",true,f.root),/unknown_argument/);
    }finally{f.cleanup();}
});

test("recovery path binding rejects substituted ledger and symlinked storage",()=>{
    const f=fixture();try{
        assert.throws(()=>validatePhaseScriptRecoveryPaths({...f.binding,ledgerPath:path.join(path.dirname(f.binding.ledgerPath),"phase-4c4h-script.sqlite")},f.root,true),/path_mismatch/);
        const outside=path.join(f.root,"outside");fs.mkdirSync(outside);
        const link=path.join(f.root,"data","phase-runs","phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df","linked-artifacts");
        fs.symlinkSync(outside,link,process.platform==="win32"?"junction":"dir");
        assert.throws(()=>validatePhaseScriptRecoveryPaths({...f.binding,artifactRoot:link},f.root,true),/path_mismatch|realpath_mismatch/);
    }finally{f.cleanup();}
});

test("attempt 2 is bound only to its exact stage and receives a separate durable ledger identity",()=>{
    const f=fixture();try{
        const binding={...f.binding,stageRunId:AUTHORIZED_SCRIPT_ATTEMPT_2_RUN,ledgerPath:recoveryScriptLedgerPath(AUTHORIZED_SCRIPT_ATTEMPT_2_RUN,f.root)};
        validatePhaseScriptRecoveryPaths(binding,f.root,true);
        assert.equal(scriptGenerationLedgerIdForBinding(binding),SCRIPT_GENERATION_ATTEMPT_2_LEDGER_ID);
        assert.notEqual(SCRIPT_GENERATION_ATTEMPT_2_LEDGER_ID,SCRIPT_GENERATION_LEDGER_ID);
        assert.match(invocationIdentity(binding),/attempt-2:d737da6e-3775-4944-8a77-b518f61f379a/);
        const wrongStageRunId="11111111-2222-4222-8222-123456789abc";
        const wrong={...binding,stageRunId:wrongStageRunId,ledgerPath:recoveryScriptLedgerPath(wrongStageRunId,f.root)};
        const wrongDb=new Database(binding.databasePath);try{assert.throws(()=>assertScriptRecoveryCheckpoint(wrongDb,wrong,true,f.root),/stage_run_not_authorized/);}finally{wrongDb.close();}
        initializeScriptGenerationLedger(binding.ledgerPath,binding);
        const db=new Database(binding.ledgerPath,{readonly:true,fileMustExist:true});
        assert.equal(db.pragma("integrity_check",{simple:true}),"ok");
        assert.deepEqual(db.prepare("SELECT ledger_id,stage_run_id,allowance FROM script_generation_ledger").get(),{ledger_id:SCRIPT_GENERATION_ATTEMPT_2_LEDGER_ID,stage_run_id:AUTHORIZED_SCRIPT_ATTEMPT_2_RUN,allowance:128});
        db.close();
        const ledger=ScriptGenerationLedger.openExisting(binding.ledgerPath,binding);
        assert.deepEqual(ledger.snapshot(),{allowance:128,consumed:0,remaining:128,failed:0,unresolvedAttempts:0,invocationState:"ready"});ledger.close();
    }finally{f.cleanup();}
});
