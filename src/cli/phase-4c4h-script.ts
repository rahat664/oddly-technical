import { pathToFileURL } from "node:url";
import { parsePhaseScriptArguments, runAuthorizedPhaseScript } from "../core/phase-4c4h-script-runner.js";

export async function main(args = process.argv.slice(2)): Promise<number> {
    if (args.includes("--help")) {
        console.log("Usage: phase:4c4h:script -- --phase-id <id> --attempt-id <id> --job-id <id> --stage-run-id <id> --database-path <absolute> --artifact-root <absolute> --script-ledger-path <absolute> --confirm-live-script-generation");
        return 0;
    }
    try {
        const binding = parsePhaseScriptArguments(args);
        const { result, readiness, ledger } = await runAuthorizedPhaseScript(binding);
        console.log(JSON.stringify({ stageRunId: binding.stageRunId, status: result.status, error: result.status === "failed" ? result.error : undefined, readiness, ledger }, null, 2));
        return result.status === "completed" ? 0 : 1;
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = await main();
}
