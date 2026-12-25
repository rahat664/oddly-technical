import { openDatabase } from "../db/database.js";
import { runAssetPlanningStage } from "../core/run-asset-planning-stage.js";

const jobId = process.argv.slice(2).find((value) => value !== "--" && !value.startsWith("--"));
if (!jobId) {
    console.error("Usage: pnpm run pipeline:asset-plan -- --id <job-id>");
    process.exitCode = 1;
} else {
    const db = openDatabase();
    try {
        const result = await runAssetPlanningStage(db, jobId);
        console.log("Asset planning pipeline stage\n");
        console.log(`Job: ${jobId}`);
        if (result.status === "completed") {
            const output = result.output;
            console.log(`Source voice QA stage: ${output.bindings.voiceQaStageRunId}`);
            console.log(`Source script stage: ${output.bindings.scriptGenerationStageRunId}`);
            console.log(`Topic candidate: ${output.bindings.topicCandidateId ?? "none"}`);
            console.log(`VisualPotential present: ${output.creativeContext.visualPotential ? "yes" : "no"}`);
            console.log(`Duration: ${output.video.durationSeconds.toFixed(2)}s`);
            console.log(`Scene count: ${output.scenes.length}`);
            for (const [index, scene] of output.scenes.entries()) console.log(`Scene ${index + 1} | ${scene.narration.startSeconds.toFixed(2)}-${scene.narration.endSeconds.toFixed(2)} | ${scene.visual.type} | ${scene.purpose}`);
            console.log(`Current stage: ${result.job?.current_stage ?? "none"}`);
        } else {
            console.error(`Asset planning failed: ${result.error}`);
            process.exitCode = 1;
        }
    } finally { db.close(); }
}
