import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { pathToFileURL } from "node:url";
import { assertResearchValidationOutput } from "../db/stages.js";
import { HOOK_DIAGNOSTIC_MAX_ADMISSIONS, HookDiagnosticLedger, withHookDiagnosticLedger } from "../core/hook-diagnostic-ledger.js";
import { runHookGroundingDiagnostic } from "../core/run-hook-grounding-diagnostic.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";

const EXPECTED_OUTPUT_SHA256 = "205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d";
const EXPECTED_SOURCE_SHA256 = "51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36";
const EXPECTED_SOURCE_ID = "422a2a0b-5167-4217-9d4a-acb157c7d204";
const EXPECTED_PHASE_ATTEMPT_ID = "4a42dbdb-121f-4944-8208-86f58c7ba2df";
const EXPECTED_JOB_ID = "2f41f11c-bb62-479e-8d82-6f587ce18c94";
const EXPECTED_VALIDATION_STAGE_RUN_ID = "0f6bf881-35a9-4320-ae33-decd91e41a1f";

function arg(args: string[], name: string): string {
  const at = args.indexOf(name);
  if (at < 0 || !args[at + 1]) throw new Error(`missing argument ${name}`);
  return args[at + 1]!;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  if (args.includes("--help")) {
    console.log("Usage: pnpm exec tsx src/cli/hook-grounding-diagnostic.ts -- --database-path <absolute> --phase-attempt-id <id> --job-id <id> --validation-stage-run-id <id> --confirm-live-hook-grounding");
    return 0;
  }
  if (!args.includes("--confirm-live-hook-grounding")) throw new Error("explicit live hook-grounding confirmation required");
  const dbPath = path.resolve(arg(args, "--database-path"));
  const expectedDbPath = path.resolve("data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
  if (dbPath.toLowerCase() !== expectedDbPath.toLowerCase()) throw new Error("hook_diagnostic_database_path_mismatch");
  const phaseAttemptId = arg(args, "--phase-attempt-id");
  const jobId = arg(args, "--job-id");
  const validationStageRunId = arg(args, "--validation-stage-run-id");
  if (phaseAttemptId !== EXPECTED_PHASE_ATTEMPT_ID || jobId !== EXPECTED_JOB_ID || validationStageRunId !== EXPECTED_VALIDATION_STAGE_RUN_ID)
    throw new Error("hook_diagnostic_canonical_identity_mismatch");
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma("query_only = ON");
  let diagnosticDb: Database.Database | undefined;
  let workspace = "";
  let ledger: HookDiagnosticLedger | undefined;
  try {
    const stage = db.prepare("SELECT id,job_id,stage,status,output_json FROM stage_runs WHERE id=?").get(validationStageRunId) as any;
    if (!stage || stage.job_id !== jobId || stage.stage !== "research_validation" || stage.status !== "completed" || !stage.output_json) throw new Error("diagnostic_validation_stage_binding_invalid");
    const outputHash = createHash("sha256").update(stage.output_json, "utf8").digest("hex");
    if (outputHash !== EXPECTED_OUTPUT_SHA256) throw new Error("diagnostic_validation_output_hash_mismatch");
    const output = assertResearchValidationOutput(db, jobId, stage.output_json, validationStageRunId);
    const expectedClaimIds = ["68fec69a-c1cb-4e42-b62b-82eee35461c7","1d4b2f90-b1b8-4c75-87fb-c91e6657a417","715d3df8-19c0-4aa1-8350-8fd0b6d8df06","fd21cec5-44a1-4fa3-90a1-d3b7139a2307","c7fcb030-ee88-48a8-b3d0-21def2cd79b3"].sort();
    if (output.scriptEvidence.claims.map((claim) => claim.claimId).sort().join("|") !== expectedClaimIds.join("|")) throw new Error("diagnostic_five_claim_identity_mismatch");
    const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(jobId) as any;
    const activeStages = db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND status='running'").get(jobId) as any;
    const scriptRuns = db.prepare("SELECT attempt,status FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(jobId) as any[];
    if (job?.status !== "failed" || job.current_stage !== "script_generation" || activeStages.n !== 0 || scriptRuns.length !== 8 || scriptRuns.some((run, index) => run.attempt !== index + 1 || !["failed","blocked"].includes(run.status)))
      throw new Error("hook_diagnostic_historical_job_state_preflight_failed");
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error("hook_diagnostic_isolated_database_integrity_failed");
    const source = db.prepare("SELECT id,job_id,canonical_url,url,title,content_text,content_sha256,status FROM research_sources WHERE id=? AND job_id=?").get(EXPECTED_SOURCE_ID, jobId) as any;
    if (!source || source.status !== "fetched" || source.content_sha256 !== EXPECTED_SOURCE_SHA256 || createHash("sha256").update(source.content_text, "utf8").digest("hex") !== EXPECTED_SOURCE_SHA256) throw new Error("diagnostic_source_hash_or_identity_mismatch");
    if (output.scriptEvidence.claims.some((claim) => claim.sourceId !== EXPECTED_SOURCE_ID)) throw new Error("diagnostic_expected_single_denso_source_binding");
    const runtime = loadLlmRuntimeConfig();
    if (runtime.host !== "127.0.0.1" || runtime.port !== 8080 || runtime.modelAlias !== "oddly-qwen3-4b" ||
        runtime.executablePath.replaceAll("/", "\\").toLowerCase() !== "c:\\oddlytechnicalai\\llama-b10516\\llama-server.exe" ||
        runtime.modelPath.replaceAll("/", "\\").toLowerCase() !== "c:\\oddlytechnicalai\\models\\qwen3-4b\\qwen3-4b-q4_k_m.gguf")
      throw new Error("hook_diagnostic_provider_runtime_identity_mismatch");
    const diagnosticId = randomUUID();
    workspace = path.resolve("data", "phase-runs", `phase-4c4h-hook-diagnostic-${diagnosticId}`);
    fs.mkdirSync(workspace, { recursive: false });
    const ledgerPath = path.join(workspace, "provider-ledger.sqlite");
    diagnosticDb = new Database(ledgerPath);
    const binding = { diagnosticId, phaseAttemptId, jobId, validationStageRunId, validationOutputSha256: outputHash };
    ledger = new HookDiagnosticLedger(diagnosticDb, binding);
    const startedAt = new Date().toISOString();
    let result: unknown;
    let finalStatus: "completed"|"failed"|"interrupted" = "failed";
    try {
      result = await withHookDiagnosticLedger(ledger, () => runHookGroundingDiagnostic(output, validationStageRunId));
      finalStatus = "completed";
      ledger.finalize(finalStatus);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const hasPending = (ledger.summary().admissions as any[]).some((row) => row.outcome === "admitted");
      if (!hasPending) ledger.finalize(/abort|timeout|interrupted/i.test(detail) ? "interrupted" : "failed");
      const report = { diagnosticId, startedAt, finishedAt: new Date().toISOString(), binding, source: { id: source.id, url: source.canonical_url ?? source.url, sha256: source.content_sha256 }, status: hasPending ? "interrupted" : "failed", error: detail, ledgerIntegrity: diagnosticDb!.pragma("quick_check", { simple: true }), admissions: ledger.summary() };
      fs.writeFileSync(path.join(workspace, "diagnostic.json"), JSON.stringify(report, null, 2), { flag: "wx" });
      console.log(JSON.stringify({ ...report, workspace, ledgerPath, maxAdmissions: HOOK_DIAGNOSTIC_MAX_ADMISSIONS }, null, 2));
      return 1;
    }
    const report = { diagnosticId, startedAt, finishedAt: new Date().toISOString(), binding, source: { id: source.id, url: source.canonical_url ?? source.url, sha256: source.content_sha256 }, status: finalStatus, result, ledgerIntegrity: diagnosticDb!.pragma("quick_check", { simple: true }), admissions: ledger.summary() };
    fs.writeFileSync(path.join(workspace, "diagnostic.json"), JSON.stringify(report, null, 2), { flag: "wx" });
    console.log(JSON.stringify({ ...report, workspace, ledgerPath, maxAdmissions: HOOK_DIAGNOSTIC_MAX_ADMISSIONS }, null, 2));
    return finalStatus === "completed" ? 0 : 1;
  } finally {
    diagnosticDb?.close();
    db.close();
    if (workspace && fs.existsSync(path.join(workspace, "diagnostic.json"))) {
      const files = ["diagnostic.json", "provider-ledger.sqlite"].map((name) => {
        const fullPath = path.join(workspace, name);
        return { path: name, size: fs.statSync(fullPath).size, sha256: createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex") };
      });
      fs.writeFileSync(path.join(workspace, "integrity.json"), JSON.stringify({ files }, null, 2), { flag: "wx" });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
