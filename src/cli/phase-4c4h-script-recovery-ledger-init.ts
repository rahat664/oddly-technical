import Database from "better-sqlite3";
import { initializeScriptGenerationLedger } from "../core/script-generation-ledger.js";
import { assertScriptRecoveryCheckpoint, parsePhaseScriptRecoveryArguments } from "../core/phase-4c4h-script-recovery-runner.js";

try{
    const binding=parsePhaseScriptRecoveryArguments(process.argv.slice(2),"--confirm-create-script-recovery-ledger",true);
    const db=new Database(binding.databasePath,{readonly:true,fileMustExist:true});
    try{assertScriptRecoveryCheckpoint(db,binding,true);}finally{db.close();}
    initializeScriptGenerationLedger(binding.ledgerPath,{phaseId:binding.phaseId,attemptId:binding.attemptId,jobId:binding.jobId,stageRunId:binding.stageRunId});
    const verify=new Database(binding.ledgerPath,{readonly:true,fileMustExist:true});
    try{if(verify.pragma("integrity_check",{simple:true})!=="ok")throw new Error("phase_script_recovery_ledger_integrity_failed");
        const row=verify.prepare("SELECT phase_id,attempt_id,job_id,stage_run_id,allowance FROM script_generation_ledger").get() as {phase_id:string;attempt_id:string;job_id:string;stage_run_id:string;allowance:number}|undefined;
        if(!row||row.phase_id!==binding.phaseId||row.attempt_id!==binding.attemptId||row.job_id!==binding.jobId||row.stage_run_id!==binding.stageRunId||row.allowance!==128)throw new Error("phase_script_recovery_ledger_binding_invalid");
        console.log(JSON.stringify({initialized:true,path:binding.ledgerPath,identity:row,admissions:0},null,2));
    }finally{verify.close();}
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
