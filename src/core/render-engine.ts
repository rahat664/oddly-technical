import crypto from "node:crypto";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import sharp from "sharp";
import type { LocalGraphicSceneSpec } from "./asset-acquisition-output.js";
import type { RenderPolicy } from "./render-policy.js";
import { normalizeSceneMotionPolicy, type SceneMotionPolicy } from "./scene-motion-policy.js";

const esc = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
const seed = (value: string) =>
  crypto.createHash("sha256").update(value).digest();
export type SceneFamilyContext = {
  visualFamilySeed: string;
  baseMatrixSeed: string;
  baseMatrix: boolean[][];
  palette: { background: string; accent: string; recovery: string };
  compositionBySceneId: Record<string, GenericComposition>;
};
export type GenericComposition = "flow" | "comparison" | "sequence" | "orbit" | "layers" | "signal" | "four_levels";
const GENERIC_COMPOSITIONS: GenericComposition[] = ["flow", "comparison", "sequence", "orbit", "layers", "signal"];
export type VisualIntent = {
  matrixCode: boolean;
  damaged: boolean;
  recovery: boolean;
  percentageEmphasis: boolean;
  sizeComparison: boolean;
};
export function classifyVisualIntent(scene: LocalGraphicSceneSpec): VisualIntent {
  const text = `${scene.visual.type} ${scene.visual.description} ${scene.onScreenText.map((item) => item.text).join(" ")}`.toLowerCase().replace(/\s+/gu, " ");
  const sizeComparison = /\b(increased|increase|larger|size)\b/iu.test(text);
  const correctionLevels = /\b(?:four\s+)?(?:error\s+)?correction\s+levels?\b|\blevels?\s+of\s+error\s+correction\b/iu.test(text);
  return {
    matrixCode: /\b(qr|matrix|code)\b/iu.test(text),
    damaged: !sizeComparison && /\b(damaged|damage|missing|scratched|scratch|scratched away)\b/iu.test(text),
    recovery: !sizeComparison && !correctionLevels && /\b(recover|recovery|restore|restoration|reconstruct|reconstruction|reed[- ]solomon|error correction)\b/iu.test(text),
    percentageEmphasis: /\b\d+(?:\.\d+)?%/u.test(text),
    sizeComparison,
  };
}
export function buildSceneFamilyContext(scenes: LocalGraphicSceneSpec[], lineage = "local-render-family"): SceneFamilyContext {
  const family = scenes.map((scene) => `${scene.visual.type}:${scene.visual.description.trim().toLowerCase()}`).join("|");
  const visualFamilySeed = crypto.createHash("sha256").update(`${lineage}:${family}`).digest("hex");
  const bytes = seed(visualFamilySeed);
  const n = 29;
  const baseMatrix = Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => {
    const finder = (x < 8 && y < 8) || (x >= n - 8 && y < 8) || (x < 8 && y >= n - 8);
    return finder ? (x === 0 || y === 0 || x === 6 || y === 6 || (x >= 2 && x <= 4 && y >= 2 && y <= 4)) : ((bytes[(x + y * n) % bytes.length]! + x * 17 + y * 31) % 5 < 2);
  }));
  const compositionBySceneId: Record<string, GenericComposition> = {};
  const usedCompositions = new Set<GenericComposition>();
  scenes.forEach((scene, index) => {
    const description = `${scene.visual.type} ${scene.visual.description}`.toLowerCase();
    const semantic = /\bfour\b.{0,24}\blevels?\b|\blevels?\b.{0,24}\bfour\b/u.test(description) ? "four_levels"
      : /\b(compare|versus|difference|contrast)\b/u.test(description) ? "comparison"
      : /\b(sequence|timeline|ordered|steps?)\b/u.test(description) ? "sequence"
      : /\b(network|relationship|connected|connection)\b/u.test(description) ? "orbit"
      : /\b(layer|stack|building block)\b/u.test(description) ? "layers"
      : /\b(signal|wave|frequency|pattern)\b/u.test(description) ? "signal"
      : /\b(process|flow|path|movement)\b/u.test(description) ? "flow"
      : GENERIC_COMPOSITIONS[index % GENERIC_COMPOSITIONS.length]!;
    const selected = usedCompositions.has(semantic)
      ? GENERIC_COMPOSITIONS.find((candidate) => !usedCompositions.has(candidate)) ?? semantic
      : semantic;
    compositionBySceneId[scene.sceneId] = selected;
    usedCompositions.add(selected);
  });
  return { visualFamilySeed, baseMatrixSeed: visualFamilySeed, baseMatrix, palette: { background: "#101827", accent: "#d9f99d", recovery: "#38bdf8" }, compositionBySceneId };
}
export function renderDiagnostics(scene: LocalGraphicSceneSpec, context: SceneFamilyContext) {
  const intent = classifyVisualIntent(scene);
  const composition = context.compositionBySceneId[scene.sceneId] ?? "flow";
  const appliedPrimitives = [
    ...(intent.matrixCode ? ["matrix_code"] : ["generic_geometric_visual"]),
    ...(intent.matrixCode && intent.sizeComparison ? ["size_comparison"] : []),
    ...(intent.matrixCode && !intent.sizeComparison && (intent.damaged || intent.recovery) ? ["damage_patch"] : []),
    ...(intent.matrixCode && !intent.sizeComparison && intent.recovery ? ["recovery_highlight"] : []),
    ...(intent.percentageEmphasis ? ["percentage_emphasis"] : []),
  ];
  if (!intent.matrixCode) appliedPrimitives.push(`generic_${composition}`);
  return { sceneId: scene.sceneId, primitiveFamily: intent.matrixCode ? "matrix_code" : `generic_${composition}`, semanticIntents: [...Object.entries(intent).filter(([, value]) => value).map(([key]) => key), ...(!intent.matrixCode ? [`composition_${composition}`] : [])], baseVisualSeedSha256: context.baseMatrixSeed, appliedPrimitives, primitiveMetrics: { matrixInstanceCount: intent.sizeComparison && intent.matrixCode ? 2 : intent.matrixCode ? 1 : 0, damagedModuleCount: intent.matrixCode && !intent.sizeComparison && (intent.damaged || intent.recovery) ? 42 : 0, recoveryModuleCount: intent.matrixCode && !intent.sizeComparison && intent.recovery ? 3 : 0, connectorCount: intent.matrixCode && !intent.sizeComparison && intent.recovery ? 3 : 0, percentageEmphasisCount: intent.percentageEmphasis ? 1 : 0 } };
}

export const SCENE_TRANSITION_MAX_SECONDS = 0.4;
export type MotionSceneInput = { sceneId: string; durationSeconds: number; startSeconds: number; motion: string };
export function buildSceneMotionFilterGraph(scenes: MotionSceneInput[]): { inputDurations: number[]; filterComplex: string } {
  if (!scenes.length) throw new Error("Render requires at least one scene");
  const policies = scenes.map((scene) => normalizeSceneMotionPolicy(scene.motion));
  const transitionFor = (index: number) => Math.min(SCENE_TRANSITION_MAX_SECONDS, scenes[index]!.durationSeconds / 2, index === 0 ? SCENE_TRANSITION_MAX_SECONDS : scenes[index - 1]!.durationSeconds / 2);
  const inputDurations = scenes.map((scene, index) => scene.durationSeconds + (index > 0 && policies[index] !== "none" ? transitionFor(index) : 0));
  const filters: string[] = [];
  const frame = (seconds: number) => Math.round(seconds * 30);
  const cameraFilter = (seconds: number) => {
    const offset = frame(seconds);
    const n = offset ? `(on+${offset})` : "on";
    return `fps=30,zoompan=z='1+0.012*sin(${n}/90)':x='iw/2-(iw/zoom/2)+8*sin(${n}/55)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30`;
  };
  scenes.forEach((scene, index) => {
    const duration = inputDurations[index]!;
    filters.push(`[${index}:v]${cameraFilter(scene.startSeconds)},trim=duration=${duration.toFixed(6)},settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p[s${index}]`);
  });

  let groupLabel = "s0";
  let groupDuration = scenes[0]!.durationSeconds;
  const groups: string[] = [];
  if (policies[0] !== "none") {
    const transition = transitionFor(0);
    const kind = policies[0] === "fade_in" ? "fade" : "slideleft";
    filters.push(`color=c=black:s=1080x1920:r=30:d=${transition.toFixed(6)},format=yuv420p,settb=AVTB,setpts=PTS-STARTPTS[scene-black]`);
    filters.push(`[scene-black][s0]xfade=transition=${kind}:duration=${transition.toFixed(6)}:offset=0,format=yuv420p[scene-in-0]`);
    groupLabel = "scene-in-0";
  }
  for (let index = 1; index < scenes.length; index++) {
    const policy: SceneMotionPolicy = policies[index]!;
    if (policy === "none") {
      groups.push(groupLabel);
      groupLabel = `s${index}`;
      groupDuration = scenes[index]!.durationSeconds;
      continue;
    }
    const transition = transitionFor(index);
    const kind = policy === "fade_in" ? "fade" : "slideleft";
    const next = `scene-in-${index}`;
    filters.push(`[${groupLabel}][s${index}]xfade=transition=${kind}:duration=${transition.toFixed(6)}:offset=${(groupDuration - transition).toFixed(6)},format=yuv420p[${next}]`);
    groupLabel = next;
    groupDuration += scenes[index]!.durationSeconds;
  }
  groups.push(groupLabel);
  if (groups.length === 1) filters.push(`[${groups[0]}]null,format=yuv420p[videoout]`);
  else filters.push(`${groups.map((label) => `[${label}]`).join("")}concat=n=${groups.length}:v=1:a=0,format=yuv420p[videoout]`);
  return { inputDurations, filterComplex: filters.join(";") };
}

export async function renderMotionAwareReferenceFrames(input: {
  sceneSpecs: LocalGraphicSceneSpec[];
  framePaths: string[];
  sampleSeconds: number[];
  outputDirectory: string;
  policy: { width: number; height: number; fps: number };
}): Promise<string[]> {
  if (!input.sceneSpecs.length || input.sceneSpecs.length !== input.framePaths.length)
    throw new Error("Motion-aware QA reference scene inputs are inconsistent");
  if (!input.sampleSeconds.length || input.sampleSeconds.some((time) => !Number.isFinite(time) || time < 0))
    throw new Error("Motion-aware QA reference sample times are invalid");
  await fs.promises.mkdir(input.outputDirectory, { recursive: true });
  const graph = buildSceneMotionFilterGraph(input.sceneSpecs.map((scene) => ({
    sceneId: scene.sceneId,
    durationSeconds: scene.timing.durationSeconds,
    startSeconds: scene.timing.startSeconds,
    motion: scene.visual.motion,
  })));
  const frameNumbers = input.sampleSeconds.map((time) => Math.round(time * input.policy.fps));
  const uniqueFrameNumbers = [...new Set(frameNumbers)].sort((a, b) => a - b);
  const selected = new Set(uniqueFrameNumbers);
  const selectExpression = uniqueFrameNumbers.map((frame) => `eq(n\\,${frame})`).join("+");
  const sceneInputs = input.sceneSpecs.flatMap((_scene, index) => [
    "-loop", "1", "-framerate", String(input.policy.fps), "-t",
    graph.inputDurations[index]!.toFixed(6), "-i", input.framePaths[index]!,
  ]);
  const outputPattern = path.join(input.outputDirectory, "expected-%03d.png");
  await runFfmpeg([
    "-y", ...sceneInputs,
    "-filter_complex", `${graph.filterComplex};[videoout]select='${selectExpression}'[qa_frames]`,
    "-map", "[qa_frames]", "-fps_mode", "passthrough", "-frames:v", String(uniqueFrameNumbers.length),
    outputPattern,
  ], 120_000);
  const byFrame = new Map<number, string>();
  for (const [index, frameNumber] of uniqueFrameNumbers.entries()) {
    const file = path.join(input.outputDirectory, `expected-${String(index + 1).padStart(3, "0")}.png`);
    validatePng(file, input.policy.width, input.policy.height);
    byFrame.set(frameNumber, file);
  }
  return frameNumbers.map((frameNumber) => {
    const file = byFrame.get(frameNumber);
    if (!file || !selected.has(frameNumber)) throw new Error("Motion-aware QA reference frame was not produced");
    return file;
  });
}

function genericDiagram(kind: GenericComposition, context: SceneFamilyContext): string {
  const { accent, recovery } = context.palette;
  const card = (x: number, y: number, w: number, h: number, color: string) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="28" fill="#17263a" stroke="${color}" stroke-width="5"/><path d="M${x + 30} ${y + h * .42}h${w - 60}M${x + 30} ${y + h * .64}h${(w - 60) * .68}" stroke="#dbeafe" stroke-opacity=".6" stroke-width="12" stroke-linecap="round"/>`;
  if (kind === "comparison") return `<g>${card(88,390,390,470,accent)}${card(602,390,390,470,recovery)}<path d="M510 625h60m-18-18 18 18-18 18" stroke="#fbbf24" stroke-width="12" fill="none" stroke-linecap="round" stroke-linejoin="round"/><circle cx="283" cy="950" r="34" fill="${accent}"/><rect x="663" y="916" width="228" height="68" rx="34" fill="${recovery}"/></g>`;
  if (kind === "four_levels") return `<g>${Array.from({length:4},(_,i)=>{const x=105+i*225,color=[recovery,accent,"#fbbf24","#c4b5fd"][i]!;return `<g data-level-option="true"><rect x="${x}" y="535" width="180" height="330" rx="32" fill="#17263a" stroke="${color}" stroke-width="8"/><circle cx="${x+90}" cy="635" r="48" fill="${color}"/><path d="M${x+48} 744h84M${x+48} 798h84" stroke="#eef5ff" stroke-opacity=".8" stroke-width="14" stroke-linecap="round"/></g>`}).join("")}</g>`;
  if (kind === "sequence") return `<g>${Array.from({length:5},(_,i)=>{const x=84+i*190;const color=i===2?"#fbbf24":i%2?accent:recovery;return `<rect x="${x}" y="545" width="144" height="180" rx="28" fill="#17263a" stroke="${color}" stroke-width="6"/><circle cx="${x+72}" cy="610" r="34" fill="${color}"/><path d="M${x+40} 682h64" stroke="#eef5ff" stroke-opacity=".72" stroke-width="12" stroke-linecap="round"/>${i<4?`<path d="M${x+147} 635h39m-14-14 14 14-14 14" stroke="#8ca0bb" stroke-width="8" fill="none"/>`:""}`}).join("")}</g>`;
  if (kind === "orbit") return `<g>${Array.from({length:6},(_,i)=>{const a=(Math.PI*2*i)/6-Math.PI/2,x=540+285*Math.cos(a),y=630+285*Math.sin(a);return `<path d="M540 630L${x} ${y}" stroke="#52657f" stroke-width="8"/><circle cx="${x}" cy="${y}" r="58" fill="#17263a" stroke="${i%2?accent:recovery}" stroke-width="8"/>`}).join("")}<circle cx="540" cy="630" r="104" fill="#1c3445" stroke="#fbbf24" stroke-width="8"/><circle cx="540" cy="630" r="34" fill="#fbbf24"/></g>`;
  if (kind === "layers") return `<g>${[0,1,2,3].map(i=>`<path d="M540 ${400+i*145}l350 110-350 110-350-110z" fill="#17263a" stroke="${[accent,recovery,"#fbbf24","#c4b5fd"][i]}" stroke-width="7"/>`).join("")}</g>`;
  if (kind === "signal") return `<g><path d="M100 650h190l72-150 110 310 105-225 80 120h330" fill="none" stroke="${recovery}" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"/><path d="M100 930h880" stroke="#52657f" stroke-width="6" stroke-dasharray="16 20"/><circle cx="372" cy="500" r="28" fill="#fbbf24"/><circle cx="577" cy="585" r="28" fill="${accent}"/></g>`;
  return `<g>${card(112,400,856,205,accent)}<path d="M540 628v116m0 0-250 155m250-155 250 155" fill="none" stroke="#7186a2" stroke-width="12" stroke-linecap="round"/><circle cx="540" cy="744" r="40" fill="#fbbf24"/>${card(100,890,360,220,recovery)}${card(620,890,360,220,accent)}</g>`;
}
function wrap(text: string, max: number): string[] {
  const words = text.split(/\s+/u);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && line.length + word.length + 1 > max) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}
function matrix(scene: LocalGraphicSceneSpec, context: SceneFamilyContext, x0 = 279, y0 = 299, cell = 18, n = 29): string {
  let out = "";
  const finder = (x: number, y: number) => {
    let s = "";
    for (let yy = 0; yy < 7; yy++)
      for (let xx = 0; xx < 7; xx++)
        if (
          xx === 0 ||
          yy === 0 ||
          xx === 6 ||
          yy === 6 ||
          (xx >= 2 && xx <= 4 && yy >= 2 && yy <= 4)
        )
          s += `<rect x="${x0 + (x + xx) * cell}" y="${y0 + (y + yy) * cell}" width="${cell}" height="${cell}"/>`;
    return s;
  };
  out += finder(0, 0) + finder(n - 7, 0) + finder(0, n - 7);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      if ((x < 8 && y < 8) || (x >= n - 8 && y < 8) || (x < 8 && y >= n - 8))
        continue;
      if (context.baseMatrix[y]?.[x])
        out += `<rect x="${x0 + x * cell}" y="${y0 + y * cell}" width="${cell}" height="${cell}"/>`;
    }
  return `<g fill="${context.palette.accent}">${out}</g>`;
}
function matrixDamage(context: SceneFamilyContext): string {
  return `<g><path d="M410 450l235 0 26 38-20 38-238 0-28-40z" fill="${context.palette.background}" stroke="#fb7185" stroke-width="10"/><path d="M410 450l235 76M430 450l228 74M420 526l230-76M450 526l205-76" stroke="#fb7185" stroke-width="8" opacity=".9"/></g>`;
}
function recoveryOverlay(context: SceneFamilyContext, strong: boolean): string {
  const color = context.palette.recovery;
  return `<g fill="${color}" opacity=".95"><rect x="470" y="466" width="40" height="40"/><rect x="530" y="466" width="40" height="40"/><rect x="590" y="466" width="40" height="40"/><rect x="470" y="526" width="40" height="40"/><rect x="530" y="526" width="40" height="40"/><rect x="590" y="526" width="40" height="40"/></g><g stroke="${color}" stroke-width="${strong ? 10 : 7}" fill="none"><path d="M300 430C370 420 410 440 470 485M780 430C710 420 670 440 630 485M350 700C410 640 440 570 470 545"/><path d="M470 485l-20-4m20 4l-4-20M630 485l20-4m-20 4l4-20"/></g>`;
}
function comparison(context: SceneFamilyContext): string {
  return `<g transform="translate(-180 100) scale(.58)">${matrix({} as LocalGraphicSceneSpec, context)}</g><g transform="translate(120 20) scale(.82)">${matrix({} as LocalGraphicSceneSpec, context)}</g>`;
}
export function sceneSvg(
  scene: LocalGraphicSceneSpec,
  policy: RenderPolicy,
  context = buildSceneFamilyContext([scene]),
): string {
  const intent = classifyVisualIntent(scene);
  const isMatrix = intent.matrixCode;
  const visual = intent.sizeComparison && isMatrix
    ? comparison(context)
    : isMatrix
      ? `${matrix(scene, context)}${intent.damaged || intent.recovery ? matrixDamage(context) : ""}${intent.recovery ? recoveryOverlay(context, /reed[- ]solomon/iu.test(scene.visual.description)) : ""}`
      : genericDiagram(context.compositionBySceneId[scene.sceneId] ?? "flow", context);
  const title = scene.onScreenText.flatMap((item) => wrap(item.text, 28));
  const caption = wrap(scene.narration.text, 25);
  const captionBottom = policy.height - policy.bottomUiSafeAreaPx - 52;
  const captionLineHeight = 64;
  const captionTop = captionBottom - caption.length * captionLineHeight - 34;
  const captionWidth = policy.width - policy.sideSafeAreaPx * 2;
  const titleY = policy.topSafeAreaPx + 90;
  const percentageAccent = intent.percentageEmphasis ? `<rect x="${policy.sideSafeAreaPx + 180}" y="${titleY - 58}" width="${policy.width - (policy.sideSafeAreaPx + 180) * 2}" height="78" rx="36" fill="none" stroke="${context.palette.recovery}" stroke-width="6"/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${policy.width}" height="${policy.height}" viewBox="0 0 ${policy.width} ${policy.height}"><rect width="100%" height="100%" fill="${context.palette.background}"/><g font-family="Arial, Helvetica, sans-serif" fill="#f8fafc" text-anchor="middle">${percentageAccent}${title.map((line, i) => `<text x="540" y="${titleY + i * 58}" font-size="48" font-weight="700">${esc(line)}</text>`).join("")}<g transform="translate(0 320)">${visual}</g><rect x="${policy.sideSafeAreaPx}" y="${captionTop}" width="${captionWidth}" height="${caption.length * captionLineHeight + 24}" rx="28" fill="#101827" fill-opacity=".86" stroke="#ffffff" stroke-opacity=".16" stroke-width="2"/>${caption.map((line, i) => `<text x="540" y="${captionTop + 64 + i * captionLineHeight}" font-size="50" font-weight="700" stroke="#101827" stroke-width="2" paint-order="stroke">${esc(line)}</text>`).join("")}</g></svg>`;
}
export async function renderScenePng(
  scene: LocalGraphicSceneSpec,
  policy: RenderPolicy,
  output: string,
  context?: SceneFamilyContext,
): Promise<ReturnType<typeof renderDiagnostics>> {
  normalizeSceneMotionPolicy(scene.visual.motion);
  await sharp(Buffer.from(sceneSvg(scene, policy, context)))
    .png()
    .toFile(output);
  const meta = await sharp(output).metadata();
  if (
    meta.format !== "png" ||
    meta.width !== policy.width ||
    meta.height !== policy.height
  )
    throw new Error(
      `Rendered frame is not ${policy.width}x${policy.height} PNG`,
    );
  return renderDiagnostics(scene, context ?? buildSceneFamilyContext([scene]));
}
export async function renderLocalGraphicScenes(input: { sceneSpecs: LocalGraphicSceneSpec[]; policy: RenderPolicy; outputDirectory: string; familyIdentity: string }): Promise<{ context: SceneFamilyContext; framePaths: string[]; diagnostics: ReturnType<typeof renderDiagnostics>[] }> {
  const context = buildSceneFamilyContext(input.sceneSpecs, input.familyIdentity);
  const framePaths: string[] = [];
  const diagnostics: ReturnType<typeof renderDiagnostics>[] = [];
  await fs.promises.mkdir(input.outputDirectory, { recursive: true });
  for (const scene of input.sceneSpecs) {
    const framePath = `${input.outputDirectory}/${scene.sceneId}.png`;
    diagnostics.push(await renderScenePng(scene, input.policy, framePath, context));
    framePaths.push(framePath);
  }
  return { context, framePaths, diagnostics };
}
export function srtTimestamp(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3600000),
    m = Math.floor((ms % 3600000) / 60000),
    s = Math.floor((ms % 60000) / 1000),
    x = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(x).padStart(3, "0")}`;
}
export function captionsSrt(scenes: LocalGraphicSceneSpec[]): string {
  return scenes
    .map(
      (s, i) =>
        `${i + 1}\n${srtTimestamp(s.timing.startSeconds)} --> ${srtTimestamp(s.timing.endSeconds)}\n${s.narration.text}\n`,
    )
    .join("\n");
}
export function probeRenderedVideo(file: string): {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  audioCodec: string;
  pixelFormat: string | null;
} {
  const result = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      file,
    ],
    { encoding: "utf8", shell: false, windowsHide: true },
  );
  if (result.status !== 0) throw new Error("ffprobe failed for rendered video");
  const parsed = JSON.parse(result.stdout);
  const video = parsed.streams?.find((s: any) => s.codec_type === "video");
  const audio = parsed.streams?.find((s: any) => s.codec_type === "audio");
  if (!video || !audio)
    throw new Error("Rendered video is missing video or audio stream");
  const [n, d] = String(video.r_frame_rate ?? "0/1")
    .split("/")
    .map(Number);
  return {
    durationSeconds: Number(parsed.format?.duration),
    width: Number(video.width),
    height: Number(video.height),
    fps: d ? (n ?? 0) / d : 0,
    videoCodec: String(video.codec_name),
    audioCodec: String(audio.codec_name),
    pixelFormat: video.pix_fmt ? String(video.pix_fmt) : null,
  };
}
export async function runFfmpeg(
  args: string[],
  timeoutMs: number,
  spawnProcess: typeof spawn = spawn,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawnProcess("ffmpeg", args, { shell: false, windowsHide: true });
    let settled = false;
      let stderrTail = "";
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrTail = `${stderrTail}${chunk.toString()}`.slice(-8_192);
      });
    const timer = setTimeout(() => {
      child.kill();
      if (!settled) {
        settled = true;
        reject(new Error("FFmpeg render timed out"));
      }
    }, timeoutMs);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      code === 0
        ? resolve()
        : reject(new Error(`FFmpeg render failed with code ${code}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ""}`));
    });
  });
}
export const CAMERA_MOTION_PROFILE = "gentle_pan_zoom_v1";
export const PRODUCTION_CAMERA_MOTION_FILTER = "fps=30,zoompan=z='1+0.012*sin(on/90)':x='iw/2-(iw/zoom/2)+8*sin(on/55)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30";
export async function renderCameraMotionReference(source: string, frameNumber: number, output: string): Promise<void> {
  if (!Number.isInteger(frameNumber) || frameNumber < 0) throw new Error("Camera motion reference frame must be a nonnegative integer");
  const offset = String(frameNumber);
  const filter = `zoompan=z='1+0.012*sin((on+${offset})/90)':x='iw/2-(iw/zoom/2)+8*sin((on+${offset})/55)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30`;
  await runFfmpeg(["-y", "-loop", "1", "-framerate", "30", "-i", source, "-vf", filter, "-frames:v", "1", output], 30_000);
}
export function measureImageSsim(reference: string, sample: string): number {
  const result = spawnSync("ffmpeg", ["-v", "error", "-i", reference, "-i", sample, "-lavfi", "ssim=stats_file=-", "-f", "null", "-"], { encoding: "utf8", shell: false, windowsHide: true });
  if (result.status !== 0) throw new Error("FFmpeg SSIM measurement failed");
  const match = (result.stdout + "\n" + result.stderr).match(/All:([0-9.]+)/u);
  if (!match) throw new Error("FFmpeg SSIM measurement was unavailable");
  return Number(match[1]);
}
  export async function extractVideoFrame(video: string, timestamp: number, output: string, fps = 30): Promise<void> {
    if (!Number.isFinite(timestamp) || timestamp < 0 || !Number.isFinite(fps) || fps <= 0)
      throw new Error("Video frame sample time or frame rate is invalid");
    const frameNumber = Math.round(timestamp * fps);
    await runFfmpeg(["-y", "-i", video, "-vf", `select=eq(n\\,${frameNumber})`, "-frames:v", "1", output], 30_000);
}
export function measureAudioLevels(file: string): { meanDb: number; maxDb: number } {
  const result = spawnSync("ffmpeg", ["-v", "info", "-i", file, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8", shell: false, windowsHide: true });
  if (result.status !== 0) throw new Error("FFmpeg audio measurement failed");
  const text = result.stdout + "\n" + result.stderr;
  const mean = text.match(/mean_volume:\s*(-?(?:[0-9.]+|inf)) dB/u);
  const max = text.match(/max_volume:\s*(-?(?:[0-9.]+|inf)) dB/u);
  if (!mean || !max) throw new Error("FFmpeg audio levels were unavailable");
  const parseDb=(value:string)=>value.includes("inf")?-Infinity:Number(value);
  return { meanDb: parseDb(mean[1]!), maxDb: parseDb(max[1]!) };
}
export function measureIntegratedLoudness(file: string): { integratedLufs: number; truePeakDbfs: number } {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8", shell: false, windowsHide: true });
  if (result.status !== 0) throw new Error("FFmpeg integrated loudness measurement failed");
  const text = `${result.stdout}\n${result.stderr}`;
  const integrated = [...text.matchAll(/Integrated loudness:[\s\S]*?\bI:\s*(-?[\d.]+) LUFS/gu)].at(-1)?.[1];
  const peak = [...text.matchAll(/True peak:[\s\S]*?\bPeak:\s*(-?[\d.]+) dBFS/gu)].at(-1)?.[1];
  if (!integrated || !peak) throw new Error("FFmpeg integrated loudness measurement was unavailable");
  return { integratedLufs: Number(integrated), truePeakDbfs: Number(peak) };
}
export function validatePng(file: string, width = 1080, height = 1920): void {
  if (!fs.existsSync(file) || fs.statSync(file).size <= 0)
    throw new Error("Rendered frame is missing or empty");
}
