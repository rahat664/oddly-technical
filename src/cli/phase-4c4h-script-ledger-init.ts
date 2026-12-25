import Database from "better-sqlite3";
import { pathToFileURL } from "node:url";
import { assertScriptCheckpoint, parsePhaseScriptLedgerInitArguments } from "../core/phase-4c4h-script-runner.js";
import { initializeScriptGenerationLedger } from "../core/script-generation-ledger.js";

export function main(args = process.argv.slice(2)): number {
    if (args.includes("--help")) {
        console.log("Usage: phase:4c4h:script-ledger:init -- --phase-id <id> --attempt-id <id> --job-id <id> --stage-run-id <id> --database-path <absolute> --artifact-root <absolute> --script-ledger-path <absolute> --confirm-create-script-ledger");
        return 0;
    }
    try {
        const binding = parsePhaseScriptLedgerInitArguments(args);
        const db = new Database(binding.databasePath, { readonly: true, fileMustExist: true });
        try { assertScriptCheckpoint(db, binding); } finally { db.close(); }
        initializeScriptGenerationLedger(binding.ledgerPath, binding);
        console.log("Script ledger initialized for the exact bound invocation. No provider request was made.");
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
