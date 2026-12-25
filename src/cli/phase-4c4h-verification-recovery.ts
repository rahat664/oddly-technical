import { runAuthorizedVerificationRecovery, validateVerificationRecoveryBinding, VERIFICATION_RECOVERY_HTTP_LIMIT } from "../core/phase-4c4h-verification-recovery-runner.js";

const args=process.argv.slice(2).filter(value=>value!=="--");
const flags={"--phase-id":"phaseId","--attempt-id":"attemptId","--job-id":"jobId","--stage-run-id":"stageRunId","--database-path":"databasePath","--artifact-root":"artifactRoot","--ledger-path":"ledgerPath"} as const;
const values:Record<string,string>={};let confirmed=0;
try{
    for(let i=0;i<args.length;i++){
        const token=args[i]!;
        if(token==="--confirm-verification-recovery"){confirmed++;continue;}
        const [flag,inline]=token.split("=",2),key=flags[flag as keyof typeof flags];
        if(!key)throw new Error(`unknown_argument:${flag}`);
        const value=inline??args[++i];
        if(!value||value.startsWith("--")||values[key])throw new Error("verification_recovery_arguments_invalid");
        values[key]=value;
    }
    if(confirmed!==1||Object.keys(values).length!==Object.keys(flags).length)throw new Error("verification_recovery_confirmation_or_binding_missing");
    const binding=values as unknown as Parameters<typeof validateVerificationRecoveryBinding>[0];
    validateVerificationRecoveryBinding(binding);
    const result=await runAuthorizedVerificationRecovery(binding);
    console.log(JSON.stringify({status:result.status,researchRunId:result.researchRunId,verificationRunId:result.verification.runId,
        gate:result.verification.gate,providerOperations:result.verification.metrics.total_llm_calls,requestLimit:VERIFICATION_RECOVERY_HTTP_LIMIT,
        validation:result.validation?.status??null,currentStage:result.validation?.job?.current_stage??("research" in result&&"job" in result.research?result.research.job?.current_stage??null:"research")},null,2));
    if(result.status!=="completed")process.exitCode=1;
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
