import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { openDatabase } from "../db/database.js";
import { runRenderQaStage, type RenderQaDependencies } from "../core/run-render-qa-stage.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { canonicalJsonBytes, sha256 } from "../core/canonical-json.js";

const jobId = "8ab8db20-2f94-48b6-b2f4-cd0a6cf5645a";
const dataRoot = path.resolve("data");

function physical(root: string, persisted: string): string {
  const relative = persisted.replace(/^data[\\/]artifacts[\\/]/iu, "");
  if (relative === persisted || path.isAbsolute(relative)) throw new Error(`Unexpected artifact path: ${persisted}`);
  return path.join(root, relative);
}

function throwingDependencies(calls: Record<string, number>): RenderQaDependencies {
  const fail = (name: string) => (..._args: never[]) => {
    calls[name] = (calls[name] ?? 0) + 1;
    throw new Error(`unexpected QA recomputation: ${name}`);
  };
  return ({
    probeMedia: fail("probeMedia"),
    extractFrame: fail("extractFrame"),
    measureSsim: fail("measureSsim"),
    analyzeFrame: fail("analyzeFrame"),
    analyzeAudio: fail("analyzeAudio"),
  } as unknown) as RenderQaDependencies;
}

async function persistedFixture(verdict: "pass" | "fail") {
  const temp = path.resolve("data/smoke", `render-qa-idempotency-${crypto.randomUUID()}`);
  const artifactRoot = path.join(temp, "artifacts");
  const dbPath = path.join(temp, "harness.db");
  const previousDb = process.env.HARNESS_DATABASE_PATH;
  const previousArtifacts = process.env.HARNESS_ARTIFACT_ROOT;
  await fsp.mkdir(artifactRoot, { recursive: true });
  await fsp.copyFile(path.join(dataRoot, "harness.db"), dbPath);
  await fsp.cp(path.join(dataRoot, "artifacts", jobId), path.join(artifactRoot, jobId), { recursive: true });
  process.env.HARNESS_DATABASE_PATH = dbPath;
  process.env.HARNESS_ARTIFACT_ROOT = artifactRoot;
  const db = openDatabase();
  // The checked-in database can be at a later terminal stage. Recreate the
  // active QA attempt in this isolated copy so recovery tests do not depend on
  // mutable production-like fixture state.
  db.prepare("DELETE FROM approvals WHERE job_id=? AND stage='final_approval'").run(jobId);
  db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='final_approval'").run(jobId);
  const qaId = crypto.randomUUID();
  const nextQaAttempt = (db.prepare("SELECT COALESCE(MAX(attempt),0)+1 AS attempt FROM stage_runs WHERE job_id=? AND stage='render_qa'").get(jobId) as any).attempt;
  db.prepare("INSERT INTO stage_runs (id,job_id,stage,status,attempt,output_json) VALUES (?,?,?,?,?,NULL)").run(qaId, jobId, "render_qa", "running", nextQaAttempt);
  db.prepare("UPDATE jobs SET status='running',current_stage='render_qa' WHERE id=?").run(jobId);
  const qa = db.prepare("SELECT rowid,* FROM stage_runs WHERE id=?").get(qaId) as any;
  assert.ok(qa);
  const generated = await runRenderQaStage(db, jobId);
  assert.equal(generated.output.verdict, "pass");
  const activeQaId = qa.id as string;
  db.prepare("DELETE FROM approvals WHERE job_id=? AND stage='final_approval'").run(jobId);
  db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='final_approval'").run(jobId);
  db.prepare("UPDATE stage_runs SET status='running',finished_at=NULL,error=NULL WHERE id=?").run(activeQaId);
  db.prepare("UPDATE jobs SET current_stage='render' WHERE id=?").run(jobId);
  if (verdict === "fail") {
    const output = JSON.parse(generated.output ? JSON.stringify(generated.output) : "null");
    output.verdict = "fail";
    output.checks.frameFidelity.passed = false;
    output.blockers = ["Scene scene-4 encoded frame fidelity failed"];
    const { report: _report, ...reportPart } = output;
    const reportBytes = canonicalJsonBytes(reportPart);
    const reportFile = physical(artifactRoot, generated.output.report.path);
    await fsp.writeFile(reportFile, reportBytes);
    const reportHash = sha256(reportBytes);
    output.report.sha256 = reportHash;
    output.report.sizeBytes = reportBytes.length;
    db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run(reportHash, output.report.artifactId);
    db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(output), activeQaId);
    db.prepare("DELETE FROM events WHERE job_id=? AND type='render_qa_completed'").run(jobId);
    appendResearchEvent(db, jobId, "render_qa_failed", {
      renderQaStageRunId: activeQaId,
      renderStageRunId: output.bindings.renderStageRunId,
      verdict: "fail",
      blockerCount: 1,
      warningCount: 0,
    });
  }
  db.prepare("UPDATE jobs SET status='running',current_stage='render_qa' WHERE id=?").run(jobId);
  return { db, temp, artifactRoot, qaId, previousDb, previousArtifacts };
}

function closeFixture(fixture: Awaited<ReturnType<typeof persistedFixture>>) {
  fixture.db.close();
  if (fixture.previousDb === undefined) delete process.env.HARNESS_DATABASE_PATH;
  else process.env.HARNESS_DATABASE_PATH = fixture.previousDb;
  if (fixture.previousArtifacts === undefined) delete process.env.HARNESS_ARTIFACT_ROOT;
  else process.env.HARNESS_ARTIFACT_ROOT = fixture.previousArtifacts;
  return fsp.rm(fixture.temp, { recursive: true, force: true });
}

test("persisted PASS render QA recovers without recomputing expensive QA", async () => {
  const fixture = await persistedFixture("pass");
  try {
    const before = fixture.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(fixture.qaId) as any;
    const report = fixture.db.prepare("SELECT * FROM artifacts WHERE job_id=? AND stage='render_qa' AND kind='render_qa_report'").get(jobId) as any;
    const reportBytes = fs.readFileSync(physical(fixture.artifactRoot, report.path));
    const events = fixture.db.prepare("SELECT * FROM events WHERE job_id=? AND type='render_qa_completed'").all(jobId);
    const calls: Record<string, number> = {};
    const result = await runRenderQaStage(fixture.db, jobId, throwingDependencies(calls));
    assert.equal(result.output.verdict, "pass");
    assert.deepEqual(calls, {});
    assert.equal((fixture.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(fixture.qaId) as any).output_json, before.output_json);
    assert.deepEqual(fixture.db.prepare("SELECT * FROM artifacts WHERE id=?").get(report.id), report);
    assert.deepEqual(fs.readFileSync(physical(fixture.artifactRoot, report.path)), reportBytes);
    assert.deepEqual(fixture.db.prepare("SELECT * FROM events WHERE job_id=? AND type='render_qa_completed'").all(jobId), events);
    assert.equal((fixture.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 1);
    assert.equal((fixture.db.prepare("SELECT count(*) AS n FROM approvals WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 1);
    assert.equal((fixture.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(jobId) as any).current_stage, "final_approval");
  } finally { await closeFixture(fixture); }
});

test("persisted FAIL render QA is idempotent and does not recompute QA", async () => {
  const fixture = await persistedFixture("fail");
  try {
    const before = fixture.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(fixture.qaId) as any;
    const report = fixture.db.prepare("SELECT * FROM artifacts WHERE job_id=? AND stage='render_qa' AND kind='render_qa_report'").get(jobId) as any;
    const reportBytes = fs.readFileSync(physical(fixture.artifactRoot, report.path));
    const events = fixture.db.prepare("SELECT * FROM events WHERE job_id=? AND type='render_qa_failed'").all(jobId);
    const renderCount = (fixture.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='render'").get(jobId) as any).n;
    const calls: Record<string, number> = {};
    const result = await runRenderQaStage(fixture.db, jobId, throwingDependencies(calls));
    assert.equal(result.output.verdict, "fail");
    assert.deepEqual(calls, {});
    assert.equal((fixture.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(fixture.qaId) as any).output_json, before.output_json);
    assert.deepEqual(fixture.db.prepare("SELECT * FROM artifacts WHERE id=?").get(report.id), report);
    assert.deepEqual(fs.readFileSync(physical(fixture.artifactRoot, report.path)), reportBytes);
    assert.deepEqual(fixture.db.prepare("SELECT * FROM events WHERE job_id=? AND type='render_qa_failed'").all(jobId), events);
    assert.equal((fixture.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='render'").get(jobId) as any).n, renderCount);
    assert.equal((fixture.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(jobId) as any).current_stage, "render_qa");
    assert.equal((fixture.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 0);
  } finally { await closeFixture(fixture); }
});

test("invalid persisted render QA fails closed instead of recomputing", async () => {
  const fixture = await persistedFixture("pass");
  try {
    const output = fixture.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(fixture.qaId) as any;
    const reportId = JSON.parse(output.output_json).report.artifactId;
    const report = fixture.db.prepare("SELECT id FROM artifacts WHERE id=?").get(reportId) as any;
    fixture.db.prepare("DELETE FROM artifacts WHERE id=?").run(report.id);
    const calls: Record<string, number> = {};
    await assert.rejects(() => runRenderQaStage(fixture.db, jobId, throwingDependencies(calls)), /Render QA artifact binding is invalid/);
    assert.deepEqual(calls, {});
    assert.equal((fixture.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(fixture.qaId) as any).output_json, output.output_json);
    assert.equal((fixture.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(jobId) as any).current_stage, "render_qa");
  } finally { await closeFixture(fixture); }
});
