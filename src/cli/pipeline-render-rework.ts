import { openDatabase } from "../db/database.js";
import { reworkRenderQaToRender, RENDER_REWORK_REASONS, type RenderReworkReason } from "../db/stages.js";

const arg = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const jobId = arg("--id");
const reason = arg("--reason") ?? "visual_fidelity";
if (!jobId) { console.error("Usage: pnpm run pipeline:render-rework -- --id <job-id> --reason visual_fidelity"); process.exitCode = 1; }
else if (!RENDER_REWORK_REASONS.includes(reason as RenderReworkReason)) { console.error("Unsupported render rework reason"); process.exitCode = 1; }
else { const db = openDatabase(); try { const job = reworkRenderQaToRender(db, jobId, reason as RenderReworkReason); const row = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='render' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string}|undefined; console.log(`Render rework opened\n\nJob: ${jobId}\nNew render run: ${row?.id ?? "unknown"}\nReason: ${reason}\nCurrent stage: ${job.current_stage}`); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; } finally { db.close(); } }
