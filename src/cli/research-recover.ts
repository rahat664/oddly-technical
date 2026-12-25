import { openDatabase } from "../db/database.js";
import { reworkUnexecutedResearchValidationToResearch, reworkCompletedResearchValidationToResearch, RESEARCH_REWORK_RECOVERY_REASONS } from "../db/stages.js";

const args=process.argv.slice(2);
const jobId=args[0]==="--id" ? args[1] : args[0];
const reasonArg=args.includes("--reason") ? args[args.indexOf("--reason")+1] : undefined;
const reason=(reasonArg ?? "research_rework_no_effective_discovery") as typeof RESEARCH_REWORK_RECOVERY_REASONS[number];
if(!jobId){console.error("Usage: pnpm run research:recover -- <job-id> [--reason research_rework_no_effective_discovery]");process.exitCode=1;}
else { const db=openDatabase(); try { const job=reason==="research_rework_no_meaningful_coverage" ? reworkCompletedResearchValidationToResearch(db,jobId,reason) : reworkUnexecutedResearchValidationToResearch(db,jobId,reason); const stage=db.prepare("SELECT id,attempt FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string;attempt:number}|undefined; console.log(`Research recovery created\n\nJob: ${job.id}\nNew research stage run: ${stage?.id ?? "unknown"}\nResearch attempt: ${stage?.attempt ?? "unknown"}\nCurrent stage: ${job.current_stage}\nJob status: ${job.status}`); } catch(error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode=1; } finally { db.close(); } }
