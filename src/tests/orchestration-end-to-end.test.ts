import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJob } from "../db/jobs.js";
import { initializeSchema } from "../db/schema.js";
import { decideCurrentApproval, startPipeline } from "../db/stages.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { submitManualScript } from "../core/manual-script-submission.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { createTestOperator } from "./helpers/operator-auth.js";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { OrchestrationManager } from "../operator/api/orchestration.js";
import { StageExecutionManager, createStageExecutionRegistry } from "../operator/api/stage-execution.js";
import { buildTopicEvaluation } from "../core/topic-evaluation.js";
import { loadTopicScoringConfig } from "../core/topic-strategy.js";
import { resolveFinalRenderForJob } from "../operator/api/queries.js";
import { AnyRenderOutputSchema } from "../core/render-output.js";
import { RenderQaOutputSchema } from "../core/render-qa-output.js";
import { loadDiscoveryConfig } from "../core/research-discovery-config.js";
import { initializeResearchStageBudgetLedgerSchema } from "../db/research-stage-budget-ledger.js";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import sharp from "sharp";

function makeWav(durationSeconds: number): Buffer {
  const sampleRate = 24_000;
  const sampleCount = Math.ceil(durationSeconds * sampleRate);
  const dataBytes = sampleCount * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + dataBytes, 4); wav.write("WAVE", 8);
  wav.write("fmt ", 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < sampleCount; i += 1) wav.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 220 * i / sampleRate) * 4_000), 44 + i * 2);
  return wav;
}

async function waitFor(manager: OrchestrationManager, id: string, status: string): Promise<ReturnType<OrchestrationManager["get"]>> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const current = manager.get(id);
    if (current?.status === status) return current;
    if (current && ["paused_failure", "blocked_prerequisite", "interrupted"].includes(current.status) && current.status !== status) {
      throw new Error(`Orchestration entered ${current.status} while waiting for ${status}: ${current.pauseReason}; ${current.error}`);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const current = manager.get(id);
  throw new Error(`Timed out waiting for ${status}; current=${current?.status}; stage=${current?.currentStage}; reason=${current?.pauseReason}; error=${current?.error}`);
}

test("durable orchestration traverses the complete pipeline with three exact human approval pauses", { timeout: 240_000 }, async () => {
  const originalCwd = process.cwd();
  const realMedia = process.env.HARNESS_REAL_MEDIA_E2E === "1";
  const testOutputRoot = path.resolve(originalCwd, "data", "TEST_ONLY");
  const temp = realMedia
    ? path.join(testOutputRoot, `run-${new Date().toISOString().replaceAll(":", "-")}-${process.pid}`)
    : fs.mkdtempSync(path.join(os.tmpdir(), "harness-orchestration-e2e-"));
  fs.mkdirSync(temp, { recursive: true });
  const priorEnv = new Map<string, string | undefined>();
  const env = (key: string, value: string) => { priorEnv.set(key, process.env[key]); process.env[key] = value; };
  fs.cpSync(path.join(originalCwd, "config"), path.join(temp, "config"), { recursive: true });
  fs.mkdirSync(path.join(temp, "scripts"), { recursive: true });
  if (realMedia) fs.copyFileSync(path.join(originalCwd, "scripts", "kokoro_tts.py"), path.join(temp, "scripts", "kokoro_tts.py"));
  else fs.writeFileSync(path.join(temp, "scripts", "kokoro_tts.py"), "# isolated preflight placeholder\n");
  const whisper = path.join(temp, "tools", "whisper.exe"); const whisperModel = path.join(temp, "tools", "whisper.bin"); const python = path.join(temp, "tools", "python.exe");
  fs.mkdirSync(path.dirname(whisper), { recursive: true });
  if (!realMedia) for (const file of [whisper, whisperModel, python]) fs.writeFileSync(file, "isolated provider placeholder");
  const artifactRoot = path.join(temp, "data", "artifacts"); fs.mkdirSync(artifactRoot, { recursive: true });
  process.chdir(temp);
  env("HARNESS_ARTIFACT_ROOT", artifactRoot);
  if (realMedia) {
    env("KOKORO_PYTHON_PATH", String.raw`C:\OddlyTechnicalAI\venvs\kokoro\Scripts\python.exe`);
    env("WHISPER_CLI_PATH", String.raw`C:\OddlyTechnicalAI\whisper-v1.9.2\Release\whisper-cli.exe`);
    env("WHISPER_MODEL_PATH", String.raw`C:\OddlyTechnicalAI\models\whisper\ggml-base.en.bin`);
  } else {
    env("KOKORO_PYTHON_PATH", python); env("WHISPER_CLI_PATH", whisper); env("WHISPER_MODEL_PATH", whisperModel);
  }

  const dbPath = path.join(temp, "data", "orchestration.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  let manager!: OrchestrationManager;
  try {
    // Seed a valid, source-grounded evidence corpus using the existing validation fixture,
    // then start a fresh job lifecycle while retaining the immutable research evidence rows.
    initializeSchema(db);
    const testOperator = createTestOperator(db);
    // Fresh research execution now requires the durable stage-run budget ledger.
    // Install it only in this disposable database using the fixture administrator.
    initializeResearchStageBudgetLedgerSchema(db, testOperator);
    const job = createJob(db, { brandId: "oddly-technical", contentType: "short", topic: `${realMedia ? "TEST_ONLY — NON-PRODUCTION — NOT FOR PUBLISHING | " : ""}Why QR codes can still work when part of the code is damaged` });
    const supportedResearchClaim = "QR Code has error correction capability to restore data if the code is dirty or damaged.";
    const supportedAdditionalClaims = [
      { id: "1d4b2f90-b1b8-4c75-87fb-c91e6657a417", groupId: "test-claim-2", text: "The error correction capability depends on the amount of data to be corrected." },
      { id: "715d3df8-19c0-4aa1-8350-8fd0b6d8df06", groupId: "test-claim-3", text: "Four error correction levels are available for users to choose according to the operating environment." },
      { id: "fd21cec5-44a1-4fa3-90a1-d3b7139a2307", groupId: "test-claim-4", text: "The QR Code error correction feature is implemented by adding a Reed-Solomon Code*to the original data." },
    ];
    let evidenceText = supportedResearchClaim;
    if (realMedia) {
      const validationDb = new Database(path.resolve(originalCwd, "data", "phase-runs", "phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df", "harness.sqlite"), { readonly: true, fileMustExist: true });
      try {
        const source = validationDb.prepare("SELECT content_text,content_sha256 FROM research_sources WHERE id=?").get("422a2a0b-5167-4217-9d4a-acb157c7d204") as { content_text: string; content_sha256: string } | undefined;
        assert.ok(source, "authoritative QR research source must exist for the TEST_ONLY rehearsal");
        assert.equal(crypto.createHash("sha256").update(source.content_text).digest("hex"), "51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36");
        assert.equal(source.content_sha256, "51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36");
        evidenceText = source.content_text;
      } finally { validationDb.close(); }
    }
    researchValidationFixture(
      db, job.id, false, evidenceText, supportedResearchClaim,
      "https://www.qrcode.com/en/about/error_correction.html",
      realMedia ? supportedAdditionalClaims : [],
      realMedia ? { claimId: "68fec69a-c1cb-4e42-b62b-82eee35461c7", groupId: "test-claim-1" } : {},
    );
    if (!realMedia) db.prepare("UPDATE stage_runs SET status='failed',finished_at=CURRENT_TIMESTAMP WHERE id='validation-stage'").run();
    initializeOperatorExecutionSchema(db);
    if (realMedia) db.prepare("UPDATE jobs SET status='running',current_stage='research_validation' WHERE id=?").run(job.id);
    else assert.equal(startPipeline(db, job.id).current_stage, "topic_evaluation");
    let startingStage = realMedia ? "research_validation" : "topic_evaluation";

    const topicDraft = {
      topic: job.topic, angle: "A verified technical explanation", curiosityGap: "What is the specific mechanism?", targetViewer: "General tech-curious viewers", whyNow: "Evergreen explainer", estimatedDurationSeconds: 30,
      dimensions: { audience_curiosity: 75, brand_fit: 75, short_form_potential: 75, originality_opportunity: 75, demand_or_trend: 75, historical_channel_fit: 75, target_market_relevance: 75, evergreen_value: 75, subscriber_conversion_potential: 75, share_potential: 75 },
      editorialChecks: { weird_or_interesting: true, normal_person_cares: true, clearly_explainable: true, satisfying_payoff: true, original_perspective_opportunity: true }, penalties: [], confidence: 80, strengths: ["Clear mechanism"], concerns: [],
    };
    const approvedFact = supportedResearchClaim;
    const demoNarrationDraft = {
      hook: { id: "hook", text: supportedResearchClaim, purpose: "hook", supportingClaimIds: ["68fec69a-c1cb-4e42-b62b-82eee35461c7"] },
      body: [
        { id: "body-claim-2", text: supportedAdditionalClaims[0]!.text, purpose: "support", supportingClaimIds: [supportedAdditionalClaims[0]!.id] },
        { id: "body-claim-3", text: supportedAdditionalClaims[1]!.text, purpose: "support", supportingClaimIds: [supportedAdditionalClaims[1]!.id] },
        { id: "body-claim-4", text: "The QR Code error correction feature is implemented by adding a Reed-Solomon Code to the original data.", purpose: "support", supportingClaimIds: [supportedAdditionalClaims[2]!.id] },
      ],
      closing: { id: "closing", text: "The clever part.", purpose: "closing", supportingClaimIds: [] },
    };
    const scriptDraft = realMedia ? demoNarrationDraft : {
      hook: { id: "hook", text: "Watch this curious detail.", purpose: "hook", supportingClaimIds: [] },
      body: [
        { id: "body", text: approvedFact, purpose: "explanation", supportingClaimIds: ["claim"] },
        { id: "body2", text: "This capability helps preserve the information.", purpose: "payoff", supportingClaimIds: ["claim"] },
      ],
      closing: { id: "closing", text: "The clever part.", purpose: "closing", supportingClaimIds: [] },
    };
    if(realMedia){
      const validationResult=await runResearchValidationStage(db,job.id);
      assert.equal(validationResult.status,"completed");
      const scriptRun=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running'").get(job.id) as {id:string};
      const submitted=submitManualScript(db,job.id,{stageRunId:scriptRun.id,...demoNarrationDraft},testOperator);
      assert.equal(submitted.output.version,3);
      assert.equal(submitted.output.origin.kind,"MANUAL_SUBMISSION");
      assert.deepEqual(new Set(submitted.output.citations.map(citation=>citation.claimId)),new Set(["68fec69a-c1cb-4e42-b62b-82eee35461c7",...supportedAdditionalClaims.map(claim=>claim.id)]));
      assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE job_id=? AND type='manual_script_submitted'").get(job.id) as {n:number}).n,1);
      assert.equal(submitted.job.current_stage,"script_approval");
      assert.equal(submitted.job.status,"waiting_approval");
      assert.ok(submitted.output.review.warnings?.some(warning=>/closing section is very short/i.test(warning)), "incomplete closing should be visibly flagged without rewriting the submitted text");
      assert.equal((db.prepare("SELECT status FROM approvals WHERE job_id=? AND stage='script_approval'").get(job.id) as {status:string}).status,"pending");
      startingStage="script_approval";
    }
    const registry = createStageExecutionRegistry({
      evaluateTopic: async topic => ({ evaluation: buildTopicEvaluation({ ...topicDraft, topic }, loadTopicScoringConfig()), generationTokensPerSecond: null }),
      llmHealth: async () => ({ expectedModel: "isolated-fixture-model", expectedModelLoaded: true }),
      discoveryHealth: async () => ({ configured: true, healthy: true }),
      research: { config: loadDiscoveryConfig() },
      script: { optimize: false, generate: async () => ({ provider: "isolated-fixture", model: "deterministic", generationTokensPerSecond: null, draft: scriptDraft }), review: async () => ({ classification: "supported", reasoning: "The bound evidence supports the supplied wording." }) },
      ...(!realMedia ? { voice: { provider: { name: "isolated-kokoro-fixture", async synthesize({ text, outputPath }) { const words = text.trim().split(/\s+/u).filter(Boolean).length; const duration = Math.max(8, words / 1.8); await fs.promises.writeFile(outputPath, makeWav(duration)); return { packageVersion: "fixture-1", sampleRateHz: 24_000 }; } } } } : {}),
      ...(!realMedia ? { voiceQa: { provider: { name: "isolated-whisper-fixture", async transcribe() { const voice = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='voice_generation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(job.id) as { output_json: string }).output_json); const script = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(voice.bindings.scriptGenerationStageRunId) as { output_json: string }).output_json); return { provider: "whisper.cpp", model: "deterministic", transcript: script.content.fullNarration }; } } } } : {}),
      assetPlanning: { generate: async input => ({ scenes: input.sections.map(section => ({ sectionIds: [section.id], purpose: "Illustrate the narration beat", visual: { type: "diagram", description: "Abstract geometric technical diagram with a central square grid and simple connected nodes", composition: "Centered high-contrast geometry on a dark neutral background", motion: "none", }, onScreenText: [], acquisition: { query: "", fallbackStrategy: "Use the canonical local graphic renderer" } })) }) },
    });
    const executions = new StageExecutionManager(db, registry);
    manager = new OrchestrationManager(db, executions, { maxTransitions: 13, maxRuntimeMs: 180_000, maxConsecutiveFailures: 1, pollIntervalMs: 10 });

    const initialRun = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage=? AND status='running'").get(job.id, startingStage) as { id: string };
    const orchestration = await manager.start(job.id, startingStage, initialRun.id, true);
    if (realMedia) {
      assert.equal((await waitFor(manager, orchestration.id, "waiting_approval"))?.currentStage, "script_approval");
    } else {
      assert.equal((await waitFor(manager, orchestration.id, "waiting_approval"))?.currentStage, "topic_approval");
      assert.equal((db.prepare("SELECT COUNT(*) n FROM operator_executions WHERE job_id=?").get(job.id) as { n: number }).n, 1);
      await assert.rejects(() => manager.resume(job.id, orchestration.id), /must be approved/i);
      assert.equal((db.prepare("SELECT COUNT(*) n FROM operator_executions WHERE job_id=? AND stage='research'").get(job.id) as { n: number }).n, 0);
    }

    const approveCurrent = (stage: "topic_approval" | "script_approval" | "final_approval") => {
      const run = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage=? AND status='running'").get(job.id, stage) as { id: string };
      const approval = db.prepare("SELECT id,status,stage_run_id FROM approvals WHERE job_id=? AND stage=? AND stage_run_id=?").get(job.id, stage, run.id) as { id: string; status: string; stage_run_id: string } | undefined;
      assert.ok(approval, `expected pending approval at ${stage}`); assert.equal(approval.status, "pending"); assert.equal(approval.stage_run_id, run.id);
      decideCurrentApproval(db, job.id, "approved", `${realMedia ? "TEST_ONLY synthetic disposable-fixture decision; not a human or production approval" : "Isolated approval"} for ${stage}`, approval.id, run.id, testOperator);
      assert.equal((db.prepare("SELECT status FROM approvals WHERE id=?").get(approval.id) as { status: string }).status, "approved");
      return { runId: run.id, approvalId: approval.id };
    };

    if (!realMedia) {
      approveCurrent("topic_approval");
      await manager.resume(job.id, orchestration.id);
      assert.equal((await waitFor(manager, orchestration.id, "waiting_approval"))?.currentStage, "script_approval");
      assert.equal((db.prepare("SELECT COUNT(*) n FROM operator_executions WHERE job_id=? AND stage='research'").get(job.id) as { n: number }).n, 1);
      assert.equal((db.prepare("SELECT COUNT(*) n FROM operator_executions WHERE job_id=? AND stage='research_validation'").get(job.id) as { n: number }).n, 1);
    }
    const validation = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(job.id) as { output_json: string }).output_json);
    assert.equal(validation.validation.passed, true);
    const script = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(job.id) as { output_json: string }).output_json);
    assert.ok(script.content.hook && script.content.body.length && script.content.closing && script.content.fullNarration);
    if(realMedia){assert.equal(script.version,3);assert.equal(script.origin.kind,"MANUAL_SUBMISSION");assert.equal(script.review.status,"pending_human_approval");}
    assert.equal((db.prepare("SELECT COUNT(*) n FROM operator_executions WHERE job_id=? AND stage='voice_generation'").get(job.id) as { n: number }).n, 0);

    const approvedScript = approveCurrent("script_approval");
    await manager.resume(job.id, orchestration.id);
    let scriptResumeState;
    try { scriptResumeState = await waitFor(manager, orchestration.id, "waiting_approval"); }
    catch (error) { const qaFailure = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='voice_qa_failed' ORDER BY rowid DESC LIMIT 1").get(job.id) as { payload_json: string } | undefined; const voiceRaw = db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='voice_generation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(job.id) as { output_json: string } | undefined; const scriptRaw = voiceRaw ? db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(JSON.parse(voiceRaw.output_json).bindings.scriptGenerationStageRunId) as { output_json: string } : undefined; throw new Error(`${error instanceof Error ? error.message : error}; qaFailure=${qaFailure?.payload_json ?? "none"}; narrationWords=${scriptRaw ? JSON.parse(scriptRaw.output_json).content.wordCount : "none"}; audio=${voiceRaw ? JSON.stringify(JSON.parse(voiceRaw.output_json).audio) : "none"}`); }
    assert.equal(scriptResumeState?.currentStage, "final_approval");
    const stageExecutions = db.prepare("SELECT e.stage,e.stage_run_id,e.status FROM operator_executions e JOIN stage_runs s ON s.id=e.stage_run_id WHERE e.job_id=? ORDER BY s.rowid").all(job.id) as { stage: string; stage_run_id: string; status: string }[];
    assert.deepEqual(stageExecutions.map(item => item.stage), realMedia
      ? ["voice_generation", "voice_qa", "asset_planning", "asset_acquisition", "render", "render_qa"]
      : ["topic_evaluation", "research", "research_validation", "script_generation", "voice_generation", "voice_qa", "asset_planning", "asset_acquisition", "render", "render_qa"]);
    assert.ok(stageExecutions.every(item => item.status === "succeeded"));
    assert.equal(new Set(stageExecutions.map(item => item.stage_run_id)).size, stageExecutions.length);
    const voice = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='voice_generation' AND status='completed'").get(job.id) as { output_json: string }).output_json);
    const voiceStage = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='voice_generation' AND status='completed'").get(job.id) as { id: string };
    assert.equal(voice.bindings.scriptGenerationStageRunId, (db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(job.id) as { id: string }).id);
    assert.equal(voice.bindings.scriptApprovalStageRunId, approvedScript.runId);
    const qaRun = db.prepare("SELECT id,output_json FROM stage_runs WHERE job_id=? AND stage='render_qa' AND status='completed'").get(job.id) as { id: string; output_json: string };
    const qa = RenderQaOutputSchema.parse(JSON.parse(qaRun.output_json)); assert.equal(qa.verdict, "pass");
    const render = AnyRenderOutputSchema.parse(JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(qa.bindings.renderStageRunId) as { output_json: string }).output_json));
    assert.equal(render.bindings.voiceGenerationStageRunId, voiceStage.id);
    const report = db.prepare("SELECT path,sha256 FROM artifacts WHERE id=?").get(qa.report.artifactId) as { path: string; sha256: string };
    const reportPath = path.join(artifactRoot, report.path.replace(/^data[\\/]artifacts[\\/]/u, ""));
    assert.equal(fs.existsSync(reportPath), true); assert.equal(await import("node:crypto").then(m => m.createHash("sha256").update(fs.readFileSync(reportPath)).digest("hex")), report.sha256);
    const awaitingFinal = manager.get(orchestration.id)!; assert.equal(awaitingFinal.status, "waiting_approval"); assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE job_id=? AND type='pipeline_completed'").get(job.id) as { n: number }).n, 0);
    if (realMedia) {
      const pending = db.prepare("SELECT id,status,stage_run_id FROM approvals WHERE job_id=? AND stage='final_approval'").get(job.id) as { id: string; status: string; stage_run_id: string };
      assert.equal(pending.status, "pending");
      assert.equal((db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(job.id) as { status: string; current_stage: string }).current_stage, "final_approval");
      const retained = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const persisted = resolveFinalRenderForJob(retained, job.id);
        assert.equal(persisted.resolved, false, "final video must remain unresolved until human approval");
        const approval = retained.prepare("SELECT status FROM approvals WHERE id=? AND stage_run_id=?").get(pending.id, pending.stage_run_id) as { status: string };
        assert.equal(approval.status, "pending");
        const renderRow = retained.prepare("SELECT output_json FROM stage_runs WHERE id=? AND stage='render'").get(qa.bindings.renderStageRunId) as { output_json: string };
        const persistedRender = AnyRenderOutputSchema.parse(JSON.parse(renderRow.output_json));
        assert.equal(persistedRender.version, 2);
        const videoArtifact = retained.prepare("SELECT path,sha256 FROM artifacts WHERE id=?").get(persistedRender.video.artifactId) as { path: string; sha256: string };
        const videoFile = path.join(artifactRoot, videoArtifact.path.replace(/^data[\\/]artifacts[\\/]/u, ""));
        assert.equal(crypto.createHash("sha256").update(fs.readFileSync(videoFile)).digest("hex"), videoArtifact.sha256);
        const media = (await import("../core/render-engine.js")).probeRenderedVideo(videoFile);
        assert.ok(media.durationSeconds >= 15 && media.durationSeconds <= 45, `TEST_ONLY video duration out of range: ${media.durationSeconds}`);
        execFileSync("ffmpeg", ["-v", "error", "-i", videoFile, "-f", "null", "-"], { stdio: "pipe", windowsHide: true });
        const loudness = (await import("../core/render-engine.js")).measureIntegratedLoudness;
        const manifestArtifact = retained.prepare("SELECT path FROM artifacts WHERE id=?").get(persistedRender.manifest.artifactId) as { path: string };
        const manifestFile = path.join(artifactRoot, manifestArtifact.path.replace(/^data[\\/]artifacts[\\/]?/u, ""));
        const renderManifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
        assert.ok(renderManifest.audioNormalization, "render must record measured loudness normalization");
        const afterLoudness = loudness(videoFile);
        assert.ok(afterLoudness.integratedLufs >= -18 && afterLoudness.integratedLufs <= -14, `unexpected integrated loudness: ${afterLoudness.integratedLufs}`);
        assert.ok(afterLoudness.truePeakDbfs <= -0.8, `unsafe audio true peak: ${afterLoudness.truePeakDbfs}`);
        assert.ok(new Set(persistedRender.frameDiagnostics.map((frame: { primitiveFamily: string }) => frame.primitiveFamily)).size >= 5, "integrated scenes should use materially distinct visual compositions");
        const deliverables = path.join(temp, "deliverables"); fs.mkdirSync(deliverables, { recursive: true });
        const contactSheet = path.join(deliverables, "contact-sheet.png");
        const sampleTimes = Array.from({ length: Math.min(6, persistedRender.frames.length) }, (_, i) => media.durationSeconds * (i + 0.5) / Math.min(6, persistedRender.frames.length));
        const thumbs = [] as Array<{ input: Buffer; left: number; top: number }>;
        for (const [i, timestamp] of sampleTimes.entries()) {
          const frame = path.join(deliverables, `scene-${i + 1}.png`);
          execFileSync("ffmpeg", ["-y", "-v", "error", "-ss", timestamp.toFixed(3), "-i", videoFile, "-frames:v", "1", frame], { stdio: "pipe", windowsHide: true });
          thumbs.push({ input: await sharp(frame).resize({ width: 270, height: 480, fit: "fill" }).png().toBuffer(), left: (i % 3) * 270, top: Math.floor(i / 3) * 480 });
        }
        await sharp({ create: { width: 810, height: Math.ceil(thumbs.length / 3) * 480, channels: 3, background: "#101827" } }).composite(thumbs).png().toFile(contactSheet);
        const voiceRow = retained.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(persistedRender.bindings.voiceGenerationStageRunId) as { output_json: string };
        const persistedVoice = JSON.parse(voiceRow.output_json);
        assert.equal(persistedVoice.provider.name, "kokoro");
        const scriptRow=retained.prepare("SELECT id,output_json FROM stage_runs WHERE id=? AND stage='script_generation'").get(persistedVoice.bindings.scriptGenerationStageRunId) as {id:string;output_json:string};
        const persistedScript=JSON.parse(scriptRow.output_json);assert.equal(persistedScript.version,3);assert.equal(persistedScript.origin.kind,"MANUAL_SUBMISSION");
        const scriptApproval=retained.prepare("SELECT status,note FROM approvals WHERE job_id=? AND stage='script_approval'").get(job.id) as {status:string;note:string};assert.equal(scriptApproval.status,"approved");assert.match(scriptApproval.note,/TEST_ONLY/);
        const voiceQa=retained.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='voice_qa' AND status='completed'").get(job.id) as {output_json:string};assert.equal(JSON.parse(voiceQa.output_json).transcription.provider,"whisper.cpp");
        const qaReportPath = path.join(deliverables, "media-qa.json");
        fs.writeFileSync(qaReportPath, JSON.stringify({ marker: "TEST_ONLY — NOT HUMAN APPROVED — NOT FOR PUBLISHING", videoPath: videoFile, videoSha256: videoArtifact.sha256, media, fullDecode: "PASS", renderQaVerdict: qa.verdict, frameHealth: qa.checks.frameHealth, captions: { cueCount: persistedRender.captions.cueCount, safeMarginsPx: { left: 72, right: 72, bottomUiSafeArea: 180 }, fontSizePx: 50, timingSource: "narration scene timings" }, closingNarrationWarnings: script.review.warnings ?? [], visualCompositions: persistedRender.frameDiagnostics.map((frame: { sceneId: string; primitiveFamily: string }) => ({ sceneId: frame.sceneId, family: frame.primitiveFamily })), loudness: { before: renderManifest.audioNormalization.before, targetIntegratedLufs: -16, targetTruePeakDbfs: -1.5, after: afterLoudness }, contactSheet }, null, 2));
        assert.ok(fs.statSync(contactSheet).size > 0); assert.ok(fs.statSync(qaReportPath).size > 0);
        const allArtifacts=retained.prepare("SELECT id,path,sha256 FROM artifacts WHERE job_id=?").all(job.id) as {id:string;path:string;sha256:string}[];
        for(const artifact of allArtifacts){const artifactFile=path.join(artifactRoot,artifact.path.replace(/^data[\\/]artifacts[\\/]/u,""));assert.ok(fs.existsSync(artifactFile),`registered artifact missing: ${artifact.id}`);assert.equal(crypto.createHash("sha256").update(fs.readFileSync(artifactFile)).digest("hex"),artifact.sha256,`registered artifact hash mismatch: ${artifact.id}`);}
        const qaOutput = RenderQaOutputSchema.parse(JSON.parse(qaRun.output_json));
        assert.equal(qaOutput.verdict, "pass");
        console.log(`TEST_ONLY integrated MP4: ${videoFile}`);
        console.log(`TEST_ONLY contact sheet: ${contactSheet}`);
        console.log(`TEST_ONLY media QA: ${qaReportPath}`);
      } finally { retained.close(); }
      await fs.promises.writeFile(path.join(temp, "TEST_ONLY-NOT-HUMAN-APPROVED-NOT-FOR-PUBLISHING.txt"), `Disposable integration job ${job.id}. Script and final approvals in this database are synthetic TEST_ONLY fixture decisions. No production approval was created.\n`);
      return;
    }
    const finalApproval = approveCurrent("final_approval");
    await manager.resume(job.id, orchestration.id);
    const completed = await waitFor(manager, orchestration.id, "completed");
    const finalJob = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(job.id) as { status: string; current_stage: string | null };
    assert.deepEqual(finalJob, { status: "completed", current_stage: null });
    assert.equal(completed?.transitions, 13, "10 executable-stage advances plus 3 human-approval advances must fit the 13-transition budget");
    assert.ok(completed?.finishedAt);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE job_id=? AND type='pipeline_completed'").get(job.id) as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM approvals WHERE job_id=? AND status='approved'").get(job.id) as { n: number }).n, 3);
    const resolved = resolveFinalRenderForJob(db, job.id); assert.equal(resolved.resolved, true); assert.equal(resolved.renderStageRunId, qa.bindings.renderStageRunId); assert.equal(resolved.renderQaStageRunId, qaRun.id); assert.equal(resolved.finalApprovalId, finalApproval.approvalId);
    assert.equal(render.version, 2);
    const artifactRows = db.prepare("SELECT id,stage,kind,path,sha256 FROM artifacts WHERE job_id=? ORDER BY id").all(job.id) as { id: string; stage: string; kind: string; path: string; sha256: string }[];
    assert.ok(artifactRows.length > 0);
    for (const artifact of artifactRows) {
      const file = path.join(artifactRoot, artifact.path.replace(/^data[\\/]artifacts[\\/]/u, ""));
      assert.ok(path.resolve(file).startsWith(path.resolve(artifactRoot) + path.sep), `artifact escaped isolated root: ${artifact.path}`);
      assert.ok(fs.existsSync(file), `registered artifact is missing: ${artifact.path}`);
      const actual = await import("node:crypto").then(m => m.createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
      assert.equal(actual, artifact.sha256, `artifact hash mismatch: ${artifact.id}`);
    }
    assert.equal((db.prepare("SELECT COUNT(*) n FROM operator_executions WHERE job_id=?").get(job.id) as { n: number }).n, 10);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage IN ('topic_approval','script_approval','final_approval')").get(job.id) as { n: number }).n, 3);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE job_id=? AND type='pipeline_completed'").get(job.id) as { n: number }).n, 1);
  } finally {
    db.close(); process.chdir(originalCwd);
    for (const [key, value] of priorEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    if (!realMedia) fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("orchestration transition budget permits the standard 13 transitions but rejects a fourteenth", async () => {
  const db = new Database(":memory:");
  try {
    initializeSchema(db); initializeOperatorExecutionSchema(db);
    const job = createJob(db, { brandId: "oddly-technical", contentType: "short", topic: "Transition boundary fixture" });
    db.prepare("UPDATE jobs SET status='waiting_approval',current_stage='final_approval' WHERE id=?").run(job.id);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt) VALUES('final-run',?,'final_approval','running',1)").run(job.id);
    db.prepare("INSERT INTO approvals(id,job_id,stage_run_id,stage,status) VALUES('final-approval',?,'final-run','final_approval','pending')").run(job.id);
    const executions = new StageExecutionManager(db);
    const orchestration = new OrchestrationManager(db, executions, { maxTransitions: 13, maxRuntimeMs: 10_000, maxConsecutiveFailures: 1, pollIntervalMs: 5 });
    const item = await orchestration.start(job.id, "final_approval", "final-run", true);
    db.prepare("UPDATE operator_orchestrations SET transitions=13 WHERE id=?").run(item.id);
    decideCurrentApproval(db, job.id, "approved", "boundary fixture", "final-approval", "final-run", createTestOperator(db));
    await assert.rejects(() => orchestration.resume(job.id, item.id), /transition limit/i);
    assert.equal((db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(job.id) as { status: string; current_stage: string }).current_stage, "final_approval");
    assert.equal(orchestration.get(item.id)?.transitions, 13);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM events WHERE job_id=? AND type='pipeline_completed'").get(job.id) as { n: number }).n, 0);
  } finally { db.close(); }
});
