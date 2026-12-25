import { openDatabase } from "../db/database.js";
import { reworkScriptGenerationToResearch, SCRIPT_RESEARCH_REWORK_REASONS } from "../db/stages.js";

function arg(name: string): string | undefined { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; }
const jobId = arg("--id");
const reason = arg("--reason") ?? "insufficient_script_evidence_for_duration";
if (!jobId) { console.error("Missing required argument: --id"); process.exitCode = 1; }
else if (!SCRIPT_RESEARCH_REWORK_REASONS.includes(reason as typeof SCRIPT_RESEARCH_REWORK_REASONS[number])) { console.error("Unsupported rework reason"); process.exitCode = 1; }
else { const db = openDatabase(); try { const job = reworkScriptGenerationToResearch(db, jobId, reason as typeof SCRIPT_RESEARCH_REWORK_REASONS[number]); const stage = db.prepare("SELECT id,attempt FROM stage_runs WHERE job_id=? AND stage='research' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string;attempt:number}|undefined; console.log(`Research rework created\n\nJob: ${job.id}\nNew research stage run: ${stage?.id ?? "unknown"}\nResearch attempt: ${stage?.attempt ?? "unknown"}\nCurrent stage: ${job.current_stage}\nJob status: ${job.status}`); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; } finally { db.close(); } }
