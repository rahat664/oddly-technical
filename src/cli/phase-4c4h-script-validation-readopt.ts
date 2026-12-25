import path from "node:path";
import Database from "better-sqlite3";
import { recoverFailedOptionalResearchToScript } from "../db/stages.js";
import { SCRIPT_GENERATION_REPO_ROOT } from "../core/script-generation-ledger.js";

const JOB_ID="2f41f11c-bb62-479e-8d82-6f587ce18c94";
const FAILED_RESEARCH_STAGE_RUN_ID="daf02043-ed7f-4025-83f5-6d34550f0552";
const PASSING_VALIDATION_STAGE_RUN_ID="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5";
const CONFIRM="--confirm-readopt-prior-validation";

function main(args:string[]):number{
    if(args.length===1&&args[0]==="--help"){
        console.log(`Usage: phase:4c4h:script-validation:readopt -- ${CONFIRM}`);
        console.log("Creates one guarded attempt-3 script checkpoint from the exact existing passing validation; performs no provider requests.");
        return 0;
    }
    if(args.length!==1||args[0]!==CONFIRM){console.error("phase_script_validation_readopt_confirmation_required");return 1;}
    const databasePath=path.resolve(SCRIPT_GENERATION_REPO_ROOT,"data","phase-runs","phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df","harness.sqlite");
    const db=new Database(databasePath,{fileMustExist:true});
    try{
        const recovered=recoverFailedOptionalResearchToScript(db,JOB_ID,FAILED_RESEARCH_STAGE_RUN_ID,PASSING_VALIDATION_STAGE_RUN_ID);
        console.log(JSON.stringify({recovered:true,jobId:JOB_ID,stageRunId:recovered.scriptStageRunId,attempt:3,status:recovered.job.status,currentStage:recovered.job.current_stage,
            validationStageRunId:PASSING_VALIDATION_STAGE_RUN_ID,verificationAbandoned:recovered.verificationAbandoned,providerRequests:0},null,2));
        return 0;
    }catch(error){console.error(error instanceof Error?error.message:String(error));return 1;}
    finally{db.close();}
}

process.exitCode=main(process.argv.slice(2));
