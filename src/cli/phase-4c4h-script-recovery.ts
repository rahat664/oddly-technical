import { parsePhaseScriptRecoveryArguments, runAuthorizedPhaseScriptRecovery } from "../core/phase-4c4h-script-recovery-runner.js";

try{
    const binding=parsePhaseScriptRecoveryArguments(process.argv.slice(2),"--confirm-live-script-generation-recovery");
    const result=await runAuthorizedPhaseScriptRecovery(binding);
    console.log(JSON.stringify({stageRunId:binding.stageRunId,status:result.result.status,error:result.result.status==="failed"?result.result.error:undefined,
        scriptId:result.result.status==="completed"?result.result.output.scriptId:undefined,ledger:result.ledger},null,2));
    if(result.result.status!=="completed")process.exitCode=1;
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
