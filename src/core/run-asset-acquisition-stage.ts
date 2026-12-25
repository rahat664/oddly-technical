import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import { getJobById } from "../db/jobs.js";
import { advancePipelineStage, assertAssetPlanningOutput } from "../db/stages.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { AssetPlanningOutputSchema, type AssetPlanScene, type AssetPlanningOutput } from "./asset-planning-output.js";
import { canonicalJsonBytes, sha256 } from "./canonical-json.js";
import { loadAssetAcquisitionConfig } from "./asset-acquisition-config.js";
import { AssetAcquisitionOutputSchema, LocalGraphicSceneSpecSchema, type AssetAcquisitionOutput, type LocalGraphicSceneSpec } from "./asset-acquisition-output.js";
import { normalizeSceneMotionPolicy } from "./scene-motion-policy.js";
import { publishStageDirectory } from "./publish-stage-directory.js";

export const ASSET_ACQUISITION_MANIFEST_KIND = "asset_acquisition_manifest";
export const ASSET_LOCAL_GRAPHIC_SCENE_SPEC_KIND = "asset_local_graphic_scene_spec";
type StageRow = { id: string; rowid: number; output_json: string | null };
type Artifact = { id: string; job_id: string; stage: string; kind: string; path: string; sha256: string | null; metadata_json: string | null };
export type AssetAcquisitionStageResult = { status: "completed"; output: AssetAcquisitionOutput; job: ReturnType<typeof getJobById> } | { status: "failed"; error: string; job: ReturnType<typeof getJobById> };

function templateFamily(type: LocalGraphicSceneSpec["visual"]["type"]): string { return ({ motion_graphic: "explainer_motion_v1", diagram: "diagram_v1", typography: "typography_v1", icon_animation: "icon_explainer_v1" })[type]; }
export function buildLocalGraphicSceneSpec(scene: AssetPlanScene, video: AssetPlanningOutput["video"], safeAreaPx = loadAssetAcquisitionConfig().safeAreaPx): LocalGraphicSceneSpec {
    if (scene.visual.type === "stock_video" || scene.visual.type === "stock_image" || scene.visual.type === "generated_image") throw new Error(`Asset acquisition provider is not implemented for strategy: ${scene.acquisition.strategy}`);
    return LocalGraphicSceneSpecSchema.parse({ version: 1, sceneId: scene.id, canvas: { width: video.width, height: video.height, aspectRatio: video.aspectRatio }, timing: { startSeconds: scene.narration.startSeconds, endSeconds: scene.narration.endSeconds, durationSeconds: scene.narration.durationSeconds }, narration: { sectionIds: scene.narration.sectionIds, text: scene.narration.text }, visual: { type: scene.visual.type, description: scene.visual.description, composition: scene.visual.composition, motion: normalizeSceneMotionPolicy(scene.visual.motion) }, onScreenText: scene.onScreenText, renderIntent: { resourceType: "local_graphic", templateFamily: templateFamily(scene.visual.type), animationPolicy: "plan_defined", safeAreaPx } });
}

export function acquireScene(scene: AssetPlanScene, video: AssetPlanningOutput["video"], safeAreaPx: number): LocalGraphicSceneSpec {
    if (scene.acquisition.strategy !== "local_graphic") throw new Error(`Asset acquisition provider is not implemented for strategy: ${scene.acquisition.strategy}`);
    return buildLocalGraphicSceneSpec(scene, video, safeAreaPx);
}

function artifactRoot(): string { return process.env.HARNESS_ARTIFACT_ROOT ? path.resolve(process.env.HARNESS_ARTIFACT_ROOT) : path.resolve(process.cwd(), "data", "artifacts"); }
function relativeArtifactPath(jobId: string, stageId: string, suffix: string): string { return ["data", "artifacts", jobId, "asset_acquisition", stageId, suffix].join("/"); }
export function assertSafeArtifactPath(jobId: string, stageId: string, relative: string): string {
    if (path.isAbsolute(relative) || relative.split(/[\\/]+/u).includes("..")) throw new Error("Asset acquisition artifact path is unsafe");
    const expectedRoot = path.resolve(artifactRoot(), jobId, "asset_acquisition", stageId);
    const marker = "data/artifacts/";
    const resolved = process.env.HARNESS_ARTIFACT_ROOT && relative.startsWith(marker)
        ? path.join(artifactRoot(), relative.slice(marker.length))
        : path.resolve(process.cwd(), relative);
    if (resolved !== expectedRoot && !resolved.startsWith(`${expectedRoot}${path.sep}`)) throw new Error("Asset acquisition artifact path is outside the stage directory");
    return resolved;
}
function readJson(filePath: string): unknown { return JSON.parse(fs.readFileSync(filePath, "utf8")); }
function sameJson(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
function artifactFor(db: Database.Database, id: string): Artifact | undefined { return db.prepare("SELECT id,job_id,stage,kind,path,sha256,metadata_json FROM artifacts WHERE id=?").get(id) as Artifact | undefined; }
function verifyArtifact(db: Database.Database, artifactRef: { artifactId: string; path: string; sha256: string; sizeBytes: number }, jobId: string, stageId: string, kind: string): { artifact: Artifact; absolutePath: string } {
    const artifact = artifactFor(db, artifactRef.artifactId);
    if (!artifact || artifact.job_id !== jobId || artifact.stage !== "asset_acquisition" || artifact.kind !== kind || artifact.path !== artifactRef.path || artifact.sha256 !== artifactRef.sha256) throw new Error("Asset acquisition artifact binding is invalid");
    const absolutePath = assertSafeArtifactPath(jobId, stageId, artifact.path);
    if (!fs.existsSync(absolutePath)) throw new Error("Asset acquisition artifact file is missing");
    const stat = fs.statSync(absolutePath); if (stat.size !== artifactRef.sizeBytes) throw new Error("Asset acquisition artifact size does not match output");
    if (sha256(fs.readFileSync(absolutePath)) !== artifactRef.sha256) throw new Error("Asset acquisition artifact SHA-256 does not match output");
    return { artifact, absolutePath };
}

export function assertAssetAcquisitionOutput(db: Database.Database, jobId: string, runningStage: StageRow): AssetAcquisitionOutput {
    const output = AssetAcquisitionOutputSchema.parse(runningStage.output_json ? JSON.parse(runningStage.output_json) : null);
    const source = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='asset_planning' AND status='completed' AND rowid<?").get(output.bindings.assetPlanningStageRunId, jobId, runningStage.rowid) as StageRow | undefined;
    if (!source) throw new Error("Asset acquisition asset_planning lineage is invalid");
    assertAssetPlanningOutput(db, jobId, source);
    const sourceOutput = AssetPlanningOutputSchema.parse(source.output_json ? JSON.parse(source.output_json) : null);
    const sourceHash = sha256(canonicalJsonBytes(sourceOutput)); if (sourceHash !== output.bindings.assetPlanningOutputSha256) throw new Error("Asset acquisition source plan SHA-256 does not match");
    if (!sameJson(output.video, sourceOutput.video)) throw new Error("Asset acquisition video does not match source asset plan");
    if (output.scenes.length !== sourceOutput.scenes.length) throw new Error("Asset acquisition scene count does not match source asset plan");
    const manifest = verifyArtifact(db, output.manifest, jobId, runningStage.id, ASSET_ACQUISITION_MANIFEST_KIND);
    const manifestJson = AssetAcquisitionManifestSchema.parse(readJson(manifest.absolutePath));
    if (manifestJson.jobId !== jobId || manifestJson.assetAcquisitionStageRunId !== runningStage.id || manifestJson.assetPlanningStageRunId !== source.id || manifestJson.assetPlanningOutputSha256 !== sourceHash || !sameJson(manifestJson.video, sourceOutput.video)) throw new Error("Asset acquisition manifest binding is invalid");
    if (manifestJson.scenes.length !== sourceOutput.scenes.length) throw new Error("Asset acquisition manifest scene count is invalid");
    for (const [index, sourceScene] of sourceOutput.scenes.entries()) {
        const current = output.scenes[index]; const manifestScene = manifestJson.scenes[index];
        if (!current || !manifestScene || current.sceneId !== sourceScene.id || current.sceneId !== manifestScene.sceneId || current.strategy !== "local_graphic" || manifestScene.strategy !== "local_graphic") throw new Error("Asset acquisition scene order or strategy is invalid");
        const checked = verifyArtifact(db, current.sceneSpec, jobId, runningStage.id, ASSET_LOCAL_GRAPHIC_SCENE_SPEC_KIND);
        if (manifestScene.sceneSpecPath !== current.sceneSpec.path || manifestScene.sceneSpecSha256 !== current.sceneSpec.sha256) throw new Error("Asset acquisition manifest scene reference is invalid");
        const spec = LocalGraphicSceneSpecSchema.parse(readJson(checked.absolutePath));
        if (spec.sceneId !== sourceScene.id || !sameJson(spec.timing, { startSeconds: sourceScene.narration.startSeconds, endSeconds: sourceScene.narration.endSeconds, durationSeconds: sourceScene.narration.durationSeconds }) || !sameJson(spec.narration, { sectionIds: sourceScene.narration.sectionIds, text: sourceScene.narration.text }) || spec.visual.type !== sourceScene.visual.type || spec.visual.description !== sourceScene.visual.description || spec.visual.composition !== sourceScene.visual.composition || normalizeSceneMotionPolicy(spec.visual.motion) !== normalizeSceneMotionPolicy(sourceScene.visual.motion) || !sameJson(spec.onScreenText, sourceScene.onScreenText)) throw new Error("Asset acquisition scene spec does not match source asset plan");
    }
    return output;
}

export const AssetAcquisitionManifestSchema = z.object({ version: z.literal(1), jobId: z.string().min(1), assetAcquisitionStageRunId: z.string().min(1), assetPlanningStageRunId: z.string().min(1), assetPlanningOutputSha256: z.string().regex(/^[a-f0-9]{64}$/), video: z.object({ format: z.literal("short"), aspectRatio: z.literal("9:16"), width: z.literal(1080), height: z.literal(1920), durationSeconds: z.number().finite().positive(), fps: z.literal(30) }).strict(), scenes: z.array(z.object({ sceneId: z.string(), strategy: z.literal("local_graphic"), sceneSpecPath: z.string(), sceneSpecSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()) }).strict();

export async function runAssetAcquisitionStage(db: Database.Database, jobId: string): Promise<AssetAcquisitionStageResult> {
    const job = getJobById(db, jobId); if (!job || job.status !== "running" || job.current_stage !== "asset_acquisition") throw new Error("Job must be running at asset_acquisition");
    const runs = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='asset_acquisition' AND status='running' ORDER BY rowid DESC").all(jobId) as StageRow[];
    if (runs.length !== 1) throw new Error(runs.length ? "Multiple active asset_acquisition stage runs" : "No active asset_acquisition stage run");
    const stage = runs[0]!;
    try {
        if (stage.output_json) { const output = assertAssetAcquisitionOutput(db, jobId, stage); return { status: "completed", output, job: advancePipelineStage(db, jobId) }; }
        const source = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='asset_planning' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, stage.rowid) as StageRow | undefined;
        if (!source) throw new Error("Completed asset_planning stage run is missing");
        assertAssetPlanningOutput(db, jobId, source);
        const plan = AssetPlanningOutputSchema.parse(source.output_json ? JSON.parse(source.output_json) : null);
        const sourceHash = sha256(canonicalJsonBytes(plan)); const config = loadAssetAcquisitionConfig();
        const finalRoot = path.resolve(artifactRoot(), jobId, "asset_acquisition", stage.id); const tempRoot = `${finalRoot}.tmp-${crypto.randomUUID()}`; await fsp.mkdir(tempRoot, { recursive: true });
        try {
            const sceneRefs: AssetAcquisitionOutput["scenes"] = []; const manifestScenes: { sceneId: string; strategy: "local_graphic"; sceneSpecPath: string; sceneSpecSha256: string }[] = [];
            for (const scene of plan.scenes) { const spec = acquireScene(scene, plan.video, config.safeAreaPx); const artifactId = crypto.randomUUID(); const relative = relativeArtifactPath(jobId, stage.id, `${scene.id}/scene-spec.json`); const file = path.join(tempRoot, scene.id, "scene-spec.json"); await fsp.mkdir(path.dirname(file), { recursive: true }); const bytes = canonicalJsonBytes(spec); await fsp.writeFile(file, bytes); const hash = sha256(bytes); sceneRefs.push({ sceneId: scene.id, strategy: "local_graphic", status: "resolved", sceneSpec: { artifactId, path: relative, sha256: hash, sizeBytes: bytes.length } }); manifestScenes.push({ sceneId: scene.id, strategy: "local_graphic", sceneSpecPath: relative, sceneSpecSha256: hash }); }
            const manifestId = crypto.randomUUID(); const manifestPath = relativeArtifactPath(jobId, stage.id, "manifest.json"); const manifest = { version: 1, jobId, assetAcquisitionStageRunId: stage.id, assetPlanningStageRunId: source.id, assetPlanningOutputSha256: sourceHash, video: plan.video, scenes: manifestScenes }; const manifestBytes = canonicalJsonBytes(manifest); await fsp.writeFile(path.join(tempRoot, "manifest.json"), manifestBytes); const output = AssetAcquisitionOutputSchema.parse({ version: 1, bindings: { assetPlanningStageRunId: source.id, assetPlanningOutputSha256: sourceHash }, video: plan.video, manifest: { artifactId: manifestId, path: manifestPath, sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length }, scenes: sceneRefs });
            if (fs.existsSync(finalRoot)) throw new Error("Asset acquisition artifact directory already exists"); await fsp.mkdir(path.dirname(finalRoot), { recursive: true }); await publishStageDirectory(tempRoot, finalRoot);
            const transaction = db.transaction(() => { db.prepare("INSERT INTO artifacts (id,job_id,stage,kind,path,sha256,metadata_json) VALUES (?,?,?,?,?,?,?)").run(manifestId, jobId, "asset_acquisition", ASSET_ACQUISITION_MANIFEST_KIND, manifestPath, output.manifest.sha256, JSON.stringify({ version: 1, assetAcquisitionStageRunId: stage.id, assetPlanningStageRunId: source.id, sceneCount: output.scenes.length })); for (const scene of output.scenes) db.prepare("INSERT INTO artifacts (id,job_id,stage,kind,path,sha256,metadata_json) VALUES (?,?,?,?,?,?,?)").run(scene.sceneSpec.artifactId, jobId, "asset_acquisition", ASSET_LOCAL_GRAPHIC_SCENE_SPEC_KIND, scene.sceneSpec.path, scene.sceneSpec.sha256, JSON.stringify({ version: 1, assetAcquisitionStageRunId: stage.id, assetPlanningStageRunId: source.id, sceneId: scene.sceneId, strategy: scene.strategy, visualType: plan.scenes.find(item => item.id === scene.sceneId)?.visual.type })); const updated = db.prepare("UPDATE stage_runs SET output_json=? WHERE id=? AND status='running' AND output_json IS NULL").run(JSON.stringify(output), stage.id); if (updated.changes !== 1) throw new Error("Asset acquisition stage state changed while saving output"); appendResearchEvent(db, jobId, "asset_acquisition_completed", { assetAcquisitionStageRunId: stage.id, assetPlanningStageRunId: source.id, assetPlanningOutputSha256: sourceHash, sceneCount: output.scenes.length, manifestArtifactId: manifestId, strategies: { local_graphic: output.scenes.length, stock_search: 0, generate: 0 } }); });
            try { transaction(); } catch (error) { await fsp.rm(finalRoot, { recursive: true, force: true }); throw error; }
            return { status: "completed", output, job: advancePipelineStage(db, jobId) };
        } finally { if (fs.existsSync(tempRoot)) await fsp.rm(tempRoot, { recursive: true, force: true }); }
    } catch (error) { return { status: "failed", error: error instanceof Error ? error.message : String(error), job: getJobById(db, jobId) }; }
}
