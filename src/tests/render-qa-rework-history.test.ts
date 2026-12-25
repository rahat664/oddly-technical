import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { openDatabase } from "../db/database.js";
import { runRenderQaStage } from "../core/run-render-qa-stage.js";
import { reworkRenderQaToRender } from "../db/stages.js";

const jobId = "8ab8db20-2f94-48b6-b2f4-cd0a6cf5645a";
const projectData = path.resolve("data");
const sha256 = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");

function physicalPath(root: string, persistedPath: string): string {
  const relative = persistedPath.replace(/^data[\\/]artifacts[\\/]/iu, "");
  if (relative === persistedPath || path.isAbsolute(relative)) throw new Error(`Unexpected artifact path: ${persistedPath}`);
  return path.join(root, relative);
}

function rowSnapshot(db: ReturnType<typeof openDatabase>, sql: string, ...params: unknown[]): any {
  return db.prepare(sql).get(...params);
}

function rowsSnapshot(db: ReturnType<typeof openDatabase>, sql: string, ...params: unknown[]): any[] {
  return db.prepare(sql).all(...params) as any[];
}

test("persisted failed render QA rework preserves all historical QA and render evidence", async () => {
  const temp = path.resolve("data/smoke", `render-qa-history-${crypto.randomUUID()}`);
  const artifactRoot = path.join(temp, "artifacts");
  const dbPath = path.join(temp, "harness.db");
  const previousDb = process.env.HARNESS_DATABASE_PATH;
  const previousArtifacts = process.env.HARNESS_ARTIFACT_ROOT;
  let db: ReturnType<typeof openDatabase> | undefined;

  try {
    await fsp.mkdir(artifactRoot, { recursive: true });
    await fsp.copyFile(path.join(projectData, "harness.db"), dbPath);
    await fsp.cp(path.join(projectData, "artifacts", jobId), path.join(artifactRoot, jobId), { recursive: true });
    process.env.HARNESS_DATABASE_PATH = dbPath;
    process.env.HARNESS_ARTIFACT_ROOT = artifactRoot;
    db = openDatabase();

    // Make the isolated copy self-contained: the checked-in database may
    // already have advanced past render_qa, so create the active QA attempt
    // required by this rework-history regression here.
    db.prepare("DELETE FROM approvals WHERE job_id=? AND stage='final_approval'").run(jobId);
    db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='final_approval'").run(jobId);
    const qaId = crypto.randomUUID();
    const nextQaAttempt = (db.prepare("SELECT COALESCE(MAX(attempt),0)+1 AS attempt FROM stage_runs WHERE job_id=? AND stage='render_qa'").get(jobId) as any).attempt;
    db.prepare("INSERT INTO stage_runs (id,job_id,stage,status,attempt,output_json) VALUES (?,?,?,?,?,NULL)").run(qaId, jobId, "render_qa", "running", nextQaAttempt);
    db.prepare("UPDATE jobs SET status='running', current_stage='render_qa' WHERE id=?").run(jobId);

    const job = rowSnapshot(db, "SELECT * FROM jobs WHERE id=?", jobId);
    assert.equal(job.current_stage, "render_qa");
    const qaRun = rowSnapshot(db, "SELECT rowid,* FROM stage_runs WHERE job_id=? AND stage='render_qa' AND status='running'", jobId);
    assert.ok(qaRun);
    assert.equal(qaRun.output_json, null);
    const sourceRender = rowSnapshot(db, "SELECT rowid,* FROM stage_runs WHERE job_id=? AND stage='render' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1", jobId, qaRun.rowid);
    assert.ok(sourceRender);
    const sourceOutput = JSON.parse(sourceRender.output_json);
    const sourceVideo = physicalPath(artifactRoot, sourceOutput.video.path);
    const sourceFrames = sourceOutput.frames.map((frame: { path: string }) => physicalPath(artifactRoot, frame.path));
    const concatPath = path.join(temp, "swapped.ffconcat");
    const corruptVideo = path.join(temp, "swapped.mp4");
    const durations = [5.932, 3.838, 6.28, 2.791, 5.234];
    const visualOrder = [sourceFrames[0], sourceFrames[1], sourceFrames[2], sourceFrames[4], sourceFrames[3]];
    const concat = [
      "ffconcat version 1.0",
      ...visualOrder.flatMap((frame, index) => [`file '${frame.replaceAll("'", "'\\''")}'`, `duration ${durations[index]}`]),
      `file '${visualOrder[4]!.replaceAll("'", "'\\''")}'`,
      "",
    ].join("\n");
    await fsp.writeFile(concatPath, concat, "utf8");
    const encoded = spawnSync("ffmpeg", [
      "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", concatPath,
      "-i", sourceVideo, "-map", "0:v:0", "-map", "1:a:0", "-t", "24.075", "-r", "30",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2",
      "-movflags", "+faststart", corruptVideo,
    ], { encoding: "utf8", shell: false });
    assert.equal(encoded.status, 0, encoded.stderr);
    const corruptBytes = await fsp.readFile(corruptVideo);
    await fsp.writeFile(sourceVideo, corruptBytes);
    const corruptHash = sha256(corruptBytes);
    sourceOutput.video.sha256 = corruptHash;
    sourceOutput.video.sizeBytes = corruptBytes.length;
    const manifestPath = physicalPath(artifactRoot, sourceOutput.manifest.path);
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    manifest.finalVideoSha256 = corruptHash;
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    await fsp.writeFile(manifestPath, manifestBytes);
    const manifestHash = sha256(manifestBytes);
    sourceOutput.manifest.sha256 = manifestHash;
    sourceOutput.manifest.sizeBytes = manifestBytes.length;
    db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run(corruptHash, sourceOutput.video.artifactId);
    db.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run(manifestHash, sourceOutput.manifest.artifactId);
    db.prepare("UPDATE stage_runs SET output_json=? WHERE id=?").run(JSON.stringify(sourceOutput), sourceRender.id);

    const result = await runRenderQaStage(db, jobId);
    assert.equal(result.output.verdict, "fail");
    assert.equal(result.output.checks.media.passed, true);
    assert.equal(result.output.checks.frameFidelity.passed, false);

    const failedQa = rowSnapshot(db, "SELECT * FROM stage_runs WHERE id=?", qaRun.id);
    const sourceBefore = rowSnapshot(db, "SELECT * FROM stage_runs WHERE id=?", sourceRender.id);
    const renderArtifactsBefore = rowsSnapshot(db, "SELECT * FROM artifacts WHERE job_id=? AND stage='render' AND path LIKE ? ORDER BY id", jobId, `%/${sourceRender.id}/%`);
    const renderFilesBefore = renderArtifactsBefore.map((artifact) => {
      const bytes = fs.readFileSync(physicalPath(artifactRoot, artifact.path));
      return { path: artifact.path, bytes, size: bytes.length, sha256: sha256(bytes) };
    });
    const reportBefore = rowSnapshot(db, "SELECT * FROM artifacts WHERE id=?", result.output.report.artifactId);
    assert.equal(reportBefore.kind, "render_qa_report");
    const reportPath = physicalPath(artifactRoot, reportBefore.path);
    const reportBytesBefore = fs.readFileSync(reportPath);
    assert.equal(sha256(reportBytesBefore), reportBefore.sha256);
    assert.equal(reportBytesBefore.length, result.output.report.sizeBytes);
    const qaOutputBefore = failedQa.output_json;
    const failedEventsBefore = rowsSnapshot(db, "SELECT * FROM events WHERE job_id=? AND type='render_qa_failed'", jobId)
      .filter((event) => JSON.parse(event.payload_json).renderQaStageRunId === qaRun.id);
    assert.equal(failedEventsBefore.length, 1);
    const renderCountBefore = rowSnapshot(db, "SELECT count(*) AS count FROM stage_runs WHERE job_id=? AND stage='render'", jobId).count;
    const reworkCountBefore = rowSnapshot(db, "SELECT count(*) AS count FROM events WHERE job_id=? AND type='render_qa_reworked_to_render'", jobId).count;

    const changedJob = reworkRenderQaToRender(db, jobId, "visual_fidelity");
    assert.equal(changedJob.current_stage, "render");
    assert.deepEqual(rowSnapshot(db, "SELECT * FROM stage_runs WHERE id=?", sourceRender.id), sourceBefore);
    assert.deepEqual(rowsSnapshot(db, "SELECT * FROM artifacts WHERE job_id=? AND stage='render' AND path LIKE ? ORDER BY id", jobId, `%/${sourceRender.id}/%`), renderArtifactsBefore);
    for (const file of renderFilesBefore) {
      const after = fs.readFileSync(physicalPath(artifactRoot, file.path));
      assert.equal(after.length, file.size);
      assert.equal(sha256(after), file.sha256);
      assert.deepEqual(after, file.bytes);
    }
    const failedQaAfter = rowSnapshot(db, "SELECT * FROM stage_runs WHERE id=?", qaRun.id);
    assert.equal(failedQaAfter.id, failedQa.id);
    assert.equal(failedQaAfter.output_json, qaOutputBefore);
    assert.equal(failedQaAfter.status, "blocked");
    assert.deepEqual(rowSnapshot(db, "SELECT * FROM artifacts WHERE id=?", reportBefore.id), reportBefore);
    const reportBytesAfter = fs.readFileSync(reportPath);
    assert.deepEqual(reportBytesAfter, reportBytesBefore);
    assert.equal(sha256(reportBytesAfter), reportBefore.sha256);
    assert.deepEqual(rowsSnapshot(db, "SELECT * FROM events WHERE job_id=? AND type='render_qa_failed'", jobId)
      .filter((event) => JSON.parse(event.payload_json).renderQaStageRunId === qaRun.id), failedEventsBefore);
    assert.equal(rowSnapshot(db, "SELECT count(*) AS count FROM stage_runs WHERE job_id=? AND stage='render'", jobId).count, renderCountBefore + 1);
    assert.equal(rowSnapshot(db, "SELECT count(*) AS count FROM events WHERE job_id=? AND type='render_qa_reworked_to_render'", jobId).count, reworkCountBefore + 1);

    const newRender = rowSnapshot(db, "SELECT * FROM stage_runs WHERE job_id=? AND stage='render' AND status='running'", jobId);
    assert.ok(newRender);
    assert.notEqual(newRender.id, sourceRender.id);
    assert.equal(newRender.attempt, sourceRender.attempt + 1);
    assert.equal(newRender.output_json, null);
    assert.equal(rowSnapshot(db, "SELECT current_stage FROM jobs WHERE id=?", jobId).current_stage, "render");
    assert.equal(rowSnapshot(db, "SELECT count(*) AS count FROM stage_runs WHERE job_id=? AND stage='render' AND status='running'", jobId).count, 1);
    const reworkEvents = rowsSnapshot(db, "SELECT * FROM events WHERE job_id=? AND type='render_qa_reworked_to_render'", jobId);
    assert.equal(reworkEvents.length, reworkCountBefore + 1);
    const reworkPayload = JSON.parse(reworkEvents.at(-1)!.payload_json);
    assert.equal(reworkPayload.sourceRenderQaStageRunId, qaRun.id);
    assert.equal(reworkPayload.rejectedRenderStageRunId, sourceRender.id);
    assert.equal(reworkPayload.newRenderStageRunId, newRender.id);
    assert.equal(reworkPayload.reason, "visual_fidelity");

    assert.throws(() => reworkRenderQaToRender(db!, jobId, "visual_fidelity"));
    assert.equal(rowSnapshot(db, "SELECT count(*) AS count FROM stage_runs WHERE job_id=? AND stage='render'", jobId).count, renderCountBefore + 1);
    assert.equal(rowSnapshot(db, "SELECT count(*) AS count FROM events WHERE job_id=? AND type='render_qa_reworked_to_render'", jobId).count, reworkCountBefore + 1);
  } finally {
    db?.close();
    if (previousDb === undefined) delete process.env.HARNESS_DATABASE_PATH;
    else process.env.HARNESS_DATABASE_PATH = previousDb;
    if (previousArtifacts === undefined) delete process.env.HARNESS_ARTIFACT_ROOT;
    else process.env.HARNESS_ARTIFACT_ROOT = previousArtifacts;
    await fsp.rm(temp, { recursive: true, force: true });
  }
});
