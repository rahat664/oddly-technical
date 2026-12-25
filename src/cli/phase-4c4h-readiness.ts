import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseAuthorizedPhaseArguments } from "../core/phase-4c4h-bound-execution.js";
import { runPhaseBoundReadiness } from "../core/phase-4c4h-readiness.js";

export const PHASE_READINESS_USAGE=`Readiness-only (no spawn, no inference):
pnpm run phase:4c4h:readiness -- --phase-id 4C.4H --attempt-id <id> --job-id <id> --stage-run-id <id> --database-path <absolute-path> --artifact-root <absolute-path> --ledger-path <absolute-path> --confirm-live-provider-requests

NOT AUTHORIZED IN PHASE 4C.4H.10F. Requires separate future user authorization.`;

export async function main(args=process.argv.slice(2),out=console.log,err=console.error):Promise<number> {
    if(args.includes("--help")){out(PHASE_READINESS_USAGE);return 0;}
    if(args.filter(value=>value==="--confirm-live-provider-requests").length!==1){err("Explicit live-readiness confirmation is required. This command was not run.");return 2;}
    try{
        const binding=parseAuthorizedPhaseArguments(args.filter(value=>value!=="--confirm-live-provider-requests"));
        const result=await runPhaseBoundReadiness(binding);
        out(JSON.stringify({listenerIdentity:result.listenerIdentity,healthVerified:result.readiness.healthVerified,expectedModel:result.readiness.expectedModel,
            loadedModels:result.readiness.loadedModels,inferenceTested:result.readiness.inferenceTested,ledgerBefore:result.before,ledgerAfter:result.after},null,2));
        return 0;
    }catch(error){err(error instanceof Error?error.message:String(error));return 1;}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)process.exitCode=await main();
