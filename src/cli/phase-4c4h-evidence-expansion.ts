import { parseAuthorizedPhaseArguments } from "../core/phase-4c4h-bound-execution.js";
import { runAuthorizedTargetedEvidenceExpansion } from "../core/phase-4c4h-evidence-expansion-runner.js";

const args=process.argv.slice(2).filter(value=>value!=="--");
const confirmation="--confirm-targeted-evidence-expansion";
if(args.filter(value=>value===confirmation).length!==1){console.error("targeted_evidence_expansion_confirmation_required");process.exitCode=1;}
else try{
    const binding=parseAuthorizedPhaseArguments(args.filter(value=>value!==confirmation));
    const result=await runAuthorizedTargetedEvidenceExpansion(binding);
    const finalJob=result.validation?.job??(result.research.status==="completed"?result.research.job:undefined);
    console.log(JSON.stringify({researchStageRunId:result.researchStageRunId,research:result.research.status,
        researchError:result.research.status==="failed"?result.research.error:undefined,
        extractedClaimCount:result.extractedClaimCount,addedClaims:result.addedClaims,
        validation:result.validation?.status,validationError:result.validation?.status==="failed"?result.validation.error:undefined,
        currentStage:finalJob?.current_stage},null,2));
    if(result.research.status!=="completed"||result.validation?.status!=="completed")process.exitCode=1;
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
