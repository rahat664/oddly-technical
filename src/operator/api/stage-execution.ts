import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { PipelineStageSchema, type PipelineStage } from "../../core/pipeline-stage.js";
import { AssetPlanningOutputSchema } from "../../core/asset-planning-output.js";
import { assertVoiceGenerationOutput, failCurrentStage } from "../../db/stages.js";
import { getJobById } from "../../db/jobs.js";
import { runAssetAcquisitionStage, assertAssetAcquisitionOutput } from "../../core/run-asset-acquisition-stage.js";
import { runRenderStage, assertRenderOutput } from "../../core/run-render-stage.js";
import { runRenderQaStage, type RenderQaDependencies } from "../../core/run-render-qa-stage.js";
import { runVoiceQaStage, type VoiceQaDependencies } from "../../core/run-voice-qa-stage.js";
import { assertAssetPlanningOutput } from "../../db/stages.js";
import { loadAssetAcquisitionConfig } from "../../core/asset-acquisition-config.js";
import { loadRenderPolicy } from "../../core/render-policy.js";
import { loadVoiceQaConfig } from "../../core/voice-qa-config.js";
import { runWithoutPipelineAdvance } from "../../core/stage-execution-context.js";
import { withOperatorLlmAdmissionContext } from "../../core/operator-llm-admission-context.js";
import { evaluateCurrentTopic } from "../../core/evaluate-topic.js";
import { runResearchStage } from "../../core/run-research-stage.js";
import type { DiscoveryDependencies } from "../../core/discover-research.js";
import { loadDiscoveryConfig } from "../../core/research-discovery-config.js";
import { configuredDiscoveryProvider } from "../../providers/research-discovery.js";
import type { DiscoveryProvider } from "../../providers/research-discovery.js";
import { runResearchValidationStage } from "../../core/run-research-validation-stage.js";
import { runScriptGenerationStage, type ScriptGenerationDependencies } from "../../core/run-script-generation-stage.js";
import { runVoiceGenerationStage, type VoiceGenerationDependencies } from "../../core/run-voice-generation-stage.js";
import { runAssetPlanningStage, type AssetPlanningDependencies } from "../../core/run-asset-planning-stage.js";
import { assertResearchStageOutput, assertResearchValidationOutput, assertScriptGenerationOutput, parseStageParentBinding } from "../../db/stages.js";
import { assertVoiceQaOutputForStage } from "../../core/run-voice-qa-stage.js";
import { loadVoiceGenerationConfig } from "../../core/voice-generation-config.js";
import { loadAssetPlanningConfig } from "../../core/asset-planning-config.js";
import { loadLlmRuntimeConfig } from "../../providers/llm/runtime-config.js";
import { getLlmModelInfo } from "../../providers/llm/client.js";
import { hasOperatorExecutionLlmLedgerSchema, hasOperatorExecutionSchema } from "../../db/operator-execution-schema.js";
import { createOperatorAssetPlanningLedger, OperatorAssetPlanningLlmLedger } from "../../db/operator-execution-llm-ledger.js";

export const EXECUTION_STATUSES = ["queued", "executing", "succeeded", "failed", "interrupted"] as const;
export type ExecutionStatus = typeof EXECUTION_STATUSES[number];
export type ExecutablePipelineStage = "topic_evaluation" | "research" | "research_validation" | "script_generation" | "voice_generation" | "voice_qa" | "asset_planning" | "asset_acquisition" | "render" | "render_qa";

export type StageExecutionContext = { db: Database.Database; jobId: string; stage: ExecutablePipelineStage; stageRunId: string; executionId?: string };
export type StageExecutionPreflight = { ready: boolean; diagnostics: string[]; provider: string | null; costWarning: string | null; operation: string; adapterSupported?: boolean; stageRunValid?: boolean | null; upstreamDataAvailable?: boolean | null; artifactsAvailable?: boolean | null; inputReady?: boolean; providerConfigured?: boolean | null; providerHealthy?: boolean | null; providerCheckedAt?: string | null; discoveryProviderConfigured?: boolean | null; discoveryProviderHealthy?: boolean | null; discoveryProviderCheckedAt?: string | null };
export type StageExecutionResult = { status: string; output?: unknown; error?: string; stopReason?: string };
export interface StageExecutionAdapter {
  readonly stage: ExecutablePipelineStage;
  readonly operation: string;
  readonly provider: string | null;
  readonly costWarning: string | null;
  preflight(context: StageExecutionContext): Promise<StageExecutionPreflight>;
  execute(context: StageExecutionContext): Promise<StageExecutionResult>;
}

const failedPreflight = (adapter: Pick<StageExecutionAdapter,"operation"|"provider"|"costWarning">, diagnostics: string[]): StageExecutionPreflight => ({ ready: diagnostics.length === 0, inputReady: diagnostics.length === 0, adapterSupported:true, stageRunValid:null, upstreamDataAvailable:null, artifactsAvailable:null, diagnostics, provider: adapter.provider, costWarning: adapter.costWarning, operation: adapter.operation });
function activeRun(context: StageExecutionContext): { id: string; rowid: number; output_json: string | null } {
  const job = getJobById(context.db, context.jobId);
  if (!job) throw new Error("Job not found");
  if (job.status !== "running" || job.current_stage !== context.stage) throw new Error("Job is not running at the requested current stage");
  const runs = context.db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage=? AND status='running'").all(context.jobId, context.stage) as { id:string; rowid:number; output_json:string|null }[];
  if (runs.length !== 1 || runs[0]!.id !== context.stageRunId) throw new Error("Stage run is not the exact active run");
  if (runs[0]!.output_json !== null) throw new Error("Stage already contains persisted output");
  return runs[0]!;
}
function one<T>(db: Database.Database, sql: string, ...params: unknown[]): T | undefined { return db.prepare(sql).get(...params) as T | undefined; }

type AdapterServices = {
  evaluateTopic?: typeof evaluateCurrentTopic extends (...args: any[]) => Promise<infer R> ? (topic: string) => Promise<R> : never;
  research?: DiscoveryDependencies;
  script?: ScriptGenerationDependencies;
  voice?: VoiceGenerationDependencies;
  assetPlanning?: AssetPlanningDependencies;
  voiceQa?: VoiceQaDependencies;
  renderQa?: RenderQaDependencies;
  llmHealth?: () => Promise<{ expectedModel: string; expectedModelLoaded: boolean }>;
  discoveryHealth?: () => Promise<{ configured: boolean; healthy: boolean; diagnostic?: string }>;
  discoveryProviderFactory?: (config: ReturnType<typeof loadDiscoveryConfig>) => DiscoveryProvider;
};
type ProviderCheck = { configured: boolean; healthy: boolean | null; checkedAt: string | null; diagnostic?: string };
let cachedLlmCheck: { expires: number; value: ProviderCheck } | undefined;
let cachedDiscoveryCheck: { expires: number; value: ProviderCheck } | undefined;
async function checkLlmProvider(check: () => Promise<{ expectedModel: string; expectedModelLoaded: boolean }> = getLlmModelInfo): Promise<ProviderCheck> {
  if (cachedLlmCheck && cachedLlmCheck.expires > Date.now() && check === getLlmModelInfo) return cachedLlmCheck.value;
  try {
    const info = await check();
    const value: ProviderCheck = { configured: true, healthy: info.expectedModelLoaded, checkedAt: new Date().toISOString(), ...(!info.expectedModelLoaded ? { diagnostic: safeError(`Configured model '${info.expectedModel}' is not loaded in the local LLM server`) } : {}) };
    if (check === getLlmModelInfo) cachedLlmCheck = { expires: Date.now() + 15_000, value };
    return value;
  } catch (error) {
    const value: ProviderCheck = { configured: true, healthy: false, checkedAt: new Date().toISOString(), diagnostic: safeError(error instanceof Error ? error.message : "Configured local LLM provider is unavailable") };
    if (check === getLlmModelInfo) cachedLlmCheck = { expires: Date.now() + 15_000, value };
    return value;
  }
}
async function checkDiscoveryProvider(check?: AdapterServices["discoveryHealth"], providerFactory: AdapterServices["discoveryProviderFactory"] = configuredDiscoveryProvider): Promise<ProviderCheck> {
  const cacheable = !check && providerFactory === configuredDiscoveryProvider;
  if (cachedDiscoveryCheck && cachedDiscoveryCheck.expires > Date.now() && cacheable) return cachedDiscoveryCheck.value;
  let value: ProviderCheck;
  try {
    const result = check ? await check() : await (async () => {
      const config = loadDiscoveryConfig();
      if (config.provider.kind === "none") return { configured: false, healthy: false, diagnostic: "Research discovery provider is not configured" };
      const provider = providerFactory(config);
      // One bounded request verifies transport and response schema. It does not persist research.
      // A hard-coded short deadline turned ordinary local SearXNG latency into verification_interrupted.
      await provider.search("QR code error correction", { limit: 1, signal: AbortSignal.timeout(config.provider_timeout_ms) });
      return { configured: true, healthy: true };
    })();
    value = { ...result, checkedAt: new Date().toISOString() };
  } catch (error) {
    value = { configured: true, healthy: false, checkedAt: new Date().toISOString(), diagnostic: safeError(error instanceof Error ? error.message : "Configured research discovery provider is unavailable") };
  }
    if (cacheable) cachedDiscoveryCheck = { expires: Date.now() + 15_000, value };
  return value;
}
function providerPreflight(adapter: Pick<StageExecutionAdapter,"operation"|"provider"|"costWarning">, diagnostics: string[], check?: ProviderCheck): StageExecutionPreflight {
  return { ...failedPreflight(adapter, diagnostics), ...(check ? { providerConfigured: check.configured, providerHealthy: check.healthy, providerCheckedAt: check.checkedAt } : {}) };
}
function latestCompleted(db: Database.Database, jobId: string, stage: string, beforeRowid: number) {
  return one<{id:string;rowid:number;output_json:string|null;input_json:string|null}>(db, "SELECT id,rowid,output_json,input_json FROM stage_runs WHERE job_id=? AND stage=? AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1", jobId, stage, beforeRowid);
}

export function createStageExecutionRegistry(services: AdapterServices = {}): Readonly<Record<ExecutablePipelineStage, StageExecutionAdapter>> {
const llm = services.llmHealth ?? getLlmModelInfo;
const topicAdapter: StageExecutionAdapter = {
  stage:"topic_evaluation", operation:"Evaluate the job's persisted topic using the configured editorial scoring workflow; topic approval remains separate.", provider:"Configured local LLM", costWarning:"Uses the configured local model; no paid-provider fallback is permitted.",
  async preflight(context) { const diagnostics:string[]=[]; let check:ProviderCheck|undefined; try { const stage=activeRun(context); const job=getJobById(context.db,context.jobId); if(!job?.topic.trim() || job.topic.trim().length<3) throw new Error("Persisted job topic is missing or too short"); loadLlmRuntimeConfig(); if(stage.output_json!==null)throw new Error("Topic evaluation output already exists"); } catch(e){diagnostics.push(e instanceof Error?e.message:"Topic evaluation prerequisites are invalid");} check=await checkLlmProvider(llm); if(!check.healthy)diagnostics.push(check.diagnostic??"Configured local LLM model is unavailable"); return providerPreflight(this,diagnostics,check); },
  async execute({db,jobId,stageRunId}) { await evaluateCurrentTopic(db,jobId, services.evaluateTopic ? () => services.evaluateTopic!(getJobById(db,jobId)!.topic) : undefined); const raw=one<{output_json:string|null}>(db,"SELECT output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='topic_evaluation'",stageRunId,jobId)?.output_json; if(!raw)throw new Error("Topic evaluator returned without persisting its output"); return {status:"completed",output:JSON.parse(raw)}; },
};
const researchAdapter: StageExecutionAdapter = {
  stage:"research", operation:"Run bounded discovery, source capture, evidence extraction, and verification using persisted job/rework context.", provider:"Configured discovery provider + local LLM", costWarning:"Uses configured network discovery and local model within research-discovery.yaml request/source limits.",
  async preflight(context) { const diagnostics:string[]=[]; let check:ProviderCheck|undefined; try { activeRun(context); const job=getJobById(context.db,context.jobId); if(!job?.topic.trim())throw new Error("Persisted job topic is missing"); const config=loadDiscoveryConfig(); if(config.provider.kind==="none")throw new Error("Research discovery provider is not configured"); configuredDiscoveryProvider(config); loadLlmRuntimeConfig(); } catch(e){diagnostics.push(e instanceof Error?e.message:"Research prerequisites are invalid");} check=await checkLlmProvider(llm); if(!check.healthy)diagnostics.push(check.diagnostic??"Configured local LLM model is unavailable"); const discovery=await checkDiscoveryProvider(services.discoveryHealth,services.discoveryProviderFactory); if(!discovery.configured||!discovery.healthy)diagnostics.push(discovery.diagnostic??"Configured research discovery provider is unavailable"); const result=providerPreflight(this,diagnostics,check); return {...result,discoveryProviderConfigured:discovery.configured,discoveryProviderHealthy:discovery.healthy,discoveryProviderCheckedAt:discovery.checkedAt}; },
  async execute({db,jobId}) { return await runResearchStage(db,jobId,services.research) as StageExecutionResult; },
};
const researchValidationAdapter: StageExecutionAdapter = {
  stage:"research_validation", operation:"Validate the exact bound completed research handoff, source provenance, and evidence using the canonical validation service.", provider:null, costWarning:null,
  async preflight(context) { const diagnostics:string[]=[]; try { const stage=activeRun(context); const explicit=parseStageParentBinding((one<{input_json:string|null}>(context.db,"SELECT input_json FROM stage_runs WHERE id=?",stage.id))?.input_json??null)?.parentResearchStageRunId; const source=explicit?one<{id:string;rowid:number;output_json:string|null}>(context.db,"SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research' AND status='completed'",explicit,context.jobId):latestCompleted(context.db,context.jobId,"research",stage.rowid); if(!source||source.rowid>=stage.rowid)throw new Error("Completed bound research stage run is missing or does not precede validation"); assertResearchStageOutput(context.db,context.jobId,source.output_json); } catch(e){diagnostics.push(e instanceof Error?e.message:"Research validation prerequisites are invalid");} return failedPreflight(this,diagnostics); },
  async execute({db,jobId}) { return await runResearchValidationStage(db,jobId) as StageExecutionResult; },
};
const scriptAdapter: StageExecutionAdapter = {
  stage:"script_generation", operation:"Generate and validate a canonical grounded script from the exact completed research-validation output, with advisory hook and retention diagnostics.", provider:"Configured local LLM", costWarning:"Uses the configured local model; human script approval remains required.",
  async preflight(context) { const diagnostics:string[]=[]; let check:ProviderCheck|undefined; try { const stage=activeRun(context); const explicit=parseStageParentBinding(one<{input_json:string|null}>(context.db,"SELECT input_json FROM stage_runs WHERE id=?",stage.id)?.input_json??null)?.parentResearchValidationStageRunId; const source=explicit?one<{id:string;rowid:number;output_json:string|null}>(context.db,"SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'",explicit,context.jobId):latestCompleted(context.db,context.jobId,"research_validation",stage.rowid); if(!source||source.rowid>=stage.rowid)throw new Error("Completed bound research_validation output is missing"); assertResearchValidationOutput(context.db,context.jobId,source.output_json,source.id); loadLlmRuntimeConfig(); } catch(e){diagnostics.push(e instanceof Error?e.message:"Script generation prerequisites are invalid");} check=await checkLlmProvider(llm); if(!check.healthy)diagnostics.push(check.diagnostic??"Configured local LLM model is unavailable"); return providerPreflight(this,diagnostics,check); },
  async execute({db,jobId}) { return await runScriptGenerationStage(db,jobId,services.script) as StageExecutionResult; },
};
const voiceAdapter: StageExecutionAdapter = {
  stage:"voice_generation", operation:"Synthesize the exact narration from the approved script using configured Kokoro and validate/register the WAV artifact.", provider:"Configured local Kokoro TTS", costWarning:null,
  async preflight(context) { const diagnostics:string[]=[]; try { const stage=activeRun(context); const approvalStage=latestCompleted(context.db,context.jobId,"script_approval",stage.rowid); if(!approvalStage)throw new Error("Completed script_approval stage run is missing"); const approval=one<{id:string;status:string;stage_run_id:string}>(context.db,"SELECT id,status,stage_run_id FROM approvals WHERE job_id=? AND stage='script_approval' AND stage_run_id=?",context.jobId,approvalStage.id); if(!approval||approval.stage_run_id!==approvalStage.id||approval.status!=="approved")throw new Error("Exact preceding script approval is not approved"); const script=latestCompleted(context.db,context.jobId,"script_generation",approvalStage.rowid); if(!script)throw new Error("Completed approved script output is missing"); assertScriptGenerationOutput(context.db,context.jobId,script.output_json,script.id); const config=loadVoiceGenerationConfig(); if(!fs.existsSync(config.pythonPath))diagnostics.push("Configured Kokoro Python environment is unavailable; no external TTS fallback will be used"); if(!fs.existsSync(config.bridgePath))diagnostics.push("Configured Kokoro bridge script is unavailable"); } catch(e){diagnostics.push(e instanceof Error?e.message:"Voice generation prerequisites are invalid");} return failedPreflight(this,diagnostics); },
  async execute({db,jobId}) { return await runVoiceGenerationStage(db,jobId,services.voice) as StageExecutionResult; },
};
const assetPlanningAdapter: StageExecutionAdapter = {
  stage:"asset_planning", operation:"Plan visuals and scene timings from exact approved script and successful voice-QA lineage.", provider:"Configured local LLM", costWarning:"Uses the configured local model; narration remains immutable and authoritative.",
  async preflight(context) { const diagnostics:string[]=[]; let check:ProviderCheck|undefined; try { const stage=activeRun(context); const qa=latestCompleted(context.db,context.jobId,"voice_qa",stage.rowid); if(!qa)throw new Error("Completed voice_qa stage run is missing"); const qaOutput=assertVoiceQaOutputForStage(context.db,context.jobId,qa); const voice=one<{id:string;rowid:number;output_json:string|null}>(context.db,"SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'",qaOutput.bindings.voiceGenerationStageRunId,context.jobId); if(!voice)throw new Error("Voice QA bound voice-generation run is missing"); const voiceOutput=assertVoiceGenerationOutput(context.db,context.jobId,voice,voice.output_json?JSON.parse(voice.output_json):undefined); const script=one<{id:string;output_json:string|null}>(context.db,"SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation' AND status='completed'",voiceOutput.bindings.scriptGenerationStageRunId,context.jobId); if(!script)throw new Error("Approved script lineage is missing"); assertScriptGenerationOutput(context.db,context.jobId,script.output_json,script.id); loadAssetPlanningConfig(); loadLlmRuntimeConfig(); } catch(e){diagnostics.push(e instanceof Error?e.message:"Asset planning prerequisites are invalid");} check=await checkLlmProvider(llm); if(!check.healthy)diagnostics.push(check.diagnostic??"Configured local LLM model is unavailable"); return providerPreflight(this,diagnostics,check); },
  async execute({db,jobId}) { return await runAssetPlanningStage(db,jobId,services.assetPlanning) as StageExecutionResult; },
};

const voiceQaAdapter: StageExecutionAdapter = {
  stage: "voice_qa", operation: "Transcribe the bound approved narration audio and persist deterministic voice QA evidence.",
  provider: "Configured whisper.cpp executable and model", costWarning: null,
  async preflight(context) {
    const diagnostics: string[] = [];
    try {
      const stage = activeRun(context);
      const source = one<{id:string;rowid:number;output_json:string|null}>(context.db, "SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='voice_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1", context.jobId, stage.rowid);
      if (!source) throw new Error("Completed voice_generation source run is missing");
      const voice = assertVoiceGenerationOutput(context.db, context.jobId, source, source.output_json ? JSON.parse(source.output_json) : undefined);
      const transcriptConfig = loadVoiceQaConfig();
      if (!fs.existsSync(transcriptConfig.whisperCliPath)) diagnostics.push("Configured Whisper executable is unavailable");
      if (!fs.existsSync(transcriptConfig.whisperModelPath)) diagnostics.push("Configured Whisper model is unavailable");
      if (!fs.existsSync(path.resolve(process.cwd(), voice.audio.path))) diagnostics.push("Bound narration WAV is unavailable");
    } catch (error) { diagnostics.push(error instanceof Error ? error.message : "Voice QA prerequisites are invalid"); }
    return failedPreflight(this, diagnostics);
  },
  async execute({db,jobId}) { return await runVoiceQaStage(db,jobId,services.voiceQa) as StageExecutionResult; },
};

const assetAcquisitionAdapter: StageExecutionAdapter = {
  stage: "asset_acquisition", operation: "Generate local scene specification files and a manifest from the persisted asset plan.",
  provider: null, costWarning: null,
  async preflight(context) {
    const diagnostics: string[] = [];
    try {
      const stage = activeRun(context);
      const source = one<{id:string;rowid:number;output_json:string|null}>(context.db, "SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='asset_planning' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1", context.jobId, stage.rowid);
      if (!source) throw new Error("Completed asset_planning source run is missing");
      assertAssetPlanningOutput(context.db, context.jobId, source);
      const plan = AssetPlanningOutputSchema.parse(source.output_json ? JSON.parse(source.output_json) : null);
      const unsupported = plan.scenes.filter(scene => scene.acquisition.strategy !== "local_graphic");
      if (unsupported.length) diagnostics.push(`Asset plan requires unsupported acquisition strategies: ${[...new Set(unsupported.map(scene=>scene.acquisition.strategy))].join(", ")}`);
      loadAssetAcquisitionConfig();
    } catch (error) { diagnostics.push(error instanceof Error ? error.message : "Asset acquisition prerequisites are invalid"); }
    return failedPreflight(this, diagnostics);
  },
  async execute({db,jobId}) { return await runAssetAcquisitionStage(db,jobId) as StageExecutionResult; },
};

const renderAdapter: StageExecutionAdapter = {
  stage: "render", operation: "Render the exact acquired local scene specs with the bound narration, configured encoder policy, and registered output artifacts.",
  provider: "Local FFmpeg; configured hardware encoder with policy fallback", costWarning: null,
  async preflight(context) {
    const diagnostics: string[] = [];
    try {
      const stage = activeRun(context);
      const acquisition = one<{id:string;rowid:number;output_json:string|null}>(context.db, "SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='asset_acquisition' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1", context.jobId, stage.rowid);
      if (!acquisition) throw new Error("Completed asset_acquisition source run is missing");
      const acquired = assertAssetAcquisitionOutput(context.db, context.jobId, acquisition);
      const plan = one<{id:string;output_json:string|null}>(context.db, "SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='asset_planning' AND status='completed'", acquired.bindings.assetPlanningStageRunId, context.jobId);
      if (!plan) throw new Error("Bound asset_planning source run is missing");
      assertAssetPlanningOutput(context.db, context.jobId, plan);
      const planOutput = AssetPlanningOutputSchema.parse(plan.output_json ? JSON.parse(plan.output_json) : null);
      const voice = one<{id:string;rowid:number;output_json:string|null}>(context.db, "SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'", planOutput.bindings.voiceGenerationStageRunId, context.jobId);
      if (!voice) throw new Error("Bound voice_generation source run is missing");
      assertVoiceGenerationOutput(context.db, context.jobId, voice, voice.output_json ? JSON.parse(voice.output_json) : undefined);
      loadRenderPolicy();
      if (!acquired.scenes.length) diagnostics.push("No acquired local scenes are available");
    } catch (error) { diagnostics.push(error instanceof Error ? error.message : "Render prerequisites are invalid"); }
    return failedPreflight(this, diagnostics);
  },
  async execute({db,jobId}) { return await runRenderStage(db,jobId) as StageExecutionResult; },
};

const renderQaAdapter: StageExecutionAdapter = {
  stage: "render_qa", operation: "Probe the encoded video, compare extracted frames, and persist deterministic render QA.",
  provider: "Local FFmpeg/ffprobe and image analysis", costWarning: null,
  async preflight(context) {
    const diagnostics: string[] = [];
    try {
      const stage = activeRun(context);
      const source = one<{id:string;rowid:number;output_json:string|null}>(context.db, "SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='render' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1", context.jobId, stage.rowid);
      if (!source) throw new Error("Completed render source run is missing");
      assertRenderOutput(context.db, context.jobId, source);
    } catch (error) { diagnostics.push(error instanceof Error ? error.message : "Render QA prerequisites are invalid"); }
    return failedPreflight(this, diagnostics);
  },
  async execute({db,jobId}) { return await runRenderQaStage(db,jobId,services.renderQa) as StageExecutionResult; },
};

return Object.freeze({ topic_evaluation:topicAdapter, research:researchAdapter, research_validation:researchValidationAdapter, script_generation:scriptAdapter, voice_generation:voiceAdapter, voice_qa:voiceQaAdapter, asset_planning:assetPlanningAdapter, asset_acquisition:assetAcquisitionAdapter, render:renderAdapter, render_qa:renderQaAdapter });
}
export const STAGE_EXECUTION_REGISTRY = createStageExecutionRegistry();
export const executableStages = Object.freeze(Object.values(STAGE_EXECUTION_REGISTRY).map(adapter => ({ stage: adapter.stage, adapterAvailable: true, operation: adapter.operation, provider: adapter.provider, costWarning: adapter.costWarning })));
export function isExecutableStage(stage: string): stage is ExecutablePipelineStage { return Object.prototype.hasOwnProperty.call(STAGE_EXECUTION_REGISTRY, stage); }

export type ExecutionRecord = { id:string; jobId:string; stageRunId:string; stage:string; status:ExecutionStatus; createdAt:string; startedAt:string|null; finishedAt:string|null; error:string|null; result:unknown };
function parseResult(raw: string|null): unknown { if (!raw) return null; try { return JSON.parse(raw); } catch { return null; } }
export function getExecution(db: Database.Database, id: string): ExecutionRecord|undefined { const row=db.prepare("SELECT id,job_id,stage_run_id,stage,status,created_at,started_at,finished_at,error,result_json FROM operator_executions WHERE id=?").get(id) as any; return row?{id:row.id,jobId:row.job_id,stageRunId:row.stage_run_id,stage:row.stage,status:row.status,createdAt:row.created_at,startedAt:row.started_at,finishedAt:row.finished_at,error:row.error,result:parseResult(row.result_json)}:undefined; }
export function listExecutions(db: Database.Database, jobId: string): ExecutionRecord[] { try { return (db.prepare("SELECT id,job_id,stage_run_id,stage,status,created_at,started_at,finished_at,error,result_json FROM operator_executions WHERE job_id=? ORDER BY created_at ASC,id ASC").all(jobId) as any[]).map(row=>({id:row.id,jobId:row.job_id,stageRunId:row.stage_run_id,stage:row.stage,status:row.status,createdAt:row.created_at,startedAt:row.started_at,finishedAt:row.finished_at,error:row.error,result:parseResult(row.result_json)})); } catch(error) { if(error instanceof Error&&/no such table/i.test(error.message))return []; throw error; } }
export function recoverInterruptedExecutions(db: Database.Database): void {
  const active=db.prepare("SELECT id,status,worker_pid FROM operator_executions WHERE status IN ('queued','executing')").all() as {id:string;status:ExecutionStatus;worker_pid:number|null}[];
  const interrupt=db.prepare("UPDATE operator_executions SET status='interrupted',finished_at=CURRENT_TIMESTAMP,error=COALESCE(error,'Execution interrupted; its owning process is no longer running') WHERE id=? AND status IN ('queued','executing')");
  for(const row of active){
    let alive=false;
    if(row.worker_pid!==null){try{process.kill(row.worker_pid,0);alive=true;}catch(error){alive=(error as NodeJS.ErrnoException).code==="EPERM";}}
    if(!alive)interrupt.run(row.id);
  }
}

function assertCurrentRequest(db: Database.Database, jobId: string, stage: string, stageRunId: string): void {
  const parsed = PipelineStageSchema.parse(stage);
  if (!isExecutableStage(parsed)) throw new Error(`Stage is not supported for operator execution: ${stage}`);
  activeRun({db,jobId,stage:parsed,stageRunId});
}
function summarizeResult(result: StageExecutionResult): string {
  const output = result.output as any;
  const ids = new Set<string>();
  const visit = (value: unknown) => { if (!value || typeof value !== "object") return; if (Array.isArray(value)) { for (const item of value) visit(item); return; } for (const [key,item] of Object.entries(value)) { if ((key === "artifactId" || key.endsWith("ArtifactId")) && typeof item === "string") ids.add(item); else visit(item); } };
  visit(output);
  return JSON.stringify({ domainStatus:result.status, outputVersion:typeof output?.version==="number"?output.version:null, artifactIds:[...ids], ...(result.stopReason?{stopReason:result.stopReason}:{}), ...(Array.isArray((result as any).blockers)?{blockers:(result as any).blockers}: {}) });
}

function failActiveExecutionStage(context: StageExecutionContext, message: string): void {
  const job = getJobById(context.db, context.jobId);
  if (job?.status !== "running" || job.current_stage !== context.stage) return;
  const active = context.db.prepare("SELECT id,status FROM stage_runs WHERE id=? AND job_id=? AND stage=?").get(context.stageRunId, context.jobId, context.stage) as {id:string;status:string}|undefined;
  if (active?.status !== "running") return;
  try { failCurrentStage(context.db, context.jobId, safeError(message)); } catch { /* A concurrent state transition wins; never overwrite it. */ }
}

export class StageExecutionManager {
  constructor(private readonly db: Database.Database, private readonly registry: Readonly<Record<string,StageExecutionAdapter>> = STAGE_EXECUTION_REGISTRY) {}
  adapter(stage: string): StageExecutionAdapter|undefined { return this.registry[stage]; }
  async preflight(jobId: string, stage: string, stageRunId: string): Promise<StageExecutionPreflight> {
    const adapter = this.adapter(stage);
    if (!adapter) return {ready:false,inputReady:false,adapterSupported:false,stageRunValid:null,upstreamDataAvailable:null,artifactsAvailable:null,diagnostics:[`Stage is not supported for operator execution: ${stage}`],provider:null,costWarning:null,operation:""};
    const context: StageExecutionContext = {db:this.db,jobId,stage:adapter.stage,stageRunId};
    if (adapter.stage === "asset_planning") {
      const diagnostics:string[]=[];
      try { loadAssetPlanningConfig(); } catch(error) { diagnostics.push(error instanceof Error?error.message:"Asset-planning request limit is invalid"); }
      if (!hasOperatorExecutionSchema(this.db)) diagnostics.push("Operator execution schema is incomplete; run the documented operator:execution:migrate procedure before enabling execution");
      if (!hasOperatorExecutionLlmLedgerSchema(this.db)) diagnostics.push("Durable asset-planning LLM request ledger schema is not installed; run the documented operator:execution:migrate procedure before enabling execution");
      if (diagnostics.length) {
        let valid=true; try { activeRun(context); } catch { valid=false; }
        return {ready:false,inputReady:false,adapterSupported:true,stageRunValid:valid,upstreamDataAvailable:null,artifactsAvailable:null,diagnostics,provider:adapter.provider,costWarning:adapter.costWarning,operation:adapter.operation};
      }
    }
    const result = await adapter.preflight(context);
    let stageRunValid = true;
    try { activeRun(context); } catch { stageRunValid = false; }
    result.stageRunValid = stageRunValid;
    result.adapterSupported = true;
    result.inputReady = result.diagnostics.length === 0;
    if (!hasOperatorExecutionSchema(this.db)) result.diagnostics.push("Operator execution schema is not installed; use the explicit operator:execution:migrate procedure before enabling execution");
    const previous = hasOperatorExecutionSchema(this.db) ? this.db.prepare("SELECT status FROM operator_executions WHERE stage_run_id=? ORDER BY created_at DESC LIMIT 1").get(stageRunId) as {status:ExecutionStatus}|undefined : undefined;
    if (previous) result.diagnostics.push(`This stage run already has an execution record (${previous.status}); create a new stage attempt through the existing recovery workflow before executing again`);
    return {...result,ready:result.diagnostics.length===0};
  }
  async start(jobId: string, stage: string, stageRunId: string): Promise<ExecutionRecord> {
    const adapter=this.adapter(stage);
    if(!adapter)throw new Error(`Stage is not supported for operator execution: ${stage}`);
    const preflight=await this.preflight(jobId,stage,stageRunId);
    if(!preflight.ready)throw new Error(preflight.diagnostics.join("; "));
    const assetPlanningRequestLimit = adapter.stage === "asset_planning" ? loadAssetPlanningConfig().maxLlmRequests : undefined;
    const id=randomUUID();
    const transaction=this.db.transaction(()=>{
      assertCurrentRequest(this.db,jobId,stage,stageRunId);
      const previous=this.db.prepare("SELECT id,status FROM operator_executions WHERE stage_run_id=? LIMIT 1").get(stageRunId) as {id:string;status:ExecutionStatus}|undefined;
      if(previous)throw new Error(`Stage run already has an execution record (${previous.status})`);
      this.db.prepare("INSERT INTO operator_executions (id,job_id,stage_run_id,stage,status) VALUES (?,?,?,?, 'queued')").run(id,jobId,stageRunId,stage);
      if(assetPlanningRequestLimit!==undefined)createOperatorAssetPlanningLedger(this.db,{executionId:id,jobId,stageRunId,requestLimit:assetPlanningRequestLimit});
    });
    transaction();
    const record=getExecution(this.db,id);
    if(!record)throw new Error("Execution could not be created");
    void this.execute(id,{db:this.db,jobId,stage:adapter.stage,stageRunId},adapter);
    return record;
  }
  private async execute(id: string, context: StageExecutionContext, adapter: StageExecutionAdapter): Promise<void> {
    const claimed=this.db.prepare("UPDATE operator_executions SET status='executing',started_at=CURRENT_TIMESTAMP,worker_pid=?,heartbeat_at=CURRENT_TIMESTAMP WHERE id=? AND status='queued'").run(process.pid,id);
    if(claimed.changes!==1)return;
    try {
      const executionContext={...context,executionId:id};
      const result=await runWithoutPipelineAdvance(()=>adapter.stage==="asset_planning"
        ? withOperatorLlmAdmissionContext(new OperatorAssetPlanningLlmLedger(this.db,{
            jobId:context.jobId,stageRunId:context.stageRunId,executionId:id,requestLimit:loadAssetPlanningConfig().maxLlmRequests,
          }),()=>adapter.execute(executionContext))
        : adapter.execute(executionContext));
      if(result.status==="failed"||result.status==="blocked") {
        const qaVerdict=(result.output as any)?.verdict;
        // A deterministic Render QA FAIL is a persisted review result, not an executor crash:
        // keep render_qa active so the explicit QA rework workflow can consume it.
        const domainBlocked = result.status === "blocked" && context.stage === "research";
        if (!(context.stage === "render_qa" && qaVerdict === "fail") && !domainBlocked) failActiveExecutionStage(context,result.error??result.stopReason??`Stage returned ${result.status}`);
        this.db.prepare("UPDATE operator_executions SET status='failed',finished_at=CURRENT_TIMESTAMP,error=?,result_json=? WHERE id=? AND status='executing'").run(safeError(result.error??result.stopReason??`Stage returned ${result.status}`),summarizeResult(result),id);
      }
      else this.db.prepare("UPDATE operator_executions SET status='succeeded',finished_at=CURRENT_TIMESTAMP,result_json=? WHERE id=? AND status='executing'").run(summarizeResult(result),id);
    } catch(error) {
      const message=error instanceof Error?error.message:String(error);
      failActiveExecutionStage(context,message);
      this.db.prepare("UPDATE operator_executions SET status='failed',finished_at=CURRENT_TIMESTAMP,error=? WHERE id=? AND status='executing'").run(safeError(message),id);
    }
  }
}

function safeError(message: string): string {
  return message
    .replace(/\b(api[_-]?key|token|authorization|password|secret)\s*[:=]\s*[^\s,;]+/giu, "$1=[redacted]")
    .replace(/[A-Za-z]:\\(?:[^\s"']+\\?)+/gu, "[local path]")
    .replace(/\/(?:[^\s"']+\/)+[^\s"']*/gu, "[local path]")
    .slice(0, 1000);
}
