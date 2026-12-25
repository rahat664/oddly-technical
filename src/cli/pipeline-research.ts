import { openDatabase } from "../db/database.js";
import { runResearchStage } from "../core/run-research-stage.js";

const jobId=process.argv.slice(2).find(value=>value!=="--");
if(!jobId){console.error("Usage: pnpm run pipeline:research -- <job-id>");process.exitCode=1;}
else {const db=openDatabase();runResearchStage(db,jobId).then(result=>{
    if(result.status==="completed")console.log(`Research pipeline stage\n\nJob: ${result.job?.id}\nResearch run: ${result.output.researchRunId}\nVerification run: ${result.output.verificationRunId}\nResearch gate: PASS\nStage output: saved\nAdvanced: research -> research_validation\nCurrent stage: ${result.job?.current_stage}`);
    else if(result.status==="blocked")console.log(`Research gate: FAIL\nStage output: not saved\nAdvanced: NO\nCurrent stage: research\nStop: ${result.stopReason}\nBlockers:\n${result.blockers.map(blocker=>`  ${blocker}`).join("\n")}`);
    else {console.error(`Research stage failed: ${result.error}`);process.exitCode=1;}
}).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}).finally(()=>db.close());}
