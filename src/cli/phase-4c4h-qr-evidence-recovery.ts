import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseAuthorizedPhaseArguments } from "../core/phase-4c4h-bound-execution.js";
import { runAuthorizedQrEvidenceRecovery } from "../core/phase-4c4h-targeted-research-recovery.js";

export async function main(args=process.argv.slice(2),out=console.log,err=console.error):Promise<number> {
    if(args.includes("--help")) { out("Runs one guarded, source-reuse QR evidence reverification with a 20-request cap and zero discovery/source-fetch networking."); return 0; }
    if(args.filter(value=>value==="--confirm-live-research").length!==1) { err("Explicit live-research confirmation is required. No recovery was started."); return 2; }
    try {
        const binding=parseAuthorizedPhaseArguments(args.filter(value=>value!=="--confirm-live-research"));
        const result=await runAuthorizedQrEvidenceRecovery(binding);
        const researchJob=result.research.status==="blocked"?undefined:result.research.job;
        out(JSON.stringify({status:result.research.status,researchStageRunId:result.researchStageRunId,
            verificationRunId:result.research.status==="completed"?result.research.output.verificationRunId:result.research.status==="blocked"?result.research.verificationRunId:null,
            validationStatus:result.validation?.status??null,jobStatus:result.validation?.job?.status??researchJob?.status??null,
            currentStage:result.validation?.job?.current_stage??researchJob?.current_stage??null,
            providerHttpCeiling:20,discoveryNetworkCeiling:0,sourceFetch:false},null,2));
        return result.research.status==="completed" && result.validation?.status!=="failed" ? 0 : 1;
    } catch(error) { err(error instanceof Error?error.message:String(error)); return 1; }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode=await main();
