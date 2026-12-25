import { openDatabase } from "../db/database.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";

const jobId=process.argv[2];
if(!jobId){console.error("Usage: pnpm run pipeline:research-validation -- <job-id>");process.exitCode=1;}
else {
    const db=openDatabase();
    try {
        const result=await runResearchValidationStage(db,jobId);
        console.log("Research validation pipeline stage");
        console.log(`Job: ${jobId}`);
        if(result.status==="completed"){
            console.log(`Research stage run: ${result.output.researchStageRunId}`);
            console.log(`Research run: ${result.output.researchRunId}`);
            console.log(`Verification run: ${result.output.verificationRunId}`);
            console.log("Validation: PASS");
            console.log(`Verified groups: ${result.output.scriptEvidence.verifiedGroupIds.length}`);
            console.log(`Excluded groups: ${result.output.scriptEvidence.excludedGroupIds.length}`);
            console.log(`Script-safe claims: ${result.output.scriptEvidence.claims.length}`);
            console.log("Stage output: saved");
            console.log("Advanced: research_validation -> script_generation");
            console.log(`Current stage: ${result.job?.current_stage ?? "none"}`);
        } else {
            console.log(`Validation: FAIL\nStage output: not saved\nAdvanced: NO\nReason: ${result.error}`);
            process.exitCode=1;
        }
    } finally { db.close(); }
}
