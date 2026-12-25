import { parseAuthorizedPhaseArguments } from "../core/phase-4c4h-bound-execution.js";
import { runAuthorizedScriptEvidenceRecovery } from "../core/phase-4c4h-script-recovery.js";

const args=process.argv.slice(2).filter(value=>value!=="--");
const confirmations=args.filter(value=>value==="--confirm-live-script-evidence-recovery").length;
if(confirmations!==1){console.error("phase_script_evidence_recovery_confirmation_required");process.exitCode=1;}
else try{
    const binding=parseAuthorizedPhaseArguments(args.filter(value=>value!=="--confirm-live-script-evidence-recovery"));
    const result=await runAuthorizedScriptEvidenceRecovery(binding);
    const finalJob=result.validation?.job??(result.research.status==="completed"?result.research.job:undefined);
    console.log(JSON.stringify({researchStageRunId:result.researchStageRunId,addedClaims:result.addedClaims,research:result.research.status,
        researchError:result.research.status==="failed"?result.research.error:undefined,
        validation:result.validation?.status,validationError:result.validation?.status==="failed"?result.validation.error:undefined,
        currentStage:finalJob?.current_stage},null,2));
    if(result.research.status!=="completed"||result.validation?.status!=="completed")process.exitCode=1;
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
