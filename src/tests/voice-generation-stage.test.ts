// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { runScriptGenerationStage } from "../core/run-script-generation-stage.js";
import { runVoiceGenerationStage } from "../core/run-voice-generation-stage.js";
import { advancePipelineStage, assertVoiceGenerationOutput, decideCurrentApproval } from "../db/stages.js";
import { VoiceGenerationOutputSchema } from "../core/voice-generation-output.js";
import { loadVoiceGenerationConfig } from "../core/voice-generation-config.js";
import { parseKokoroProtocol } from "../core/tts-provider.js";
import { runVoiceQaStage } from "../core/run-voice-qa-stage.js";
import { initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { StageExecutionManager, createStageExecutionRegistry } from "../operator/api/stage-execution.js";
import { runAssetPlanningStage } from "../core/run-asset-planning-stage.js";
import { sha256 } from "../core/canonical-json.js";
import { resolveArtifactStoragePath } from "../core/artifact-storage.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { operatorAssetPlanningLedgerSnapshot } from "../db/operator-execution-llm-ledger.js";

function wavFile(filePath: string): void {
    const rate = 24_000, samples = rate * 8, data = Buffer.alloc(samples * 2);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8);
    header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write("data", 36); header.writeUInt32LE(data.length, 40); fs.writeFileSync(filePath, Buffer.concat([header, data]));
}

async function preparedVoiceJob() {
    const db = researchValidationFixture();
    const { createTestOperator } = await import("./helpers/operator-auth.js");
    const operator = createTestOperator(db);
    await runResearchValidationStage(db, "job");
    const draft = { hook: { id: "hook", text: "Watch this clever trick.", purpose: "hook", supportingClaimIds: [] }, body: [{ id: "body", text: "QR codes can recover data when part of the code is dirty or damaged.", purpose: "explanation", supportingClaimIds: ["claim"] }, { id: "body2", text: "This capability helps preserve the information.", purpose: "payoff", supportingClaimIds: ["claim"] }], closing: { id: "closing", text: "The clever part.", purpose: "closing", supportingClaimIds: [] } };
    const generated = await runScriptGenerationStage(db, "job", { generate: async () => ({ provider: "fake", model: "test", generationTokensPerSecond: null, draft }), review: async () => ({ classification: "supported", reasoning: "ok" }) });
    assert.equal(generated.status, "completed");
    decideCurrentApproval(db, "job", "approved", undefined, undefined, undefined, operator);
    advancePipelineStage(db, "job");
    return db;
}

async function preparedIsolatedArtifactJob() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-voice-artifacts-"));
    const previousRoot = process.env.HARNESS_ARTIFACT_ROOT;
    process.env.HARNESS_ARTIFACT_ROOT = root;
    try {
        const db = await preparedVoiceJob();
        return { db, root, cleanup() { db.close(); if (previousRoot === undefined) delete process.env.HARNESS_ARTIFACT_ROOT; else process.env.HARNESS_ARTIFACT_ROOT = previousRoot; fs.rmSync(root, { recursive: true, force: true }); } };
    } catch (error) {
        if (previousRoot === undefined) delete process.env.HARNESS_ARTIFACT_ROOT; else process.env.HARNESS_ARTIFACT_ROOT = previousRoot;
        fs.rmSync(root, { recursive: true, force: true });
        throw error;
    }
}

test("voice generation uses the exact approved narration and persists a validated artifact", async () => {
    const {db,root,cleanup} = await preparedIsolatedArtifactJob();
    try {
        let received = "";
        const result = await runVoiceGenerationStage(db, "job", {
            provider: { name: "kokoro", synthesize: async ({ text, outputPath }) => { received = text; wavFile(outputPath); return { packageVersion: "test", sampleRateHz: 24_000 }; } },
        });
        assert.equal(result.status, "completed");
        const persistedAudioPath = resolveArtifactStoragePath(result.output.audio.path);
        assert.ok(persistedAudioPath.startsWith(path.resolve(root) + path.sep));
        assert.ok(fs.existsSync(persistedAudioPath));
        const output = result.output;
        assert.equal(received, output ? JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as any).output_json).content.fullNarration : "");
        assert.doesNotThrow(() => VoiceGenerationOutputSchema.parse(output));
        assert.equal((db.prepare("SELECT COUNT(*) n FROM artifacts WHERE job_id='job' AND stage='voice_generation' AND kind='narration_audio'").get() as any).n, 1);
        assert.equal(result.job?.current_stage, "voice_qa");
    } finally { cleanup(); }
});

test("voice generation config has replaceable local defaults and validates speed", () => {
    const config = loadVoiceGenerationConfig({ KOKORO_SPEED: "bad" } as any);
    assert.equal(config.provider, "kokoro"); assert.equal(config.voice, "af_heart"); assert.equal(config.languageCode, "a"); assert.equal(config.speed, 1); assert.equal(config.expectedSampleRateHz, 24000); assert.equal(config.format, "wav");
});

test("voice generation refuses a non-approved bound script approval before invoking TTS", async () => {
    const db = await preparedVoiceJob();
    try {
        let calls = 0;
        db.prepare("UPDATE approvals SET status='pending' WHERE stage='script_approval'").run();
        const pending = await runVoiceGenerationStage(db, "job", { provider: { name: "kokoro", synthesize: async () => { calls++; throw new Error("must not synthesize"); } } });
        assert.equal(pending.status, "failed");
        assert.match(pending.error, /not approved|pending/i);
        assert.equal(calls, 0);
    } finally { db.close(); }
});

test("Kokoro protocol parser accepts the strict result line amid noisy stdout", () => {
    const result = parseKokoroProtocol("torch warning\n{\"status\":\"wrong\"}\nHARNESS_TTS_RESULT={\"status\":\"ok\",\"packageVersion\":\"0.9.4\"}", "warning");
    assert.equal(result.status, "ok");
    assert.equal(result.packageVersion, "0.9.4");
});

test("Kokoro protocol parser fails closed for missing, malformed, or unsuccessful results", () => {
    assert.throws(() => parseKokoroProtocol("noise"), /no valid protocol/i);
    assert.throws(() => parseKokoroProtocol("HARNESS_TTS_RESULT={bad}"), /malformed protocol/i);
    assert.throws(() => parseKokoroProtocol("HARNESS_TTS_RESULT={\"status\":\"error\"}"), /synthesis failure/i);
});

test("voice QA transcribes the approved reference and advances only after deterministic gates pass", async () => {
    const {db,root,cleanup} = await preparedIsolatedArtifactJob();
    try {
        const voice = await runVoiceGenerationStage(db, "job", { provider: { name: "kokoro", synthesize: async ({ text, outputPath }) => { wavFile(outputPath); return { packageVersion: "test", sampleRateHz: 24_000 }; } } });
        assert.equal(voice.status, "completed");
        const reference = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as any).output_json).content.fullNarration;
        let audioSeen = "";
        const result = await runVoiceQaStage(db, "job", { provider: { name: "whisper.cpp", transcribe: async ({ audioPath }) => { audioSeen = audioPath; return { provider: "whisper.cpp", model: "test-model", transcript: reference }; } } });
        assert.equal(result.status, "completed");
        assert.ok(audioSeen.endsWith("narration.wav"));
        assert.equal(result.output.gate.passed, true);
        assert.equal((db.prepare("SELECT COUNT(*) n FROM artifacts WHERE job_id='job' AND stage='voice_qa' AND kind='voice_transcript'").get() as any).n, 1);
        const transcript = db.prepare("SELECT path FROM artifacts WHERE job_id='job' AND stage='voice_qa' AND kind='voice_transcript'").get() as {path:string};
        const transcriptPath = resolveArtifactStoragePath(transcript.path);
        assert.ok(transcriptPath.startsWith(path.resolve(root) + path.sep));
        assert.ok(fs.existsSync(transcriptPath));
        assert.equal(result.job?.current_stage, "asset_planning");
    } finally { cleanup(); }
});

test("operator voice QA adapter reuses real QA persistence without advancing the pipeline", async () => {
    const {db,cleanup} = await preparedIsolatedArtifactJob();
    initializeOperatorExecutionSchema(db);
    try {
        const voice = await runVoiceGenerationStage(db, "job", { provider: { name: "kokoro", synthesize: async ({ outputPath }) => { wavFile(outputPath); return { packageVersion: "test", sampleRateHz: 24_000 }; } } });
        assert.equal(voice.status, "completed");
        const stage = db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='voice_qa' AND status='running'").get() as {id:string};
        const reference = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as any).output_json).content.fullNarration;
        const manager = new StageExecutionManager(db, { voice_qa: { stage:"voice_qa", operation:"test", provider:null, costWarning:null, preflight:async()=>({ready:true,diagnostics:[],provider:null,costWarning:null,operation:"test"}), execute:async({db,jobId})=>runVoiceQaStage(db,jobId,{provider:{name:"whisper.cpp",transcribe:async()=>({provider:"whisper.cpp",model:"test",transcript:reference})}}) as any } });
        const execution = await manager.start("job","voice_qa",stage.id);
        for(let i=0;i<100;i++){const current=db.prepare("SELECT status FROM operator_executions WHERE id=?").get(execution.id) as any;if(current.status==="succeeded"||current.status==="failed")break;await new Promise(resolve=>setTimeout(resolve,10));}
        const current=db.prepare("SELECT status,result_json FROM operator_executions WHERE id=?").get(execution.id) as any;
        assert.equal(current.status,"succeeded");
        assert.equal(JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(stage.id) as any).output_json).gate.passed,true);
        assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"voice_qa");
        assert.equal((db.prepare("SELECT COUNT(*) n FROM artifacts WHERE job_id='job' AND stage='voice_qa'").get() as any).n,1);
        assert.equal(JSON.parse(current.result_json).outputVersion,1);
    } finally { cleanup(); }
});

test("operator voice-generation adapter persists the approved narration without advancing", async () => {
    const {db,cleanup} = await preparedIsolatedArtifactJob();
    initializeOperatorExecutionSchema(db);
    try {
        const stage = db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='voice_generation' AND status='running'").get() as {id:string};
        const registry = createStageExecutionRegistry({ voice: { provider: { name:"kokoro", synthesize:async ({outputPath}:any) => { wavFile(outputPath); return {packageVersion:"fixture",sampleRateHz:24_000}; } } } });
        const manager = new StageExecutionManager(db, registry);
        const preflight = await manager.preflight("job", "voice_generation", stage.id);
        assert.equal(preflight.ready, true, preflight.diagnostics.join("; "));
        const execution = await manager.start("job", "voice_generation", stage.id);
        for (let i=0;i<200;i++) { const row=db.prepare("SELECT status FROM operator_executions WHERE id=?").get(execution.id) as any; if(row.status==="succeeded"||row.status==="failed")break; await new Promise(resolve=>setTimeout(resolve,10)); }
        assert.equal((db.prepare("SELECT status FROM operator_executions WHERE id=?").get(execution.id) as any).status,"succeeded");
        const output=assertVoiceGenerationOutput(db,"job",{id:stage.id,output_json:(db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(stage.id) as any).output_json});
        assert.equal(output.bindings.scriptGenerationStageRunId,(db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='script_generation' AND status='completed'").get() as any).id);
        assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"voice_generation");
        assert.equal((db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id='job' AND stage='voice_qa'").get() as any).n,0);
    } finally { cleanup(); }
});

test("operator asset acquisition adapter persists real local artifacts without advancing", async () => {
    const {db,root,cleanup} = await preparedIsolatedArtifactJob();
    initializeOperatorExecutionSchema(db);
    try {
        const voice = await runVoiceGenerationStage(db, "job", { provider: { name: "kokoro", synthesize: async ({ outputPath }) => { wavFile(outputPath); return { packageVersion: "test", sampleRateHz: 24_000 }; } } });
        assert.equal(voice.status, "completed");
        const reference = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as any).output_json).content.fullNarration;
        const qa = await runVoiceQaStage(db, "job", { provider: { name: "whisper.cpp", transcribe: async () => ({ provider: "whisper.cpp", model: "test", transcript: reference }) } });
        assert.equal(qa.status, "completed");
        const planRun = db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='asset_planning' AND status='running'").get() as {id:string};
        const manager = new StageExecutionManager(db, createStageExecutionRegistry({ assetPlanning: { generate: async input => ({ scenes: input.sections.map((section, index) => ({
            sectionIds: [section.id], purpose: `scene ${index + 1}`, visual: { type: "motion_graphic", description: "A simple QR pattern", composition: "Centered", motion: "none" }, onScreenText: [], acquisition: { query: "", fallbackStrategy: "local graphic" },
        })) }) }, llmHealth: async () => ({ expectedModel: "fixture", expectedModelLoaded: true }) }));
        const planningPreflight = await manager.preflight("job", "asset_planning", planRun.id);
        assert.equal(planningPreflight.ready, true, planningPreflight.diagnostics.join("; "));
        const plan = await manager.start("job", "asset_planning", planRun.id);
        for (let i = 0; i < 200; i++) { const row = db.prepare("SELECT status FROM operator_executions WHERE id=?").get(plan.id) as any; if (row.status === "succeeded" || row.status === "failed") break; await new Promise(resolve => setTimeout(resolve, 10)); }
        assert.equal((db.prepare("SELECT status FROM operator_executions WHERE id=?").get(plan.id) as any).status, "succeeded");
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(planRun.id) as any).status, "running");
        assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage, "asset_planning");
        assert.ok(JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(planRun.id) as any).output_json).bindings.voiceQaStageRunId);
        advancePipelineStage(db, "job");
        const stage = db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='asset_acquisition' AND status='running'").get() as { id: string };
        const preflight = await manager.preflight("job", "asset_acquisition", stage.id);
        assert.equal(preflight.ready, true, preflight.diagnostics.join("; "));
        const execution = await manager.start("job", "asset_acquisition", stage.id);
        for (let i = 0; i < 200; i++) { const row = db.prepare("SELECT status FROM operator_executions WHERE id=?").get(execution.id) as any; if (row.status === "succeeded" || row.status === "failed") break; await new Promise(resolve => setTimeout(resolve, 10)); }
        const acquisitionExecution = db.prepare("SELECT status,error FROM operator_executions WHERE id=?").get(execution.id) as { status: string; error: string | null };
        assert.equal(acquisitionExecution.status, "succeeded", acquisitionExecution.error ?? "asset acquisition execution did not succeed");
        const persisted = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(stage.id) as any).output_json);
        const planningRun = db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='asset_planning' AND status='completed'").get() as { id: string };
        assert.equal(persisted.bindings.assetPlanningStageRunId, planningRun.id);
        assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage, "asset_acquisition");
        const artifacts = (db.prepare("SELECT id,path,sha256,metadata_json FROM artifacts WHERE job_id='job' AND stage='asset_acquisition' ORDER BY id").all() as any[]).filter(artifact => JSON.parse(artifact.metadata_json).assetAcquisitionStageRunId === stage.id);
        assert.equal(artifacts.length, persisted.scenes.length + 1);
        for (const artifact of artifacts) {
            const relative = artifact.path.replace(/^data[\\/]artifacts[\\/]/u, "");
            const file = path.resolve(root, relative);
            assert.equal(sha256(fs.readFileSync(file)), artifact.sha256);
        }
    } finally { cleanup(); }
});

test("real Operator asset-planning adapter admits its mocked LLM inference to the bound durable ledger", async () => {
    const {db,cleanup} = await preparedIsolatedArtifactJob();
    initializeOperatorExecutionSchema(db);
    const originalFetch=globalThis.fetch;
    try {
        const voice=await runVoiceGenerationStage(db,"job",{provider:{name:"kokoro",synthesize:async({outputPath})=>{wavFile(outputPath);return{packageVersion:"test",sampleRateHz:24_000};}}});
        assert.equal(voice.status,"completed");
        const reference=JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as any).output_json).content.fullNarration;
        const qa=await runVoiceQaStage(db,"job",{provider:{name:"whisper.cpp",transcribe:async()=>({provider:"whisper.cpp",model:"test",transcript:reference})}});
        assert.equal(qa.status,"completed");
        const stage=db.prepare("SELECT id FROM stage_runs WHERE job_id='job' AND stage='asset_planning' AND status='running'").get() as {id:string};
        let executionId="",posts=0;
        globalThis.fetch=async(url,init)=>{
            if(String(url).endsWith("/v1/models"))return new Response(JSON.stringify({data:[{id:loadLlmRuntimeConfig().modelAlias}]}),{status:200});
            executionId=(db.prepare("SELECT id FROM operator_executions WHERE stage_run_id=?").get(stage.id) as {id:string}).id;
            const admitted=db.prepare("SELECT COUNT(*) n FROM operator_execution_llm_requests WHERE execution_id=? AND status='admitted'").get(executionId) as {n:number};
            assert.equal(admitted.n,posts+1,"request admission must be durable before inference transport");
            posts++;
            const request=JSON.parse(String(init?.body));
            const prompt=JSON.parse(request.messages[1].content);
            const scenes=prompt.immutableSections.map((section:any)=>({sectionIds:[section.id],purpose:"visual explanation",visual:{type:"motion_graphic",description:"Abstract educational diagram",composition:"Centered vertical composition",motion:"fade_in"},onScreenText:[],acquisition:{query:"",fallbackStrategy:"local typography"}}));
            return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({scenes})}}]}),{status:200});
        };
        const manager=new StageExecutionManager(db,createStageExecutionRegistry({llmHealth:async()=>({expectedModel:loadLlmRuntimeConfig().modelAlias,expectedModelLoaded:true})}));
        const preflight=await manager.preflight("job","asset_planning",stage.id);
        assert.equal(preflight.ready,true,preflight.diagnostics.join("; "));
        const execution=await manager.start("job","asset_planning",stage.id); executionId=execution.id;
        for(let i=0;i<200;i++){const row=db.prepare("SELECT status FROM operator_executions WHERE id=?").get(execution.id) as any;if(row.status==="succeeded"||row.status==="failed")break;await new Promise(resolve=>setTimeout(resolve,10));}
        assert.equal((db.prepare("SELECT status FROM operator_executions WHERE id=?").get(execution.id) as any).status,"succeeded");
        assert.equal(posts,1);
        const ledger=operatorAssetPlanningLedgerSnapshot(db,stage.id)!;
        assert.equal(ledger.jobId,"job");assert.equal(ledger.executionId,execution.id);assert.equal(ledger.requestLimit,16);
        assert.equal(ledger.admitted,1);assert.equal(ledger.succeeded,1);assert.equal(ledger.unresolved,0);
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(stage.id) as any).status,"running");
        assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as any).current_stage,"asset_planning");
        const output=JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(stage.id) as any).output_json);
        assert.equal(output.scenes.map((scene:any)=>scene.narration.text).join(" "),reference);
    } finally {globalThis.fetch=originalFetch;cleanup();}
});
