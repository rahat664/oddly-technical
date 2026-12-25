import { assertOrdinaryScriptCliTarget } from "../core/phase-4c4h-script-runner.js";

const jobId = process.argv.slice(2).find(value => value !== "--" && !value.startsWith("--"));
if (jobId) {
    try {
        assertOrdinaryScriptCliTarget(jobId);
        await import("./pipeline-script.js");
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
} else {
    await import("./pipeline-script.js");
}
