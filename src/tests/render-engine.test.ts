import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { loadRenderPolicy } from "../core/render-policy.js";
import { LocalGraphicSceneSpecSchema, type LocalGraphicSceneSpec } from "../core/asset-acquisition-output.js";
import { AnyRenderOutputSchema, RenderOutputV2Schema } from "../core/render-output.js";
import { buildSceneFamilyContext, buildSceneMotionFilterGraph, captionsSrt, classifyVisualIntent, extractVideoFrame, measureImageSsim, PRODUCTION_CAMERA_MOTION_FILTER, renderDiagnostics, renderLocalGraphicScenes, renderMotionAwareReferenceFrames, renderScenePng, runFfmpeg, sceneSvg, srtTimestamp } from "../core/render-engine.js";
import { publishStageDirectory } from "../core/publish-stage-directory.js";

const scene = (overrides: Partial<LocalGraphicSceneSpec> = {}): LocalGraphicSceneSpec => LocalGraphicSceneSpecSchema.parse({
  version: 1, sceneId: "scene-1", canvas: { width: 1080, height: 1920, aspectRatio: "9:16" },
  timing: { startSeconds: 0, endSeconds: 5.932, durationSeconds: 5.932 },
  narration: { sectionIds: ["section-1"], text: "A <QR> code & its damage." },
  visual: { type: "motion_graphic", description: "QR code with damaged section", composition: "centered", motion: "none" },
  onScreenText: [{ text: "7% recovery", role: "number", emphasis: "strong" }],
  renderIntent: { resourceType: "local_graphic", templateFamily: "explainer_motion_v1", animationPolicy: "plan_defined", safeAreaPx: 72 },
  ...overrides,
});

test("render policy reuses the configured short-form contract", () => {
  const policy = loadRenderPolicy();
  assert.deepEqual({ width: policy.width, height: policy.height, fps: policy.fps, safeAreaPx: policy.safeAreaPx }, { width: 1080, height: 1920, fps: 30, safeAreaPx: 72 });
});

test("scene SVG is deterministic and escapes XML text", () => {
  const policy = loadRenderPolicy();
  const first = sceneSvg(scene(), policy);
  assert.equal(first, sceneSvg(scene(), policy));
  assert.match(first, /A &lt;QR&gt; code &amp; its damage\./);
  assert.doesNotMatch(first, /<script|foreignObject|file:|<image[^>]+(?:https?:|file:)/iu);
});

test("matrix primitive is deterministic and selected from approved description", () => {
  const policy = loadRenderPolicy();
  const matrix = sceneSvg(scene(), policy);
  const generic = sceneSvg(scene({ visual: { ...scene().visual, description: "Abstract geometric explainer" } }), policy);
  assert.equal(matrix, sceneSvg(scene(), policy));
  assert.notEqual(matrix, generic);
});

test("related scenes share a stable matrix family and diagnostics match applied primitives", () => {
  const policy = loadRenderPolicy();
  const related = [scene(), scene({ sceneId: "scene-2", visual: { ...scene().visual, description: "QR code showing error correction in action" } })];
  const context = buildSceneFamilyContext(related, "lineage");
  assert.equal(sceneSvg(related[0]!, policy, context).match(/<rect x="279" y="299"/gu)?.length, sceneSvg(related[1]!, policy, context).match(/<rect x="279" y="299"/gu)?.length);
  assert.equal(renderDiagnostics(related[0]!, context).baseVisualSeedSha256, renderDiagnostics(related[1]!, context).baseVisualSeedSha256);
  assert.ok(renderDiagnostics(related[1]!, context).appliedPrimitives.includes("recovery_highlight"));
});

test("intent classifier recognizes damage, recovery, percentage, and comparison conservatively", () => {
  const intent = classifyVisualIntent(scene({ visual: { ...scene().visual, description: "QR code showing increased size for error correction" }, onScreenText: [{ text: "7%", role: "number", emphasis: "strong" }] }));
  assert.equal(intent.matrixCode, true); assert.equal(intent.sizeComparison, true); assert.equal(intent.recovery, false); assert.equal(intent.percentageEmphasis, true);
  assert.equal(classifyVisualIntent(scene({ visual: { ...scene().visual, description: "Abstract geometric explainer" } })).matrixCode, false);
});

test("renderer preserves approved overlay and narration text without adding labels", () => {
  const svg = sceneSvg(scene(), loadRenderPolicy());
  assert.match(svg, /7% recovery/); assert.match(svg, /A &lt;QR&gt; code &amp; its damage\./);
  assert.doesNotMatch(svg, />(?:BEFORE|AFTER|LOW|HIGH)</);
  assert.match(svg, /font-size="50" font-weight="700"/);
  assert.match(svg, /fill-opacity="\.86" stroke="#ffffff"/);
  assert.doesNotMatch(svg, /font-size="36"/);
});

test("generic production scenes receive distinct topic-neutral compositions", () => {
  const scenes = Array.from({ length: 6 }, (_, i) => scene({ sceneId: `generic-${i + 1}`, visual: { ...scene().visual, type: "diagram", description: "Abstract geometric technical diagram with a central square grid and connected nodes" }, narration: { sectionIds: [`section-${i + 1}`], text: `A distinct narration beat number ${i + 1}.` } }));
  const context = buildSceneFamilyContext(scenes, "generic-render-regression");
  const families = scenes.map(item => renderDiagnostics(item, context).primitiveFamily);
  assert.equal(new Set(families).size, 6);
  const svgs = scenes.map(item => sceneSvg(item, loadRenderPolicy(), context));
  assert.equal(new Set(svgs).size, 6);
  assert.ok(families.every(family => family.startsWith("generic_")));
});

test("production camera motion preserves timed still duration by normalizing frame rate first", () => {
  assert.match(PRODUCTION_CAMERA_MOTION_FILTER, /^fps=30,zoompan=/u);
  assert.match(PRODUCTION_CAMERA_MOTION_FILTER, /d=1:s=1080x1920:fps=30$/u);
});

test("captions preserve exact scene narration and timing", () => {
  const value = captionsSrt([scene(), scene({ sceneId: "scene-2", timing: { startSeconds: 5.932, endSeconds: 9.77, durationSeconds: 3.838 } })]);
  assert.match(value, new RegExp(`00:00:00,000 --> ${srtTimestamp(5.932)}`));
  assert.match(value, /A <QR> code & its damage\./);
  assert.equal(value.split("\n\n").length, 2);
});

test("none motion renders a valid 1080x1920 PNG", async () => {
  const dir = await fs.mkdtemp(path.join(process.cwd(), "data", "render-test-"));
  try {
    const file = path.join(dir, "scene.png");
    await renderScenePng(scene(), loadRenderPolicy(), file);
    const bytes = await fs.readFile(file);
    assert.equal(bytes.readUInt32BE(0), 0x89504e47);
    assert.equal(bytes.readUInt32BE(16), 1080);
    assert.equal(bytes.readUInt32BE(20), 1920);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("unknown motion policy fails closed", async () => {
  const invalid = { ...scene(), visual: { ...scene().visual, motion: "zoom" } };
  assert.equal(LocalGraphicSceneSpecSchema.safeParse(invalid).success, false);
  assert.throws(() => buildSceneMotionFilterGraph([{ sceneId: "scene-1", durationSeconds: 2, startSeconds: 0, motion: "zoom" }]), /Unsupported render motion policy/);
});

test("QR plan motion aliases normalize to supported fade and slide transitions", () => {
  const scenes = [
    { sceneId: "scene-1", durationSeconds: 3.976, startSeconds: 0, motion: "fade in" },
    { sceneId: "scene-2", durationSeconds: 4.374, startSeconds: 3.976, motion: "slide in" },
    { sceneId: "scene-3", durationSeconds: 4.772, startSeconds: 8.35, motion: "fade in" },
    { sceneId: "scene-4", durationSeconds: 7.953, startSeconds: 13.122, motion: "fade in" },
  ];
  const graph = buildSceneMotionFilterGraph(scenes);
  assert.deepEqual(graph.inputDurations.map((value) => Number(value.toFixed(3))), [3.976, 4.774, 5.172, 8.353]);
  assert.match(graph.filterComplex, /xfade=transition=fade/u);
  assert.match(graph.filterComplex, /xfade=transition=slideleft/u);
  assert.throws(() => buildSceneMotionFilterGraph([{ ...scenes[0]!, motion: "teleport" }]), /Unsupported render motion policy: teleport/);
});

test("motion-aware QA references match fade and slide transition frames at the unchanged SSIM threshold", async () => {
  const dir = await fs.mkdtemp(path.join(process.cwd(), "data", "motion-qa-reference-test-"));
  try {
    const policy = loadRenderPolicy();
    const scenes = [
      scene({ timing: { startSeconds: 0, endSeconds: 3, durationSeconds: 3 }, visual: { ...scene().visual, description: "QR Code with damaged area", motion: "fade_in" } }),
      scene({ sceneId: "scene-2", timing: { startSeconds: 3, endSeconds: 6, durationSeconds: 3 }, narration: { sectionIds: ["section-2"], text: "Error correction adds Reed-Solomon code." }, visual: { ...scene().visual, description: "QR Code recovery highlight", motion: "slide_in" } }),
    ];
    const rendered = await renderLocalGraphicScenes({ sceneSpecs: scenes, policy, outputDirectory: path.join(dir, "frames"), familyIdentity: "motion-qa-reference-test" });
    const sampleTimes = [0.12, 2.88, 3.12, 5.88];
    const expected = await renderMotionAwareReferenceFrames({ sceneSpecs: scenes, framePaths: rendered.framePaths, sampleSeconds: sampleTimes, outputDirectory: path.join(dir, "expected"), policy });
    const graph = buildSceneMotionFilterGraph(scenes.map(s => ({ sceneId: s.sceneId, durationSeconds: s.timing.durationSeconds, startSeconds: s.timing.startSeconds, motion: s.visual.motion })));
    const inputs = rendered.framePaths.flatMap((file, i) => ["-loop", "1", "-framerate", "30", "-t", graph.inputDurations[i]!.toFixed(6), "-i", file]);
    const video = path.join(dir, "motion.mp4");
    await runFfmpeg(["-y", ...inputs, "-filter_complex", graph.filterComplex, "-map", "[videoout]", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p", video], 60_000);
    const actual: string[] = [];
    for (const [i, time] of sampleTimes.entries()) {
      const file = path.join(dir, `actual-${i}.png`);
      await extractVideoFrame(video, time, file);
      actual.push(file);
      const score=measureImageSsim(expected[i]!, file); assert.ok(score >= 0.97, `motion-aware sample ${time}s scored ${score} against the existing 0.97 SSIM threshold`);
    }
    assert.equal(new Set(expected).size, sampleTimes.length);
    assert.equal(actual.length, sampleTimes.length);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("four QR error-correction levels render as four options without a false recovery intent", () => {
  const fourLevels = scene({
    visual: { ...scene().visual, type: "icon_animation", description: "Four error correction levels icon with labels" },
    onScreenText: [],
  });
  const context = buildSceneFamilyContext([fourLevels]);
  const diagnostics = renderDiagnostics(fourLevels, context);
  const svg = sceneSvg(fourLevels, loadRenderPolicy(), context);
  assert.equal(classifyVisualIntent(fourLevels).recovery, false);
  assert.equal(context.compositionBySceneId[fourLevels.sceneId], "four_levels");
  assert.equal((svg.match(/data-level-option="true"/gu) ?? []).length, 4);
  assert.ok(!diagnostics.semanticIntents.includes("recovery"));
  assert.ok(!diagnostics.appliedPrimitives.includes("recovery_highlight"));
});

test("render accepts the persisted fade-in alias and rejects unknown motion", async () => {
  const dir = await fs.mkdtemp(path.join(process.cwd(), "data", "render-test-"));
  try {
    await renderScenePng(scene({ visual: { ...scene().visual, motion: "fade in" } }), loadRenderPolicy(), path.join(dir, "fade.png"));
    const invalid = { ...scene(), visual: { ...scene().visual, motion: "swing" } };
    assert.equal(LocalGraphicSceneSpecSchema.safeParse(invalid).success, false);
    assert.throws(() => buildSceneMotionFilterGraph([{ sceneId: "scene-1", durationSeconds: 3, startSeconds: 0, motion: "swing" }]), /Unsupported render motion policy/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("stage directory publication retries only transient Windows rename errors", async () => {
  let calls = 0;
  const waits: number[] = [];
  await publishStageDirectory("temp", "final", async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
  }, async (ms) => { waits.push(ms); });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [100, 250]);
  let permanentCalls = 0;
  await assert.rejects(publishStageDirectory("temp", "final", async () => {
    permanentCalls++;
    throw Object.assign(new Error("invalid path"), { code: "EINVAL" });
  }, async () => { assert.fail("permanent errors must not be retried"); }), /invalid path/);
  assert.equal(permanentCalls, 1);
});

test("stage directory publication copies and verifies after persistent Windows rename denial", async () => {
  const parent = await fs.mkdtemp(path.join(process.cwd(), "data", "publish-test-"));
  const source = path.join(parent, "stage.tmp");
  const destination = path.join(parent, "stage");
  await fs.mkdir(path.join(source, "frames"), { recursive: true });
  await fs.writeFile(path.join(source, "final.mp4"), Buffer.from("verified video bytes"));
  await fs.writeFile(path.join(source, "frames", "scene-1.png"), Buffer.from("verified frame bytes"));
  try {
    let renameCalls = 0;
    await publishStageDirectory(source, destination, async () => {
      renameCalls++;
      throw Object.assign(new Error("simulated Windows sharing denial"), { code: "EPERM" });
    }, async () => {});
    assert.equal(renameCalls, 4);
    assert.equal(await fs.readFile(path.join(destination, "final.mp4"), "utf8"), "verified video bytes");
    assert.equal(await fs.readFile(path.join(destination, "frames", "scene-1.png"), "utf8"), "verified frame bytes");
    await assert.rejects(fs.stat(source), { code: "ENOENT" });
  } finally { await fs.rm(parent, { recursive: true, force: true }); }
});

test("stage publication fallback preserves collisions and cleans partial copies", async () => {
  const parent = await fs.mkdtemp(path.join(process.cwd(), "data", "publish-test-"));
  const source = path.join(parent, "stage.tmp");
  const destination = path.join(parent, "stage");
  try {
    await fs.mkdir(source);
    await fs.mkdir(destination);
    await fs.writeFile(path.join(source, "payload.txt"), "source");
    await fs.writeFile(path.join(destination, "payload.txt"), "existing");
    await assert.rejects(publishStageDirectory(source, destination, async () => {
      throw Object.assign(new Error("sharing denial"), { code: "EPERM" });
    }, async () => {}), /destination already exists/);
    assert.equal(await fs.readFile(path.join(destination, "payload.txt"), "utf8"), "existing");

    await fs.rm(destination, { recursive: true });
    await assert.rejects(publishStageDirectory(source, destination, async () => {
      throw Object.assign(new Error("sharing denial"), { code: "EPERM" });
    }, async () => {}, async (_from, to) => {
      await fs.writeFile(to, "partial");
      throw new Error("simulated locked copy source");
    }), /simulated locked copy source/);
    await assert.rejects(fs.stat(destination), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(source, "payload.txt"), "utf8"), "source");
  } finally { await fs.rm(parent, { recursive: true, force: true }); }
});

test("FFmpeg completion waits for process close after exit", async () => {
  const child = new EventEmitter() as ChildProcess;
  child.kill = (() => true) as ChildProcess["kill"];
  let settled = false;
  const completion = runFfmpeg([], 1000, (() => child) as typeof import("node:child_process").spawn).then(() => { settled = true; });
  child.emit("exit", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  child.emit("close", 0, null);
  await completion;
  assert.equal(settled, true);
});

test("RenderOutput V2 requires version 2 when diagnostics are present", () => {
  const ref = { artifactId: "a", path: "x", sha256: "a".repeat(64), sizeBytes: 1 };
  const payload = { version: 2, bindings: { assetAcquisitionStageRunId: "a", assetPlanningStageRunId: "p", voiceQaStageRunId: "q", voiceGenerationStageRunId: "v", scriptGenerationStageRunId: "s" }, video: { ...ref, width: 1080, height: 1920, fps: 30, durationSeconds: 1, videoCodec: "h264", audioCodec: "aac", pixelFormat: "yuv420p" }, captions: { ...ref, cueCount: 1 }, manifest: ref, frames: [{ ...ref, sceneId: "scene-1", width: 1080, height: 1920 }], encoder: { preferred: "h264_qsv", used: "libx264", fallbackUsed: true }, frameDiagnostics: [{ sceneId: "scene-1", primitiveFamily: "matrix_code", semanticIntents: ["matrixCode"], baseVisualSeedSha256: "b".repeat(64), appliedPrimitives: ["matrix_code"] }] };
  assert.doesNotThrow(() => RenderOutputV2Schema.parse(payload));
  assert.doesNotThrow(() => AnyRenderOutputSchema.parse(payload));
  assert.throws(() => AnyRenderOutputSchema.parse({ ...payload, version: 1 }), /frameDiagnostics|unrecognized/i);
});

test("historical RenderOutput V1 remains strict and parseable", () => {
  const ref = { artifactId: "a", path: "x", sha256: "a".repeat(64), sizeBytes: 1 };
  const v1 = { version: 1, bindings: { assetAcquisitionStageRunId: "a", assetPlanningStageRunId: "p", voiceQaStageRunId: "q", voiceGenerationStageRunId: "v", scriptGenerationStageRunId: "s" }, video: { ...ref, width: 1080, height: 1920, fps: 30, durationSeconds: 1, videoCodec: "h264", audioCodec: "aac", pixelFormat: "yuv420p" }, captions: { ...ref, cueCount: 1 }, manifest: ref, frames: [{ ...ref, sceneId: "scene-1", width: 1080, height: 1920 }], encoder: { preferred: "h264_qsv", used: "h264_qsv", fallbackUsed: false } };
  assert.doesNotThrow(() => AnyRenderOutputSchema.parse(v1));
  assert.throws(() => AnyRenderOutputSchema.parse({ ...v1, frameDiagnostics: [] }), /unrecognized|version/i);
});

test("semantic primitives are visible in raster pixels, not diagnostics only", async () => {
  const policy = loadRenderPolicy();
  const clean = scene({ visual: { ...scene().visual, description: "QR code" } });
  const damaged = scene();
  const recovery = scene({ visual: { ...scene().visual, description: "QR code with damaged section showing error correction" } });
  const comparison = scene({ visual: { ...scene().visual, description: "QR code showing increased size" } });
  const context = buildSceneFamilyContext([clean, damaged, recovery, comparison], "pixel-test");
  const dir = await fs.mkdtemp(path.join(process.cwd(), "data", "render-pixel-test-"));
  try {
    const files = { clean: path.join(dir, "clean.png"), damaged: path.join(dir, "damaged.png"), recovery: path.join(dir, "recovery.png"), comparison: path.join(dir, "comparison.png") };
    await renderScenePng(clean, policy, files.clean, context); await renderScenePng(damaged, policy, files.damaged, context); await renderScenePng(recovery, policy, files.recovery, context); await renderScenePng(comparison, policy, files.comparison, context);
    const buffers = await Promise.all(Object.values(files).map((file) => sharp(file).raw().toBuffer({ resolveWithObject: true })));
    const a = buffers[0]!, b = buffers[1]!, c = buffers[2]!, d = buffers[3]!;
    let damagePixels = 0, recoveryPixels = 0;
    for (let y = 0; y < b.info.height; y += 2) for (let x = 0; x < b.info.width; x += 2) { const i = (y * b.info.width + x) * b.info.channels; if (b.data[i]! > 180 && b.data[i + 1]! < 150 && b.data[i + 2]! < 180) damagePixels++; if (c.data[i]! > 20 && c.data[i + 1]! > 100 && c.data[i + 2]! > 150) recoveryPixels++; }
    assert.ok(damagePixels > 20); assert.ok(recoveryPixels > 0); assert.equal(renderDiagnostics(comparison, context).primitiveMetrics?.matrixInstanceCount, 2); assert.ok(d.info.width === 1080 && d.info.height === 1920);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
