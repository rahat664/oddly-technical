import path from "node:path";
import fs from "node:fs";
import Database from "better-sqlite3";
import { pathToFileURL } from "node:url";
import { assertResearchValidationOutput, authorizeScriptGenerationFromValidationCheckpoint } from "../db/stages.js";
import { ResearchPhaseLedger } from "../core/research-phase-ledger.js";

const PHASE_ATTEMPT_ID = "4a42dbdb-121f-4944-8208-86f58c7ba2df";
const JOB_ID = "2f41f11c-bb62-479e-8d82-6f587ce18c94";
const RESEARCH_STAGE_RUN_ID = "9f463fab-e663-4439-b222-cb26af0a45dd";
const VALIDATION_STAGE_RUN_ID = "0f6bf881-35a9-4320-ae33-decd91e41a1f";
const VALIDATION_OUTPUT_SHA256 = "205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d";
const VERIFICATION_ID = "c6127096-93ca-4a83-ae72-b139206dc5c8";
const CHECKPOINT_EVENT_ID = 172;
const CLAIM_IDS = [
  "fd21cec5-44a1-4fa3-90a1-d3b7139a2307",
  "c7fcb030-ee88-48a8-b3d0-21def2cd79b3",
  "715d3df8-19c0-4aa1-8350-8fd0b6d8df06",
  "68fec69a-c1cb-4e42-b62b-82eee35461c7",
  "1d4b2f90-b1b8-4c75-87fb-c91e6657a417",
];

export function main(args = process.argv.slice(2)): number {
  if (args.includes("--help")) {
    console.log("Usage: phase:4c4h:script-checkpoint:authorize -- --database-path <absolute> --confirm-forward-script-generation");
    return 0;
  }
  try {
    const filtered = args[0] === "--" ? args.slice(1) : args;
    let databasePath: string | undefined;
    let confirmed = false;
    for (let i = 0; i < filtered.length; i++) {
      const arg = filtered[i]!;
      if (arg === "--confirm-forward-script-generation") { if (confirmed) throw new Error("script_checkpoint_confirmation_duplicate"); confirmed = true; continue; }
      const [flag, inline] = arg.split("=", 2);
      if (flag !== "--database-path" || databasePath) throw new Error("script_checkpoint_argument_invalid");
      databasePath = inline ?? filtered[++i];
      if (!databasePath || databasePath.startsWith("--") || !path.isAbsolute(databasePath)) throw new Error("script_checkpoint_database_path_invalid");
    }
    if (!confirmed || !databasePath) throw new Error("script_checkpoint_confirmation_or_path_missing");
    const canonicalPath = path.resolve(process.cwd(), "data", "phase-runs", `phase-4c4h-${PHASE_ATTEMPT_ID}`, "harness.sqlite");
    if (path.resolve(databasePath).toLowerCase() !== canonicalPath.toLowerCase()) throw new Error("script_checkpoint_database_binding_mismatch");
    const artifactRoot=path.dirname(canonicalPath)+path.sep+"artifacts";
    if(fs.existsSync(path.join(artifactRoot,".phase-4c4h-research-invocation.lock")))throw new Error("script_checkpoint_research_invocation_lock_present");
    const researchLedger=ResearchPhaseLedger.openExistingDurable();
    try{const budget=researchLedger.snapshot();if(budget.effectiveConsumed!==106||researchLedger.activeInvocationCount()!==0)throw new Error("script_checkpoint_research_ledger_binding_mismatch");}
    finally{researchLedger.close();}

    const db = new Database(databasePath, { fileMustExist: true, timeout: 10_000 });
    try {
      if (db.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("script_checkpoint_database_integrity_failed");
      const stage = db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'")
        .get(VALIDATION_STAGE_RUN_ID, JOB_ID) as {status:string;output_json:string|null}|undefined;
      if (!stage?.output_json) throw new Error("script_checkpoint_validation_output_missing");
      const output = assertResearchValidationOutput(db, JOB_ID, stage.output_json, VALIDATION_STAGE_RUN_ID);
      if (output.researchStageRunId !== RESEARCH_STAGE_RUN_ID || output.verificationRunId !== VERIFICATION_ID)
        throw new Error("script_checkpoint_validation_lineage_mismatch");
      const result = authorizeScriptGenerationFromValidationCheckpoint(db, {
        jobId: JOB_ID,
        phaseAttemptId: PHASE_ATTEMPT_ID,
        validationStageRunId: VALIDATION_STAGE_RUN_ID,
        validationOutputSha256: VALIDATION_OUTPUT_SHA256,
        checkpointAuditEventId: CHECKPOINT_EVENT_ID,
        expectedClaimIds: CLAIM_IDS,
        expectedPriorScriptAttempts: 7,
      });
      console.log(JSON.stringify({ phaseAttemptId: PHASE_ATTEMPT_ID, jobId: JOB_ID, ...result }, null, 2));
    } finally { db.close(); }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "script_checkpoint_authorization_failed");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
