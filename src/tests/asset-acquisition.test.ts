import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJsonBytes, canonicalizeJson, sha256 } from "../core/canonical-json.js";
import { finalizeAssetPlan } from "../core/asset-planning.js";
import { AssetAcquisitionOutputSchema, LocalGraphicSceneSpecSchema } from "../core/asset-acquisition-output.js";
import { acquireScene, assertSafeArtifactPath, buildLocalGraphicSceneSpec } from "../core/run-asset-acquisition-stage.js";
import { advancePipelineStage } from "../db/stages.js";

const sections = [{ id: "hook", text: "A damaged code can still work." }];
const draft = { scenes: [{ sectionIds: ["hook"], purpose: "explanation", visual: { type: "motion_graphic" as const, description: "A damaged code", composition: "Centered", motion: "fade_in" }, onScreenText: [{ text: "Still works", role: "hook" as const, emphasis: "strong" as const }], acquisition: { query: "", fallbackStrategy: "local" } }] };

test("canonical JSON is stable and preserves array order", () => {
    assert.equal(canonicalizeJson({ b: 1, a: [2, 1] }), '{"a":[2,1],"b":1}');
    assert.equal(sha256(canonicalJsonBytes({ a: 1 })), sha256(canonicalJsonBytes({ a: 1 })));
    assert.notEqual(canonicalizeJson([1, 2]), canonicalizeJson([2, 1]));
});

test("local graphic projection preserves plan content and maps template families", () => {
    const core = finalizeAssetPlan(draft, sections, 5);
    const video = core.video;
    for (const [type, family] of [["motion_graphic", "explainer_motion_v1"], ["diagram", "diagram_v1"], ["typography", "typography_v1"], ["icon_animation", "icon_explainer_v1"]] as const) {
        const scene = { ...core.scenes[0]!, visual: { ...core.scenes[0]!.visual, type } };
        const spec = buildLocalGraphicSceneSpec(scene, video, 72);
        assert.equal(spec.renderIntent.templateFamily, family);
        assert.deepEqual(spec.timing, { startSeconds: scene.narration.startSeconds, endSeconds: scene.narration.endSeconds, durationSeconds: scene.narration.durationSeconds });
        assert.deepEqual(spec.narration, { sectionIds: scene.narration.sectionIds, text: scene.narration.text });
        assert.deepEqual(spec.visual, scene.visual);
        assert.deepEqual(spec.onScreenText, scene.onScreenText);
        assert.doesNotThrow(() => LocalGraphicSceneSpecSchema.parse(spec));
    }
});

test("legacy plan motion aliases become canonical scene-spec policies", () => {
    const core = finalizeAssetPlan(draft, sections, 5);
    const legacy = { ...core.scenes[0]!, visual: { ...core.scenes[0]!.visual, motion: "fade in" } } as typeof core.scenes[number];
    assert.equal(buildLocalGraphicSceneSpec(legacy, core.video, 72).visual.motion, "fade_in");
});

test("unsupported acquisition providers fail clearly", () => {
    const core = finalizeAssetPlan({ ...draft, scenes: [{ ...draft.scenes[0]!, visual: { ...draft.scenes[0]!.visual, type: "stock_image" as const }, acquisition: { query: "damaged qr code", fallbackStrategy: "local" } }] }, sections, 5);
    assert.throws(() => acquireScene(core.scenes[0]!, core.video, 72), /provider is not implemented for strategy: stock_search/);
    const generated = finalizeAssetPlan({ ...draft, scenes: [{ ...draft.scenes[0]!, visual: { ...draft.scenes[0]!.visual, type: "generated_image" as const }, acquisition: { query: "a code", fallbackStrategy: "local" } }] }, sections, 5);
    assert.throws(() => acquireScene(generated.scenes[0]!, generated.video, 72), /provider is not implemented for strategy: generate/);
});

test("asset acquisition output schema is strict and versioned", () => {
    const valid = { version: 1, bindings: { assetPlanningStageRunId: "plan", assetPlanningOutputSha256: "a".repeat(64) }, video: { format: "short", aspectRatio: "9:16", width: 1080, height: 1920, durationSeconds: 5, fps: 30 }, manifest: { artifactId: "manifest", path: "data/artifacts/job/asset_acquisition/run/manifest.json", sha256: "b".repeat(64), sizeBytes: 1 }, scenes: [{ sceneId: "scene-1", strategy: "local_graphic", status: "resolved", sceneSpec: { artifactId: "scene", path: "data/artifacts/job/asset_acquisition/run/scene-1/scene-spec.json", sha256: "c".repeat(64), sizeBytes: 1 } }] };
    assert.doesNotThrow(() => AssetAcquisitionOutputSchema.parse(valid));
    assert.throws(() => AssetAcquisitionOutputSchema.parse({ ...valid, version: 2 }), /expected 1/);
});

test("artifact paths are constrained to the job stage directory", () => {
    assert.doesNotThrow(() => assertSafeArtifactPath("job", "run", "data/artifacts/job/asset_acquisition/run/manifest.json"));
    assert.throws(() => assertSafeArtifactPath("job", "run", "data/artifacts/job/asset_acquisition/run/../other.json"), /unsafe|outside/);
    assert.throws(() => assertSafeArtifactPath("job", "run", "C:/elsewhere/file.json"), /unsafe|outside/);
});

test("generic advancement carries rowid through persisted acquisition recovery", () => {
    const job = "8ab8db20-2f94-48b6-b2f4-cd0a6cf5645a";
    const stageRun = "9c56be72-5a78-4a10-a11f-2cd6aab552be";
    const copy = path.resolve("data", "smoke", `rowid-recovery-${crypto.randomUUID()}.db`);
    fs.copyFileSync(path.resolve("data", "harness.db"), copy);
    const db = new Database(copy);
    try {
        // Keep this copied fixture isolated from any later terminal state in
        // the checked-in database; acquisition recovery needs one active run.
        db.prepare("DELETE FROM approvals WHERE job_id=? AND stage='final_approval'").run(job);
        db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='final_approval'").run(job);
        db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage IN ('render','render_qa')").run(job);
        db.prepare("UPDATE jobs SET current_stage='asset_acquisition', status='running' WHERE id=?").run(job);
        db.prepare("UPDATE stage_runs SET status='running', finished_at=NULL WHERE id=?").run(stageRun);
        const beforeIds = (db.prepare("SELECT id FROM artifacts WHERE job_id=? AND stage='asset_acquisition' ORDER BY id").all(job) as { id: string }[]).map(row => row.id);
        const beforeOutput = (db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(stageRun) as { output_json: string }).output_json;
        const beforeEvents = (db.prepare("SELECT COUNT(*) AS count FROM events WHERE job_id=? AND type='asset_acquisition_completed'").get(job) as { count: number }).count;
        const advanced = advancePipelineStage(db, job);
        const afterIds = (db.prepare("SELECT id FROM artifacts WHERE job_id=? AND stage='asset_acquisition' ORDER BY id").all(job) as { id: string }[]).map(row => row.id);
        const afterOutput = (db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(stageRun) as { output_json: string }).output_json;
        const afterEvents = (db.prepare("SELECT COUNT(*) AS count FROM events WHERE job_id=? AND type='asset_acquisition_completed'").get(job) as { count: number }).count;
        assert.equal(advanced.current_stage, "render");
        assert.deepEqual(afterIds, beforeIds);
        assert.equal(afterOutput, beforeOutput);
        assert.equal(afterEvents, beforeEvents);
    } finally { db.close(); fs.rmSync(copy, { force: true }); }
});
