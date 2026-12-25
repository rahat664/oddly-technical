import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { openDatabase } from "../db/database.js";
import { advancePipelineStage } from "../db/stages.js";
import { runRenderQaStage } from "../core/run-render-qa-stage.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { canonicalJsonBytes, sha256 } from "../core/canonical-json.js";
import { RenderQaOutputSchema } from "../core/render-qa-output.js";

const jobId = "8ab8db20-2f94-48b6-b2f4-cd0a6cf5645a";
const dataRoot = path.resolve("data");

function physical(root: string, persisted: string): string {
  const relative = persisted.replace(/^data[\\/]artifacts[\\/]/iu, "");
  if (relative === persisted || path.isAbsolute(relative)) throw new Error(`Unexpected artifact path: ${persisted}`);
  return path.join(root, relative);
}

async function fixture() {
  const temp = path.resolve("data/smoke", `render-qa-integrity-${crypto.randomUUID()}`);
  const artifactRoot = path.join(temp, "artifacts");
  const dbPath = path.join(temp, "harness.db");
  const oldDb = process.env.HARNESS_DATABASE_PATH;
  const oldArtifacts = process.env.HARNESS_ARTIFACT_ROOT;
  await fsp.mkdir(artifactRoot, { recursive: true });
  await fsp.copyFile(path.join(dataRoot, "harness.db"), dbPath);
  await fsp.cp(path.join(dataRoot, "artifacts", jobId), path.join(artifactRoot, jobId), { recursive: true });
  process.env.HARNESS_DATABASE_PATH = dbPath;
  process.env.HARNESS_ARTIFACT_ROOT = artifactRoot;
  const db = openDatabase();
  const otherJobId = (db.prepare("SELECT id FROM jobs WHERE id<>? LIMIT 1").get(jobId) as any)?.id ?? "other-job";
  // The checked-in DB may legitimately be at a later production stage. Build
  // this test's active QA attempt in the isolated copy instead of depending on
  // mutable production-like fixture state.
  db.prepare("DELETE FROM approvals WHERE job_id=? AND stage='final_approval'").run(jobId);
  db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='final_approval'").run(jobId);
  const qaId = crypto.randomUUID();
  const nextQaAttempt = (db.prepare("SELECT COALESCE(MAX(attempt),0)+1 AS attempt FROM stage_runs WHERE job_id=? AND stage='render_qa'").get(jobId) as any).attempt;
  db.prepare("INSERT INTO stage_runs (id,job_id,stage,status,attempt,output_json) VALUES (?,?,?,?,?,NULL)").run(qaId, jobId, "render_qa", "running", nextQaAttempt);
  db.prepare("UPDATE jobs SET status='running', current_stage='render_qa' WHERE id=?").run(jobId);
  const qa = db.prepare("SELECT rowid,* FROM stage_runs WHERE id=?").get(qaId) as any;
  const render = db.prepare("SELECT rowid,* FROM stage_runs WHERE job_id=? AND stage='render' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, qa.rowid) as any;
  const renderOutput = JSON.parse(render.output_json);
  const bindings = { renderStageRunId: render.id, ...renderOutput.bindings };
  const base = {
    version: 1,
    bindings,
    verdict: "pass" as const,
    checks: {
      lineage: { passed: true },
      media: { passed: true, width: 1080, height: 1920, fps: 30, durationSeconds: renderOutput.video.durationSeconds, videoCodec: "h264", audioCodec: "aac", pixelFormat: "yuv420p" },
      frameFidelity: { passed: true, minimumSsim: 1, scenes: [] },
      frameHealth: { passed: true, scenes: [] },
      semanticFidelity: { passed: true, scenes: [] },
      captions: { passed: true, cueCount: renderOutput.captions.cueCount },
      audio: { passed: true, meanDb: -20, maxDb: -5 },
    },
    blockers: [] as string[],
    warnings: [] as string[],
  };
  const qaDir = path.join(artifactRoot, jobId, "render_qa", qa.id);
  await fsp.mkdir(qaDir, { recursive: true });
  const reportPath = ["data", "artifacts", jobId, "render_qa", qa.id, "report.json"].join("/");
  const reportBytes = canonicalJsonBytes(base);
  await fsp.writeFile(path.join(qaDir, "report.json"), reportBytes);
  const output = RenderQaOutputSchema.parse({ ...base, report: { artifactId: `report-${qa.id}`, path: reportPath, sha256: sha256(reportBytes), sizeBytes: reportBytes.length } });
  db.prepare("INSERT INTO artifacts (id,job_id,stage,kind,path,sha256,metadata_json) VALUES (?,?,?,?,?,?,?)").run(output.report.artifactId, jobId, "render_qa", "render_qa_report", reportPath, output.report.sha256, JSON.stringify({ version: 1, renderQaStageRunId: qa.id }));
  db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(output), qa.id);
  appendResearchEvent(db, jobId, "render_qa_completed", { renderQaStageRunId: qa.id, renderStageRunId: render.id, verdict: "pass" });
  return { db, temp, artifactRoot, qaId: qa.id, renderId: render.id, output, reportPath, oldDb, oldArtifacts, otherJobId };
}

async function cleanup(f: Awaited<ReturnType<typeof fixture>>) {
  f.db.close();
  if (f.oldDb === undefined) delete process.env.HARNESS_DATABASE_PATH; else process.env.HARNESS_DATABASE_PATH = f.oldDb;
  if (f.oldArtifacts === undefined) delete process.env.HARNESS_ARTIFACT_ROOT; else process.env.HARNESS_ARTIFACT_ROOT = f.oldArtifacts;
  await fsp.rm(f.temp, { recursive: true, force: true });
}

async function mutateReport(f: Awaited<ReturnType<typeof fixture>>, mutate: (report: any) => void, updateReference = false) {
  const file = physical(f.artifactRoot, f.reportPath);
  const report = JSON.parse(await fsp.readFile(file, "utf8"));
  mutate(report);
  const bytes = Buffer.from(JSON.stringify(report));
  await fsp.writeFile(file, bytes);
  const hash = sha256(bytes);
  f.db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run(hash, f.output.report.artifactId);
  if (updateReference) {
    const output = JSON.parse((f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.qaId) as any).output_json);
    output.report.sha256 = hash;
    output.report.sizeBytes = bytes.length;
    f.db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(output), f.qaId);
  }
}

async function expectRejected(name: string, change: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void> | void) {
  await test(name, async () => {
    const f = await fixture();
    try {
      await change(f);
      assert.throws(() => advancePipelineStage(f.db, jobId));
      assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(jobId) as any).current_stage, "render_qa");
      assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.qaId) as any).status, "running");
      assert.equal((f.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 0);
      assert.equal((f.db.prepare("SELECT count(*) AS n FROM approvals WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 0);
    } finally { await cleanup(f); }
  });
}

test("render QA completion gate rejects persisted-report and lineage corruption", async (t) => {
  const cases: Array<[string, (f: any) => any]> = [
    ["missing report DB row", f => f.db.prepare("DELETE FROM artifacts WHERE id=?").run(f.output.report.artifactId)],
    ["wrong report artifact kind", f => f.db.prepare("UPDATE artifacts SET kind='render_scene_frame' WHERE id=?").run(f.output.report.artifactId)],
    ["wrong report artifact job ownership", f => f.db.prepare("UPDATE artifacts SET job_id=? WHERE id=?").run(f.otherJobId, f.output.report.artifactId)],
    ["wrong report artifact stage ownership", f => f.db.prepare("UPDATE artifacts SET stage='render' WHERE id=?").run(f.output.report.artifactId)],
    ["absolute report path", f => mutateReport(f, () => {}, true).then(() => f.db.prepare("UPDATE artifacts SET path=? WHERE id=?").run("C:/outside/report.json", f.output.report.artifactId))],
    ["report path traversal", f => mutateReport(f, () => {}, true).then(() => f.db.prepare("UPDATE artifacts SET path=? WHERE id=?").run("data/artifacts/../report.json", f.output.report.artifactId))],
    ["missing physical report file", async f => { await fsp.rm(physical(f.artifactRoot, f.reportPath)); }],
    ["wrong report size", f => f.db.prepare("UPDATE stage_runs SET output_json=json_set(output_json, '$.report.sizeBytes', json_extract(output_json, '$.report.sizeBytes') + 1) WHERE id=?").run(f.qaId)],
    ["wrong report SHA", f => f.db.prepare("UPDATE stage_runs SET output_json=json_set(output_json, '$.report.sha256', ?) WHERE id=?").run("0".repeat(64), f.qaId)],
    ["modified physical report", async f => { await fsp.writeFile(physical(f.artifactRoot, f.reportPath), Buffer.from("modified")); }],
    ["malformed report JSON", f => mutateReport(f, () => {}, true).then(async () => { await fsp.writeFile(physical(f.artifactRoot, f.reportPath), Buffer.from("{")); const b = Buffer.from("{"); f.db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run(sha256(b), f.output.report.artifactId); })],
    ["report render binding mismatch", f => mutateReport(f, r => r.bindings.renderStageRunId = "wrong-render")],
    ["report acquisition binding mismatch", f => mutateReport(f, r => r.bindings.assetAcquisitionStageRunId = "wrong-acquisition")],
    ["report verdict mismatch", f => mutateReport(f, r => r.verdict = "fail")],
    ["report blockers mismatch", f => mutateReport(f, r => r.blockers = ["unexpected"])],
    ["report warnings mismatch", f => mutateReport(f, r => r.warnings = ["unexpected"])],
    ["report media check mismatch", f => mutateReport(f, r => r.checks.media.passed = false)],
    ["report frame-fidelity check mismatch", f => mutateReport(f, r => r.checks.frameFidelity.minimumSsim = 0.5)],
    ["report semantic check mismatch", f => mutateReport(f, r => r.checks.semanticFidelity.passed = false)],
    ["unsupported report version", f => mutateReport(f, r => r.version = 2)],
    ["malformed output JSON", f => f.db.prepare("UPDATE stage_runs SET output_json='{' WHERE id=?").run(f.qaId)],
    ["PASS with blockers", f => f.db.prepare("UPDATE stage_runs SET output_json=json_set(output_json, '$.blockers', json_array('blocker')) WHERE id=?").run(f.qaId)],
    ["PASS with failed required check", f => f.db.prepare("UPDATE stage_runs SET output_json=json_set(output_json, '$.checks.media.passed', 0) WHERE id=?").run(f.qaId)],
    ["FAIL cannot advance", f => { const o = JSON.parse((f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.qaId) as any).output_json); o.verdict = "fail"; o.blockers = ["failed"]; return mutateReport(f, r => { r.verdict = "fail"; r.blockers = ["failed"]; }, true).then(() => f.db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify({ ...o, report: f.output.report }), f.qaId)); }],
    ["source render not completed", f => f.db.prepare("UPDATE stage_runs SET status='failed' WHERE id=?").run(f.renderId)],
    ["source render belongs to another job", f => f.db.prepare("UPDATE stage_runs SET job_id=? WHERE id=?").run(f.otherJobId, f.renderId)],
    ["invalid source render output", f => f.db.prepare("UPDATE stage_runs SET output_json='{}' WHERE id=?").run(f.renderId)],
    ["missing source render artifact", f => { const a = f.db.prepare("SELECT id FROM artifacts WHERE job_id=? AND stage='render' AND path LIKE ? LIMIT 1").get(jobId, `%/${f.renderId}/%`) as any; return f.db.prepare("DELETE FROM artifacts WHERE id=?").run(a.id); }],
    ["source render artifact SHA mismatch", f => { const a = f.db.prepare("SELECT id FROM artifacts WHERE job_id=? AND stage='render' AND path LIKE ? LIMIT 1").get(jobId, `%/${f.renderId}/%`) as any; return f.db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run("0".repeat(64), a.id); }],
    ["QA bound to wrong historical render attempt", f => { const old = f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.qaId) as any; const o = JSON.parse(old.output_json); o.bindings.renderStageRunId = "448f1a0d-622a-43b6-a498-f863a1a66f4c"; return f.db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(o), f.qaId); }],
  ];
  for (const [name, change] of cases) await t.test(name, async () => { const f = await fixture(); try { await change(f); assert.throws(() => advancePipelineStage(f.db, jobId)); assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(jobId) as any).current_stage, "render_qa"); assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.qaId) as any).status, "running"); assert.equal((f.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 0); } finally { await cleanup(f); } });
});

test("generic PASS render QA advancement validates the report and creates approval", async () => {
  const f = await fixture();
  try {
    const source = (f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.renderId) as any).output_json;
    const report = fs.readFileSync(physical(f.artifactRoot, f.reportPath));
    advancePipelineStage(f.db, jobId);
    assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(jobId) as any).current_stage, "final_approval");
    assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id=?").get(f.qaId) as any).status, "completed");
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM approvals WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 1);
    assert.equal((f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.renderId) as any).output_json, source);
    assert.deepEqual(fs.readFileSync(physical(f.artifactRoot, f.reportPath)), report);
  } finally { await cleanup(f); }
});

test("historical RenderOutput V1 cannot receive an automatic semantic QA pass", async () => {
  const f = await fixture();
  try {
    const source = f.db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(f.renderId) as any;
    const parsed = JSON.parse(source.output_json);
    delete parsed.frameDiagnostics;
    parsed.version = 1;
    const manifestFile = physical(f.artifactRoot, parsed.manifest.path);
    const manifest = JSON.parse(await fsp.readFile(manifestFile, "utf8"));
    delete manifest.frameDiagnostics;
    manifest.version = 1;
    const manifestBytes = canonicalJsonBytes(manifest);
    await fsp.writeFile(manifestFile, manifestBytes);
    parsed.manifest.sha256 = sha256(manifestBytes);
    parsed.manifest.sizeBytes = manifestBytes.length;
    f.db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run(parsed.manifest.sha256, parsed.manifest.artifactId);
    f.db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(parsed), f.renderId);
    const report = f.db.prepare("SELECT id FROM artifacts WHERE id=?").get(f.output.report.artifactId) as any;
    f.db.prepare("DELETE FROM artifacts WHERE id=?").run(report.id);
    f.db.prepare("UPDATE stage_runs SET output_json=NULL WHERE id=?").run(f.qaId);
    f.db.prepare("DELETE FROM events WHERE job_id=? AND type='render_qa_completed'").run(jobId);
    await fsp.rm(path.dirname(physical(f.artifactRoot, f.reportPath)), { recursive: true, force: true });
    const result = await runRenderQaStage(f.db, jobId);
    assert.equal(result.output.verdict, "fail");
    assert.ok(result.output.blockers.includes("Semantic diagnostics unavailable for RenderOutput V1"));
    assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(jobId) as any).current_stage, "render_qa");
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='final_approval'").get(jobId) as any).n, 0);
  } finally { await cleanup(f); }
});
