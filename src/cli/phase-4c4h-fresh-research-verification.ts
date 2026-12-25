import path from "node:path";
import { runAuthorizedFreshResearchVerification, FRESH_RESEARCH_VERIFICATION_ATTEMPT, FRESH_RESEARCH_VERIFICATION_JOB } from "../core/phase-4c4h-fresh-research-verification.js";
import { PHASE_4C4H_LEDGER_PATH } from "../core/research-phase-ledger.js";

const args=process.argv.slice(2);
if(args.length!==1||args[0]!=="--confirm-bounded-verification"){
    console.error("Usage: node --import tsx src/cli/phase-4c4h-fresh-research-verification.ts --confirm-bounded-verification");
    process.exitCode=1;
} else {
    const root=process.cwd();
    const phaseAttempt=FRESH_RESEARCH_VERIFICATION_ATTEMPT;
    const binding={phaseId:"4C.4H",attemptId:phaseAttempt,jobId:FRESH_RESEARCH_VERIFICATION_JOB,
        databasePath:path.resolve(root,"data","phase-runs",`phase-4c4h-${phaseAttempt}`,"harness.sqlite"),
        artifactRoot:path.resolve(root,"data","phase-runs",`phase-4c4h-${phaseAttempt}`,"artifacts"),
        ledgerPath:PHASE_4C4H_LEDGER_PATH};
    try {
        const outcome=await runAuthorizedFreshResearchVerification(binding);
        console.log(JSON.stringify(outcome,(key,value)=>key==="job"?undefined:value,2));
    } catch(error) {
        console.error(error instanceof Error?error.message:String(error));
        process.exitCode=1;
    }
}
