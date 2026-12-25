import { openDatabase } from "../db/database.js";
import { runVoiceGenerationStage } from "../core/run-voice-generation-stage.js";

const jobId = process.argv.slice(2).find(value => value !== "--" && !value.startsWith("--"));
if (!jobId) { console.error("Usage: pnpm run pipeline:voice -- <job-id>"); process.exitCode = 1; }
else {
    const db = openDatabase();
    try {
        const result = await runVoiceGenerationStage(db, jobId);
        console.log("Voice generation pipeline stage\n");
        console.log(`Job: ${jobId}`);
        if (result.status === "completed") {
            console.log(`Script generation lineage: ${result.output.bindings.scriptGenerationStageRunId}`);
            console.log(`Script approval lineage: ${result.output.bindings.scriptApprovalStageRunId}`);
            console.log(`Provider: ${result.output.provider.name} ${result.output.provider.packageVersion}`);
            console.log(`Voice: ${result.output.provider.voice}`);
            console.log(`Duration: ${result.output.audio.durationSeconds.toFixed(2)}s`);
            console.log(`Artifact: ${result.output.audio.path}`);
            console.log(`SHA-256: ${result.output.audio.sha256}`);
            console.log(`Current stage: ${result.job?.current_stage ?? "none"}`);
        } else { console.error(`Voice generation failed: ${result.error}`); process.exitCode = 1; }
    } finally { db.close(); }
}
