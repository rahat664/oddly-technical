import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import { getJobById } from "../db/jobs.js";
import {
  advancePipelineStage,
  assertAssetPlanningOutput,
  assertVoiceGenerationOutput,
} from "../db/stages.js";
import {
  assertAssetAcquisitionOutput,
  assertSafeArtifactPath,
} from "./run-asset-acquisition-stage.js";
import { appendResearchEvent } from "../db/research-audit.js";
import {
  AssetPlanningOutputSchema,
  type AssetPlanningOutput,
} from "./asset-planning-output.js";
import {
  AssetAcquisitionOutputSchema,
  type AssetAcquisitionOutput,
  LocalGraphicSceneSpecSchema,
  type LocalGraphicSceneSpec,
} from "./asset-acquisition-output.js";
import { canonicalJsonBytes, sha256 } from "./canonical-json.js";
import { RenderOutputSchema, RenderOutputV2Schema, type RenderOutput } from "./render-output.js";
import { loadRenderPolicy, type RenderPolicy } from "./render-policy.js";
import {
  captionsSrt,
  probeRenderedVideo,
  renderLocalGraphicScenes,
  buildSceneFamilyContext,
  renderDiagnostics,
  runFfmpeg,
  buildSceneMotionFilterGraph,
  srtTimestamp,
  measureIntegratedLoudness,
  CAMERA_MOTION_PROFILE,
} from "./render-engine.js";
import { probeWavSync } from "./audio-validation.js";
import fsSync from "node:fs";
import { publishStageDirectory } from "./publish-stage-directory.js";

const MANIFEST_KIND = "render_manifest",
  FRAME_KIND = "render_scene_frame",
  CAPTIONS_KIND = "render_captions_srt",
  VIDEO_KIND = "render_video";
type StageRow = { id: string; rowid: number; output_json: string | null };
type Artifact = {
  id: string;
  job_id: string;
  stage: string;
  kind: string;
  path: string;
  sha256: string | null;
};
export const RenderManifestV1Schema = z
  .object({
    version: z.literal(1),
    jobId: z.string(),
    renderStageRunId: z.string(),
    assetAcquisitionStageRunId: z.string(),
    assetPlanningStageRunId: z.string(),
    voiceGenerationStageRunId: z.string(),
    narrationAudioArtifactId: z.string(),
    narrationAudioSha256: z.string(),
    assetAcquisitionManifestArtifactId: z.string(),
    video: z
      .object({
        format: z.literal("short"),
        aspectRatio: z.literal("9:16"),
        width: z.literal(1080),
        height: z.literal(1920),
        durationSeconds: z.number(),
        fps: z.literal(30),
      })
      .strict(),
    scenes: z.array(
      z
        .object({
          sceneId: z.string(),
          framePath: z.string(),
          frameSha256: z.string(),
        })
        .strict(),
    ),
    captionsPath: z.string(),
    captionsSha256: z.string(),
    encoderPreferred: z.string(),
    encoderUsed: z.enum(["h264_qsv", "libx264"]),
    fallbackUsed: z.boolean(),
    finalVideoPath: z.string(),
    finalVideoSha256: z.string(),
  })
  .strict();
export const RenderManifestV2Schema = RenderManifestV1Schema.extend({
  version: z.literal(2),
  cameraMotion: z.literal("gentle_pan_zoom_v1").optional(),
  audioNormalization: z.object({ targetIntegratedLufs: z.literal(-16), targetTruePeakDbfs: z.literal(-1.5), before: z.object({ integratedLufs: z.number(), truePeakDbfs: z.number() }).strict(), after: z.object({ integratedLufs: z.number(), truePeakDbfs: z.number() }).strict() }).strict().optional(),
  frameDiagnostics: z.array(z.object({
      sceneId: z.string(), primitiveFamily: z.string(), semanticIntents: z.array(z.string()), baseVisualSeedSha256: z.string(), appliedPrimitives: z.array(z.string()), primitiveMetrics: z.object({ matrixInstanceCount: z.number().int().nonnegative(), damagedModuleCount: z.number().int().nonnegative(), recoveryModuleCount: z.number().int().nonnegative(), connectorCount: z.number().int().nonnegative(), percentageEmphasisCount: z.number().int().nonnegative() }).strict().optional(),
  }).strict()).min(1),
});
export const AnyRenderManifestSchema = z.discriminatedUnion("version", [RenderManifestV1Schema, RenderManifestV2Schema]);
export const RenderManifestSchema = AnyRenderManifestSchema;
const root = () => process.env.HARNESS_ARTIFACT_ROOT ? path.resolve(process.env.HARNESS_ARTIFACT_ROOT) : path.resolve(process.cwd(), "data", "artifacts");
function artifactFile(relative: string): string { const marker="data/artifacts/"; return process.env.HARNESS_ARTIFACT_ROOT && relative.startsWith(marker) ? path.join(root(), relative.slice(marker.length)) : path.resolve(process.cwd(), relative); }
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function pngDimensions(file: string): {
  format: string;
  width: number;
  height: number;
} {
  const b = fsSync.readFileSync(file);
  if (
    b.length < 24 ||
    b.readUInt32BE(0) !== 0x89504e47 ||
    b.readUInt32BE(4) !== 0x0d0a1a0a
  )
    throw new Error("Render frame is not a valid PNG");
  return {
    format: "png",
    width: b.readUInt32BE(16),
    height: b.readUInt32BE(20),
  };
}
function awaitMeta(file: string): {
  format: string;
  width: number;
  height: number;
} {
  return pngDimensions(file);
}
export function safeRenderPath(
  jobId: string,
  stageId: string,
  relative: string,
): string {
  if (path.isAbsolute(relative) || relative.split(/[\\/]+/u).includes(".."))
    throw new Error("Render artifact path is unsafe");
  const base = path.resolve(root(), jobId, "render", stageId),
    resolved = artifactFile(relative);
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`))
    throw new Error("Render artifact path is outside the stage directory");
  return resolved;
}
const rel = (job: string, stage: string, suffix: string) =>
  ["data", "artifacts", job, "render", stage, suffix].join("/");
function artifact(db: Database.Database, id: string): Artifact | undefined {
  return db
    .prepare(
      "SELECT id,job_id,stage,kind,path,sha256 FROM artifacts WHERE id=?",
    )
    .get(id) as Artifact | undefined;
}
function verifyRef(
  db: Database.Database,
  ref: { artifactId: string; path: string; sha256: string; sizeBytes: number },
  job: string,
  stage: string,
  kind: string,
): string {
  const row = artifact(db, ref.artifactId);
  if (
    !row ||
    row.job_id !== job ||
    row.stage !== "render" ||
    row.kind !== kind ||
    row.path !== ref.path ||
    row.sha256 !== ref.sha256
  )
    throw new Error("Render artifact binding is invalid");
  const file = safeRenderPath(job, stage, ref.path);
  if (!fsSync.existsSync(file))
    throw new Error("Render artifact file is missing");
  const stat = fsSync.statSync(file);
  if (stat.size !== ref.sizeBytes)
    throw new Error("Render artifact size does not match output");
  if (sha256(fsSync.readFileSync(file)) !== ref.sha256)
    throw new Error("Render artifact SHA-256 does not match output");
  return file;
}
function audioPath(
  db: Database.Database,
  job: string,
  plan: AssetPlanningOutput,
): string {
  const row = db
    .prepare(
      "SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'",
    )
    .get(plan.bindings.voiceGenerationStageRunId, job) as StageRow | undefined;
  if (!row) throw new Error("Render voice_generation lineage is missing");
  const voice = assertVoiceGenerationOutput(db, job, row);
  const a = artifact(db, voice.audio.artifactId);
  if (!a || a.path !== voice.audio.path)
    throw new Error("Render narration artifact binding is invalid");
  return artifactFile(a.path);
}
export function assertRenderOutput(
  db: Database.Database,
  job: string,
  running: StageRow,
): RenderOutput {
  const out = RenderOutputSchema.parse(
    running.output_json ? JSON.parse(running.output_json) : null,
  );
  const acquisitionRow = db
    .prepare(
      "SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='asset_acquisition' AND status='completed' AND rowid<?",
    )
    .get(out.bindings.assetAcquisitionStageRunId, job, running.rowid) as
    StageRow | undefined;
  if (!acquisitionRow)
    throw new Error("Render asset_acquisition lineage is invalid");
  const acquisition = assertAssetAcquisitionOutput(db, job, acquisitionRow);
  const planRow = db
    .prepare(
      "SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='asset_planning' AND status='completed'",
    )
    .get(acquisition.bindings.assetPlanningStageRunId, job) as
    StageRow | undefined;
  if (!planRow) throw new Error("Render asset_planning lineage is missing");
  assertAssetPlanningOutput(db, job, planRow);
  const plan = AssetPlanningOutputSchema.parse(
    planRow.output_json ? JSON.parse(planRow.output_json) : null,
  );
  if (
    out.bindings.assetPlanningStageRunId !== planRow.id ||
    out.bindings.voiceQaStageRunId !== plan.bindings.voiceQaStageRunId ||
    out.bindings.voiceGenerationStageRunId !==
      plan.bindings.voiceGenerationStageRunId ||
    out.bindings.scriptGenerationStageRunId !==
      plan.bindings.scriptGenerationStageRunId
  )
    throw new Error("Render lineage binding is invalid");
  const voiceRow = db
    .prepare(
      "SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'",
    )
    .get(plan.bindings.voiceGenerationStageRunId, job) as StageRow | undefined;
  if (!voiceRow) throw new Error("Render voice_generation lineage is missing");
  const voiceOutput = assertVoiceGenerationOutput(db, job, voiceRow);
  const voicePath = audioPath(db, job, plan);
  if (!fsSync.existsSync(voicePath))
    throw new Error("Render narration file is missing");
  const audioProbe = probeWavSync(voicePath, 24_000);
  if (
    Math.abs(audioProbe.durationSeconds - plan.video.durationSeconds) > 0.15 ||
    Math.abs(audioProbe.durationSeconds - voiceOutput.audio.durationSeconds) > 0.05
  )
    throw new Error("Render narration duration does not match approved duration");
  if (out.frames.length !== acquisition.scenes.length)
    throw new Error("Render frame count is invalid");
  for (const [i, scene] of acquisition.scenes.entries()) {
    const frame = out.frames[i];
    if (!frame || frame.sceneId !== scene.sceneId)
      throw new Error("Render frame order is invalid");
    const file = verifyRef(db, frame, job, running.id, FRAME_KIND);
    const meta = awaitMeta(file);
    if (meta.width !== 1080 || meta.height !== 1920 || meta.format !== "png")
      throw new Error("Render frame PNG contract is invalid");
    const specRef = scene.sceneSpec;
    const specArtifact = db
      .prepare("SELECT path FROM artifacts WHERE id=?")
      .get(specRef.artifactId) as { path: string } | undefined;
    if (!specArtifact) throw new Error("Render source scene spec is missing");
    const spec = LocalGraphicSceneSpecSchema.parse(
      JSON.parse(
        fsSync.readFileSync(
          assertSafeArtifactPath(job, acquisitionRow.id, specArtifact.path),
          "utf8",
        ),
      ),
    );
    if (frame.sceneId !== spec.sceneId)
      throw new Error("Render frame scene spec binding is invalid");
  }
  const captionsFile = verifyRef(
    db,
    out.captions,
    job,
    running.id,
    CAPTIONS_KIND,
  );
  const captions = fsSync.readFileSync(captionsFile, "utf8");
  if (out.captions.cueCount !== acquisition.scenes.length)
    throw new Error("Render caption cue count is invalid");
  const expectedCaptions = [] as LocalGraphicSceneSpec[];
  for (const scene of acquisition.scenes) {
    const text = scene.sceneSpec;
    const specArtifact = db
      .prepare("SELECT path FROM artifacts WHERE id=?")
      .get(text.artifactId) as { path: string } | undefined;
    if (!specArtifact) throw new Error("Render scene spec artifact is missing");
    const spec = LocalGraphicSceneSpecSchema.parse(
      JSON.parse(
        fsSync.readFileSync(
          assertSafeArtifactPath(job, acquisitionRow.id, specArtifact.path),
          "utf8",
        ),
      ),
    );
    expectedCaptions.push(spec);
  }
  if (captions !== captionsSrt(expectedCaptions))
    throw new Error("Render captions do not match acquired narration");
  if ("frameDiagnostics" in out && out.frameDiagnostics) {
    const context = buildSceneFamilyContext(expectedCaptions, out.bindings.assetAcquisitionStageRunId);
    const expected = expectedCaptions.map((spec) => renderDiagnostics(spec, context));
    const comparable = out.frameDiagnostics.map((item, i) => {
      const expectedItem = expected[i]!;
      const historicalSizeComparison = expectedItem.semanticIntents.includes("sizeComparison") &&
        item.appliedPrimitives.includes("size_comparison") &&
        item.primitiveMetrics?.matrixInstanceCount === 2 &&
        item.primitiveMetrics.damagedModuleCount === 0 &&
        item.primitiveMetrics.recoveryModuleCount === 0;
      const historicalGenericFrame = item.primitiveFamily === "generic_geometric_visual" &&
        item.appliedPrimitives.includes("generic_geometric_visual") &&
        expectedItem.primitiveFamily.startsWith("generic_");
      return {
        ...item,
        primitiveFamily: historicalGenericFrame ? expectedItem.primitiveFamily : item.primitiveFamily,
        appliedPrimitives: historicalGenericFrame ? expectedItem.appliedPrimitives.filter(value => !value.startsWith("generic_")) : item.appliedPrimitives,
        semanticIntents: historicalSizeComparison ? expectedItem.semanticIntents : historicalGenericFrame ? expectedItem.semanticIntents.filter(value => !value.startsWith("composition_")) : item.semanticIntents,
        primitiveMetrics: undefined,
      };
    });
    const expectedComparable = expected.map((item, i) => {
      const actual = out.frameDiagnostics![i]!;
      const historicalGenericFrame = actual.primitiveFamily === "generic_geometric_visual" && actual.appliedPrimitives.includes("generic_geometric_visual") && item.primitiveFamily.startsWith("generic_");
      return { ...item, ...(historicalGenericFrame ? { appliedPrimitives: item.appliedPrimitives.filter(value => !value.startsWith("generic_")), semanticIntents: item.semanticIntents.filter(value => !value.startsWith("composition_")) } : {}), primitiveMetrics: undefined };
    });
    if (JSON.stringify(comparable) !== JSON.stringify(expectedComparable))
      throw new Error("Render visual diagnostics are invalid");
    for (const [i, item] of out.frameDiagnostics.entries())
      if (item.primitiveMetrics && JSON.stringify(item.primitiveMetrics) !== JSON.stringify(expected[i]!.primitiveMetrics)) throw new Error("Render primitive metrics are invalid");
  }
  const manifestFile = verifyRef(
    db,
    out.manifest,
    job,
    running.id,
    MANIFEST_KIND,
  );
  const manifest = RenderManifestSchema.parse(
    JSON.parse(fsSync.readFileSync(manifestFile, "utf8")),
  );
  if (
    manifest.jobId !== job ||
    manifest.renderStageRunId !== running.id ||
    manifest.assetAcquisitionStageRunId !==
      out.bindings.assetAcquisitionStageRunId ||
    manifest.assetPlanningStageRunId !== planRow.id ||
    manifest.voiceGenerationStageRunId !==
      plan.bindings.voiceGenerationStageRunId ||
    manifest.encoderUsed !== out.encoder.used ||
    manifest.finalVideoPath !== out.video.path ||
    manifest.assetAcquisitionManifestArtifactId !== acquisition.manifest.artifactId ||
    manifest.narrationAudioArtifactId !== voiceOutput.audio.artifactId ||
    manifest.narrationAudioSha256 !== voiceOutput.audio.sha256
  )
    throw new Error("Render manifest binding is invalid");
  if (manifest.scenes.length !== out.frames.length)
    throw new Error("Render manifest scene count is invalid");
  for (const [i, frame] of out.frames.entries()) {
    const entry = manifest.scenes[i];
    if (
      !entry ||
      entry.sceneId !== frame.sceneId ||
      entry.framePath !== frame.path ||
      entry.frameSha256 !== frame.sha256
    )
      throw new Error("Render manifest frame reference is invalid");
  }
  if (
    manifest.captionsPath !== out.captions.path ||
    manifest.captionsSha256 !== out.captions.sha256 ||
    manifest.finalVideoSha256 !== out.video.sha256 ||
    manifest.assetPlanningStageRunId !== out.bindings.assetPlanningStageRunId ||
    manifest.voiceGenerationStageRunId !== out.bindings.voiceGenerationStageRunId
  )
    throw new Error("Render manifest artifact binding is invalid");
  if (JSON.stringify("frameDiagnostics" in manifest ? manifest.frameDiagnostics?.map((item) => ({ ...item, primitiveMetrics: undefined })) : null) !== JSON.stringify("frameDiagnostics" in out ? out.frameDiagnostics?.map((item) => ({ ...item, primitiveMetrics: undefined })) : null))
    throw new Error("Render manifest diagnostics are invalid");
  const videoFile = verifyRef(db, out.video, job, running.id, VIDEO_KIND);
  const probe = probeRenderedVideo(videoFile);
  if (
    probe.width !== 1080 ||
    probe.height !== 1920 ||
    probe.videoCodec !== "h264" ||
    probe.audioCodec !== "aac" ||
    Math.abs(probe.fps - 30) > 0.05 ||
    Math.abs(probe.durationSeconds - plan.video.durationSeconds) > 0.15
  )
    throw new Error("Rendered video media contract is invalid");
  return out;
}
export async function runRenderStage(
  db: Database.Database,
  jobId: string,
): Promise<
  | {
      status: "completed";
      output: RenderOutput;
      job: ReturnType<typeof getJobById>;
    }
  | { status: "failed"; error: string; job: ReturnType<typeof getJobById> }
> {
  const job = getJobById(db, jobId);
  if (!job || job.status !== "running" || job.current_stage !== "render")
    throw new Error("Job must be running at render");
  const runs = db
    .prepare(
      "SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='render' AND status='running' ORDER BY rowid DESC",
    )
    .all(jobId) as StageRow[];
  if (runs.length !== 1)
    throw new Error(
      runs.length
        ? "Multiple active render stage runs"
        : "No active render stage run",
    );
  const stage = runs[0]!;
  try {
    if (stage.output_json) {
      const output = assertRenderOutput(db, jobId, stage);
      return {
        status: "completed",
        output,
        job: advancePipelineStage(db, jobId),
      };
    }
    const acquisition = db
      .prepare(
        "SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='asset_acquisition' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1",
      )
      .get(jobId, stage.rowid) as StageRow | undefined;
    if (!acquisition)
      throw new Error("Completed asset_acquisition stage run is missing");
    const acq = assertAssetAcquisitionOutput(db, jobId, acquisition);
    const planRow = db
      .prepare(
        "SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='asset_planning' AND status='completed'",
      )
      .get(acq.bindings.assetPlanningStageRunId, jobId) as StageRow | undefined;
    if (!planRow) throw new Error("Render asset_planning lineage is missing");
    assertAssetPlanningOutput(db, jobId, planRow);
    const plan = AssetPlanningOutputSchema.parse(
      planRow.output_json ? JSON.parse(planRow.output_json) : null,
    );
    const voice = db
      .prepare(
        "SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'",
      )
      .get(plan.bindings.voiceGenerationStageRunId, jobId) as
      StageRow | undefined;
    if (!voice) throw new Error("Render voice_generation lineage is missing");
    const voiceOut = assertVoiceGenerationOutput(db, jobId, voice);
    const audio = artifactFile(voiceOut.audio.path);
    const policy = loadRenderPolicy();
    const finalRoot = path.resolve(root(), jobId, "render", stage.id),
      temp = `${finalRoot}.tmp-${crypto.randomUUID()}`;
    await fsp.mkdir(path.join(temp, "frames"), { recursive: true });
    try {
      const specs = [];
      for (const scene of acq.scenes) {
        const a = db
          .prepare(
            "SELECT path FROM artifacts WHERE id=? AND stage='asset_acquisition'",
          )
          .get(scene.sceneSpec.artifactId) as { path: string } | undefined;
        if (!a) throw new Error("Render scene spec artifact is missing");
        specs.push(
          LocalGraphicSceneSpecSchema.parse(
              JSON.parse(
              await fsp.readFile(
                assertSafeArtifactPath(jobId, acquisition.id, a.path),
                "utf8",
              ),
            ),
          ),
        );
      }
      const rendered = await renderLocalGraphicScenes({ sceneSpecs: specs, policy, outputDirectory: path.join(temp, "frames"), familyIdentity: acquisition.id });
      const familyContext = rendered.context;
      const frameDiagnostics = rendered.diagnostics;
      const srt = captionsSrt(specs);
      await fsp.writeFile(path.join(temp, "captions.srt"), srt);
      const motionGraph = buildSceneMotionFilterGraph(specs.map((scene) => ({ sceneId: scene.sceneId, durationSeconds: scene.timing.durationSeconds, startSeconds: scene.timing.startSeconds, motion: scene.visual.motion })));
      const preferred = policy.preferredEncoder as "h264_qsv";
      const loudnessBefore = measureIntegratedLoudness(audio);
      let used: "h264_qsv" | "libx264" = preferred,
        fallback = false;
      const outMp4 = path.join(temp, "final.mp4");
      const sceneInputs = specs.flatMap((scene, index) => ["-loop", "1", "-framerate", "30", "-t", motionGraph.inputDurations[index]!.toFixed(6), "-i", path.join(temp, "frames", scene.sceneId + ".png")]);
      const audioInputIndex = specs.length;
      const base = [
        "-y",
        ...sceneInputs,
        "-i",
        audio,
        "-filter_complex",
        motionGraph.filterComplex,
        "-map",
        "[videoout]",
        "-map",
        `${audioInputIndex}:a:0`,
        "-r",
        "30",
        "-c:v",
        preferred,
        "-pix_fmt",
        policy.pixelFormat,
        "-c:a",
        "aac",
        "-b:a",
        policy.audioBitrate,
        "-ar",
        String(policy.audioSampleRateHz),
        "-ac",
        String(policy.audioChannels),
        "-af",
        "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=summary",
        "-shortest",
        ...(policy.faststart ? ["-movflags", "+faststart"] : []),
        outMp4,
      ];
      try {
        await runFfmpeg(base, policy.ffmpegTimeoutMs);
      } catch {
        used = policy.fallbackEncoder as "libx264";
        fallback = true;
        await fsp.rm(outMp4, { force: true });
        await runFfmpeg(
          [
            ...base.slice(0, base.indexOf(preferred)),
            used,
            ...base.slice(base.indexOf(preferred) + 1),
          ],
          policy.ffmpegTimeoutMs,
        );
      }
      const probe = probeRenderedVideo(outMp4);
      const loudnessAfter = measureIntegratedLoudness(outMp4);
      if (loudnessAfter.integratedLufs < -18 || loudnessAfter.integratedLufs > -14 || loudnessAfter.truePeakDbfs > -0.8)
        throw new Error(`Rendered narration loudness is outside the safe target: ${JSON.stringify(loudnessAfter)}`);
      if (
        probe.width !== 1080 ||
        probe.height !== 1920 ||
        probe.videoCodec !== "h264" ||
        probe.audioCodec !== "aac"
      )
        throw new Error("Rendered video media contract is invalid");
      const frameRefs = await Promise.all(
        specs.map(async (s) => {
          const b = await fsp.readFile(
            path.join(temp, "frames", `${s.sceneId}.png`),
          );
          return {
            sceneId: s.sceneId,
            artifactId: crypto.randomUUID(),
            path: rel(jobId, stage.id, `frames/${s.sceneId}.png`),
            sha256: sha256(b),
            sizeBytes: b.length,
            width: 1080 as const,
            height: 1920 as const,
          };
        }),
      );
      const cb = Buffer.from(srt);
      const captionsRef = {
        artifactId: crypto.randomUUID(),
        path: rel(jobId, stage.id, "captions.srt"),
        sha256: sha256(cb),
        sizeBytes: cb.length,
        cueCount: specs.length,
      };
      const videoBytes = await fsp.readFile(outMp4);
      const videoRef = {
        artifactId: crypto.randomUUID(),
        path: rel(jobId, stage.id, "final.mp4"),
        sha256: sha256(videoBytes),
        sizeBytes: videoBytes.length,
        width: 1080 as const,
        height: 1920 as const,
        fps: 30 as const,
        durationSeconds: probe.durationSeconds,
        videoCodec: probe.videoCodec,
        audioCodec: probe.audioCodec,
        pixelFormat: probe.pixelFormat,
      };
      const manifest = {
        version: 2,
        jobId,
        renderStageRunId: stage.id,
        assetAcquisitionStageRunId: acquisition.id,
        assetPlanningStageRunId: planRow.id,
        voiceGenerationStageRunId: voice.id,
        narrationAudioArtifactId: voiceOut.audio.artifactId,
        narrationAudioSha256: voiceOut.audio.sha256,
        assetAcquisitionManifestArtifactId: acq.manifest.artifactId,
        video: plan.video,
        scenes: frameRefs.map((f) => ({
          sceneId: f.sceneId,
          framePath: f.path,
          frameSha256: f.sha256,
        })),
        frameDiagnostics,
        cameraMotion: CAMERA_MOTION_PROFILE,
        audioNormalization: { targetIntegratedLufs: -16 as const, targetTruePeakDbfs: -1.5 as const, before: loudnessBefore, after: loudnessAfter },
        captionsPath: captionsRef.path,
        captionsSha256: captionsRef.sha256,
        encoderPreferred: policy.preferredEncoder,
        encoderUsed: used,
        fallbackUsed: fallback,
        finalVideoPath: videoRef.path,
        finalVideoSha256: videoRef.sha256,
      };
      const mb = canonicalJsonBytes(manifest);
      await fsp.writeFile(path.join(temp, "render-manifest.json"), mb);
      const manifestRef = {
        artifactId: crypto.randomUUID(),
        path: rel(jobId, stage.id, "render-manifest.json"),
        sha256: sha256(mb),
        sizeBytes: mb.length,
      };
      const output = RenderOutputV2Schema.parse({
        version: 2,
        bindings: {
          assetAcquisitionStageRunId: acquisition.id,
          assetPlanningStageRunId: planRow.id,
          voiceQaStageRunId: plan.bindings.voiceQaStageRunId,
          voiceGenerationStageRunId: plan.bindings.voiceGenerationStageRunId,
          scriptGenerationStageRunId: plan.bindings.scriptGenerationStageRunId,
        },
        video: videoRef,
        captions: captionsRef,
        manifest: manifestRef,
        frames: frameRefs,
        frameDiagnostics,
        encoder: {
          preferred: policy.preferredEncoder,
          used,
          fallbackUsed: fallback,
        },
      });
      if (fsSync.existsSync(finalRoot))
        throw new Error("Render artifact directory already exists");
      await fsp.mkdir(path.dirname(finalRoot), { recursive: true });
      await publishStageDirectory(temp, finalRoot);
      try {
        const tx = db.transaction(() => {
          const insert = db.prepare(
            "INSERT INTO artifacts (id,job_id,stage,kind,path,sha256,metadata_json) VALUES (?,?,?,?,?,?,?)",
          );
          insert.run(
            manifestRef.artifactId,
            jobId,
            "render",
            MANIFEST_KIND,
            manifestRef.path,
            manifestRef.sha256,
            JSON.stringify({
              version: 1,
              renderStageRunId: stage.id,
              assetAcquisitionStageRunId: acquisition.id,
              sceneCount: specs.length,
            }),
          );
          insert.run(
            captionsRef.artifactId,
            jobId,
            "render",
            CAPTIONS_KIND,
            captionsRef.path,
            captionsRef.sha256,
            JSON.stringify({
              version: 1,
              renderStageRunId: stage.id,
              cueCount: specs.length,
            }),
          );
          insert.run(
            videoRef.artifactId,
            jobId,
            "render",
            VIDEO_KIND,
            videoRef.path,
            videoRef.sha256,
            JSON.stringify({
              version: 1,
              renderStageRunId: stage.id,
              encoderUsed: used,
              durationSeconds: probe.durationSeconds,
            }),
          );
          for (const f of frameRefs)
            insert.run(
              f.artifactId,
              jobId,
              "render",
              FRAME_KIND,
              f.path,
              f.sha256,
              JSON.stringify({
                version: 1,
                renderStageRunId: stage.id,
                sceneId: f.sceneId,
                width: 1080,
                height: 1920,
              }),
            );
          const changed = db
            .prepare(
              "UPDATE stage_runs SET output_json=? WHERE id=? AND status='running' AND output_json IS NULL",
            )
            .run(JSON.stringify(output), stage.id);
          if (changed.changes !== 1)
            throw new Error("Render stage state changed while saving output");
          appendResearchEvent(db, jobId, "render_completed", {
            renderStageRunId: stage.id,
            assetAcquisitionStageRunId: acquisition.id,
            assetPlanningStageRunId: planRow.id,
            voiceGenerationStageRunId: voice.id,
            sceneCount: specs.length,
            videoArtifactId: videoRef.artifactId,
            captionsArtifactId: captionsRef.artifactId,
            manifestArtifactId: manifestRef.artifactId,
            encoderPreferred: policy.preferredEncoder,
            encoderUsed: used,
            fallbackUsed: fallback,
            durationSeconds: probe.durationSeconds,
          });
        });
        tx();
      } catch (e) {
        await fsp.rm(finalRoot, { recursive: true, force: true });
        throw e;
      }
      return {
        status: "completed",
        output,
        job: advancePipelineStage(db, jobId),
      };
    } finally {
      if (fsSync.existsSync(temp))
        await fsp.rm(temp, { recursive: true, force: true }).catch((error) => {
          console.warn(`Render staging cleanup deferred for ${temp}: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      job: getJobById(db, jobId),
    };
  }
}
