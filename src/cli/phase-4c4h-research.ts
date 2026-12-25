import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseAuthorizedPhaseArguments } from "../core/phase-4c4h-bound-execution.js";
import { runAuthorizedPhaseResearch } from "../core/phase-4c4h-research-runner.js";

export const PHASE_RESEARCH_USAGE=`Phase-bound existing-job research runner:
pnpm run phase:4c4h:research -- --phase-id 4C.4H --attempt-id <id> --job-id <id> --stage-run-id <id> --database-path <absolute-path> --artifact-root <absolute-path> --ledger-path <absolute-path> --confirm-live-research

Executes one research-stage invocation (one round, at most three source-fetch candidates), with the existing durable ledger and DENSO one-request guard. It never runs research validation or downstream stages. NOT AUTHORIZED IN PHASE 4C.4H.10F. Requires separate future user authorization.`;

export async function main(args=process.argv.slice(2),out=console.log,err=console.error):Promise<number> {
    if(args.includes("--help")){out(PHASE_RESEARCH_USAGE);return 0;}
    if(args.filter(value=>value==="--confirm-live-research").length!==1){err("Explicit live-research confirmation is required. This command was not run.");return 2;}
    try{
        const binding=parseAuthorizedPhaseArguments(args.filter(value=>value!=="--confirm-live-research"));
        const result=await runAuthorizedPhaseResearch(binding);
        if(result.status==="completed")out(JSON.stringify({status:"completed",researchRunId:result.output.researchRunId,verificationRunId:result.output.verificationRunId,
            currentStage:result.job?.current_stage,validationExecuted:false},null,2));
        else {out(JSON.stringify(result,null,2));if(result.status!=="blocked")return 1;}
        return 0;
    }catch(error){err(error instanceof Error?error.message:String(error));return 1;}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)process.exitCode=await main();
