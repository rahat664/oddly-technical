import { openDatabase } from "../db/database.js";
import { seedReviewedCanonicalSource } from "../core/research-source-seed.js";

function arg(name:string):string|undefined { const i=process.argv.indexOf(name); const value=i>=0 ? process.argv[i+1] : undefined; return value && !value.startsWith("--") ? value : undefined; }
const jobId=arg("--id");
const url=arg("--url");
const reason=arg("--reason") ?? "reviewed_canonical_source";
if(!jobId || !url) { console.error("Usage: research:seed-source -- --id <job-id> --url <https-url> [--reason <reason>]"); process.exitCode=1; }
else {
    const db=openDatabase();
    try { const seed=seedReviewedCanonicalSource(db,jobId,url,reason); console.log(`Reviewed source seed registered\nID: ${seed.id}\nResearch stage: ${seed.researchStageRunId}\nURL: ${seed.normalizedUrl}\nPermission: ${seed.permissionStatus}`); }
    catch(error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode=1; }
    finally { db.close(); }
}

