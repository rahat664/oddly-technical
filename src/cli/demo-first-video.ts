/** NON-PRODUCTION TEST FIXTURE — NOT HUMAN APPROVED — NOT FOR PUBLISHING. */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import sharp from "sharp";
import { KokoroTtsProvider } from "../core/tts-provider.js";
import { loadVoiceGenerationConfig } from "../core/voice-generation-config.js";
import { probeWavSync } from "../core/audio-validation.js";
import { loadVoiceQaConfig } from "../core/voice-qa-config.js";
import { compareVoiceText, voiceQaBlockers } from "../core/voice-qa-metrics.js";
import { loadRenderPolicy } from "../core/render-policy.js";
import { LocalGraphicSceneSpecSchema } from "../core/asset-acquisition-output.js";
import { captionsSrt, measureAudioLevels, probeRenderedVideo, renderLocalGraphicScenes, runFfmpeg } from "../core/render-engine.js";

const MARKER = "NON-PRODUCTION TEST FIXTURE — NOT HUMAN APPROVED — NOT FOR PUBLISHING";
const VALIDATION_ID = "0f6bf881-35a9-4320-ae33-decd91e41a1f";
const VALIDATION_SHA = "205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d";
const SOURCE_SHA = "51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36";
const CLAIM_IDS = [
  "68fec69a-c1cb-4e42-b62b-82eee35461c7",
  "1d4b2f90-b1b8-4c75-87fb-c91e6657a417",
  "715d3df8-19c0-4aa1-8350-8fd0b6d8df06",
  "fd21cec5-44a1-4fa3-90a1-d3b7139a2307",
] as const;
const NARRATION = "What does error correction do when a QR code is dirty or damaged? QR codes have error correction capability to restore data in that situation. How much data can be corrected depends on the amount needing correction. Four error correction levels are available for different operating environments. The feature is implemented by adding a Reed-Solomon code to the original data. This describes a capability with limits; it does not guarantee a successful scan in every case.";

const sha = (bytes: Buffer | string) => crypto.createHash("sha256").update(bytes).digest("hex");
const seconds = (value: string) => {
  const match = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/u.exec(value.trim());
  if (!match) throw new Error(`Invalid Whisper SRT timestamp: ${value}`);
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
};

export function parseTimedCaptions(srt: string): { start: number; end: number; text: string }[] {
  const cues = srt.replaceAll("\r", "").trim().split(/\n\s*\n/u).map(block => {
    const lines = block.split("\n").filter(Boolean);
    const timing = lines.findIndex(line => line.includes("-->"));
    if (timing < 0) throw new Error("Whisper SRT cue has no timing");
    const [from, to] = lines[timing]!.split("-->").map(value => value.trim());
    const text = lines.slice(timing + 1).join(" ").replace(/<[^>]*>/gu, "").trim();
    return { start: seconds(from!), end: seconds(to!), text };
  });
  if (!cues.length || cues.some(cue => !cue.text || cue.end <= cue.start)) throw new Error("Whisper SRT has invalid cues");
  for (let i = 1; i < cues.length; i++) if (cues[i]!.start < cues[i - 1]!.start) throw new Error("Whisper SRT cues are unordered");
  return cues;
}

async function localProcess(executable: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(`${path.basename(executable)} failed (${code}): ${stderr}`)));
  });
}

function verifyEvidence(): { claimIds: string[]; sourceSha256: string } {
  const historicalPath = path.resolve("data", "phase-runs", "phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df", "harness.sqlite");
  const db = new Database(historicalPath, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare("SELECT status,output_json FROM stage_runs WHERE id=?").get(VALIDATION_ID) as { status: string; output_json: string } | undefined;
    if (!row || row.status !== "completed" || sha(row.output_json) !== VALIDATION_SHA) throw new Error("Authoritative research validation changed");
    const validation = JSON.parse(row.output_json);
    if (!validation.validation?.passed || !validation.validation?.enoughEvidenceForScript) throw new Error("Research is not script-eligible");
    const claims = validation.scriptEvidence?.claims ?? [];
    for (const id of CLAIM_IDS) if (!claims.some((claim: { claimId: string }) => claim.claimId === id)) throw new Error(`Validated claim missing: ${id}`);
    const source = db.prepare("SELECT content_text,content_sha256 FROM research_sources WHERE id=?").get("422a2a0b-5167-4217-9d4a-acb157c7d204") as { content_text: string; content_sha256: string } | undefined;
    if (!source || sha(source.content_text) !== SOURCE_SHA || source.content_sha256 !== SOURCE_SHA) throw new Error("Validated source hash changed");
    return { claimIds: [...CLAIM_IDS], sourceSha256: SOURCE_SHA };
  } finally { db.close(); }
}

function titleFor(text: string, index: number): string {
  if (/reed.?solomon/iu.test(text)) return "REED–SOLOMON CODE";
  if (/four|levels/iu.test(text)) return "FOUR CORRECTION LEVELS";
  if (/amount|depends/iu.test(text)) return "HOW MUCH CAN BE CORRECTED?";
  if (/dirty|damaged/iu.test(text)) return "DIRT OR DAMAGE";
  return `ERROR CORRECTION · ${index + 1}`;
}

async function main() {
  if (process.cwd().toLowerCase() !== path.resolve(import.meta.dirname, "..", "..").toLowerCase())
    throw new Error("Run the demo command from the harness repository root");
  const outputArg = process.argv.indexOf("--output-dir");
  if (process.argv.length > 2 && (outputArg !== 2 || !process.argv[3] || process.argv.length !== 4))
    throw new Error("Usage: pnpm exec tsx src/cli/demo-first-video.ts [--output-dir <directory>]");
  const outputDir = path.resolve(outputArg >= 0 ? process.argv[3]! : "data/demo/first-video");
  const demoRoot = path.resolve("data", "demo");
  if (!outputDir.startsWith(`${demoRoot}${path.sep}`)) throw new Error("Demo output must stay inside data/demo");
  const evidence = verifyEvidence();
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(outputDir, "FIXTURE-NOT-APPROVED.txt"), `${MARKER}\n\n${NARRATION}\n`, "utf8");
  const voiceConfig = loadVoiceGenerationConfig();
  const qaConfig = loadVoiceQaConfig();
  for (const file of [voiceConfig.pythonPath, voiceConfig.bridgePath, qaConfig.whisperCliPath, qaConfig.whisperModelPath]) await fs.access(file);
  const wav = path.join(outputDir, "narration.wav");
  const mp4 = path.join(outputDir, "first-video.mp4");
  const audioFingerprintPath = path.join(outputDir, "audio-fixture.json");
  if (!(await fs.stat(wav).catch(() => null))) {
    console.log("Synthesizing local Kokoro narration...");
    await new KokoroTtsProvider().synthesize({ text: NARRATION, outputPath: wav, config: voiceConfig });
  } else {
    const previous = await fs.readFile(audioFingerprintPath, "utf8").then(JSON.parse).catch(() => null);
    const legacyReport = await fs.readFile(path.join(outputDir, "qa-report.json"), "utf8").then(JSON.parse).catch(() => null);
    if (previous ? previous.narrationSha256 !== sha(NARRATION) || previous.audioSha256 !== sha(await fs.readFile(wav)) : legacyReport?.narration !== NARRATION)
      throw new Error("Existing demo WAV does not match this narration fixture; choose a fresh data/demo output directory");
  }
  const audioSha256 = sha(await fs.readFile(wav));
  await fs.writeFile(audioFingerprintPath, JSON.stringify({ marker: MARKER, narrationSha256: sha(NARRATION), audioSha256 }, null, 2));
  const audio = probeWavSync(wav, 24_000);
  if (audio.durationSeconds < 15 || audio.durationSeconds > 45) throw new Error(`Narration duration is outside 15–45 seconds: ${audio.durationSeconds}`);
  const audioLevels = measureAudioLevels(wav);
  if (!Number.isFinite(audioLevels.meanDb) || audioLevels.maxDb > -0.1) throw new Error("Narration is silent or clipped");

  const whisperPrefix = path.join(outputDir, "whisper-captions");
  const whisperSrt = `${whisperPrefix}.srt`;
  const whisperAudioHashPath = path.join(outputDir, "whisper-audio.sha256");
  if (!(await fs.stat(whisperSrt).catch(() => null))) {
    console.log("Transcribing and timing phrases with local Whisper...");
    await localProcess(qaConfig.whisperCliPath, ["-m", qaConfig.whisperModelPath, "-f", wav, "-l", "en", "-t", String(qaConfig.threads), "-otxt", "-osrt", "-of", whisperPrefix, "-np"]);
  } else {
    const previousHash = await fs.readFile(whisperAudioHashPath, "utf8").then(text => text.trim()).catch(() => null);
    if (previousHash && previousHash !== audioSha256) throw new Error("Whisper captions belong to a different demo WAV");
  }
  await fs.writeFile(whisperAudioHashPath, `${audioSha256}\n`, "utf8");
  const transcript = (await fs.readFile(`${whisperPrefix}.txt`, "utf8")).trim();
  const cues = parseTimedCaptions(await fs.readFile(whisperSrt, "utf8")).map(cue => ({
    ...cue,
    // Whisper heard the proper name correctly but spelled it phonetically.
    // The reference narration and validated evidence establish this spelling.
    text: cue.text.replace(/\bread[ -]solomon\b/giu, "Reed-Solomon"),
  }));
  const comparison = compareVoiceText(NARRATION, transcript);
  const speechRateWpm = NARRATION.trim().split(/\s+/u).length / (audio.durationSeconds / 60);
  const voiceBlockers = voiceQaBlockers(comparison, speechRateWpm, qaConfig);
  await fs.writeFile(path.join(outputDir, "voice-qa.json"), JSON.stringify({ marker: MARKER, transcript, comparison, speechRateWpm, blockers: voiceBlockers }, null, 2));
  if (voiceBlockers.length) throw new Error(`Local Whisper voice QA failed: ${voiceBlockers.join(", ")}`);
  if (cues.length < 2 || cues.length > 12) throw new Error(`Whisper returned ${cues.length} phrases; expected 2–12 for scene timing`);
  if (cues[0]!.start > 1.5 || cues.at(-1)!.end > audio.durationSeconds + 0.5) throw new Error("Whisper cue timing does not match the audio");

  const policy = loadRenderPolicy();
  const storyboard = cues.map((cue, index) => {
    const start = index === 0 ? 0 : Math.min(audio.durationSeconds, (cues[index - 1]!.end + cue.start) / 2);
    const end = index === cues.length - 1 ? audio.durationSeconds : Math.min(audio.durationSeconds, (cue.end + cues[index + 1]!.start) / 2);
    const title = titleFor(cue.text, index);
    return LocalGraphicSceneSpecSchema.parse({
      version: 1, sceneId: `scene-${String(index + 1).padStart(2, "0")}`,
      canvas: { width: 1080, height: 1920, aspectRatio: "9:16" },
      timing: { startSeconds: start, endSeconds: end, durationSeconds: end - start },
      narration: { sectionIds: [`demo-phrase-${index + 1}`], text: cue.text },
      visual: { type: "diagram", description: `QR code ${cue.text}`, composition: title, motion: "none" },
      onScreenText: [{ text: title, role: "keyword", emphasis: "strong" }],
      renderIntent: { resourceType: "local_graphic", templateFamily: "qr_matrix", animationPolicy: "plan_defined", safeAreaPx: policy.safeAreaPx },
    });
  });
  await fs.writeFile(path.join(outputDir, "storyboard.json"), JSON.stringify({ marker: MARKER, evidence, narration: NARRATION, scenes: storyboard }, null, 2));
  const rendered = await renderLocalGraphicScenes({ sceneSpecs: storyboard, policy, outputDirectory: path.join(outputDir, "frames"), familyIdentity: VALIDATION_ID });
  await fs.writeFile(path.join(outputDir, "captions.srt"), captionsSrt(storyboard), "utf8");
  const concat = storyboard.map((scene, index) => `file '${rendered.framePaths[index]!.replaceAll("'", "'\\''")}'\nduration ${scene.timing.durationSeconds.toFixed(3)}`).join("\n") + `\nfile '${rendered.framePaths.at(-1)!.replaceAll("'", "'\\''")}'\n`;
  await fs.writeFile(path.join(outputDir, "concat.txt"), concat, "utf8");
  const ffmpegArgs = ["-y", "-f", "concat", "-safe", "0", "-i", path.join(outputDir, "concat.txt"), "-i", wav, "-map", "0:v:0", "-map", "1:a:0", "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", String(policy.crf), "-pix_fmt", policy.pixelFormat, "-c:a", "aac", "-b:a", policy.audioBitrate, "-ar", String(policy.audioSampleRateHz), "-ac", String(policy.audioChannels), "-shortest", "-movflags", "+faststart", mp4];
  console.log("Rendering local MP4 with FFmpeg...");
  await runFfmpeg(ffmpegArgs, policy.ffmpegTimeoutMs);
  const probe = probeRenderedVideo(mp4);
  if (probe.width !== 1080 || probe.height !== 1920 || probe.fps !== 30 || probe.videoCodec !== "h264" || probe.audioCodec !== "aac" || probe.durationSeconds < 15 || probe.durationSeconds > 45) throw new Error("Rendered MP4 failed format or duration contract");
  await localProcess("ffmpeg", ["-v", "error", "-i", mp4, "-f", "null", "-"]);
  const frameHashes = await Promise.all(rendered.framePaths.map(async file => sha(await fs.readFile(file))));
  if (new Set(frameHashes).size < 2) throw new Error("Rendered scenes are not visually distinct");
  const frameStats = await Promise.all(rendered.framePaths.map(file => sharp(file).stats()));
  if (frameStats.some(stats => stats.channels.slice(0, 3).every(channel => channel.mean < 12 || channel.stdev < 5))) throw new Error("A scene frame appears black or empty");
  const report = { marker: MARKER, evidence, narration: NARRATION, mp4, mp4Sha256: sha(await fs.readFile(mp4)), probe, audio, audioLevels, whisper: { transcript, phraseCount: cues.length, comparison: { wer: comparison.wer, tokenRecall: comparison.tokenRecall, numericFactRecall: comparison.numericFactRecall, acronymRecall: comparison.acronymRecall, speechRateWpm, blockers: voiceBlockers } }, scenes: storyboard.length, frameHashes };
  await fs.writeFile(path.join(outputDir, "qa-report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ mp4, durationSeconds: probe.durationSeconds, dimensions: `${probe.width}x${probe.height}`, scenes: storyboard.length, whisperWer: comparison.wer, voiceBlockers, qaReport: path.join(outputDir, "qa-report.json") }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === new URL(import.meta.url).pathname.replace(/^\//u, "").replaceAll("/", "\\").toLowerCase()) {
  main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
}
