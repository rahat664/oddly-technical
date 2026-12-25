import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { getJobById } from "../db/jobs.js";
import { advancePipelineStage, assertScriptGenerationOutput, assertVoiceGenerationOutput, parseStageParentBinding } from "../db/stages.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { loadVoiceGenerationConfig, VOICE_ARTIFACT_KIND } from "./voice-generation-config.js";
import { VoiceGenerationOutputSchema, type VoiceGenerationOutput } from "./voice-generation-output.js";
import { KokoroTtsProvider, type TtsProvider } from "./tts-provider.js";
import { probeWavSync, type AudioProbe } from "./audio-validation.js";
import { resolveArtifactStoragePath } from "./artifact-storage.js";
import { getAutonomousEditorialDecision, isAutonomousEditorialStageActivated } from "../db/autonomous-editorial-schema.js";

export interface VoiceGenerationDependencies { provider?: TtsProvider; probe?: (filePath: string, expectedSampleRateHz: number) => AudioProbe; }
export type VoiceGenerationStageResult = { status: "completed"; output: VoiceGenerationOutput; job: ReturnType<typeof getJobById> } | { status: "failed"; error: string; job: ReturnType<typeof getJobById> };

const sha256 = (value: Buffer | string) => crypto.createHash("sha256").update(value).digest("hex");
const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean).length;

export async function runVoiceGenerationStage(db: Database.Database, jobId: string, deps: VoiceGenerationDependencies = {}): Promise<VoiceGenerationStageResult> {
    const job = getJobById(db, jobId);
    if (!job || job.status !== "running" || job.current_stage !== "voice_generation") throw new Error("Job must be running at voice_generation");
    const runs = db.prepare("SELECT id, output_json, rowid FROM stage_runs WHERE job_id=? AND stage='voice_generation' AND status='running' ORDER BY rowid DESC").all(jobId) as { id: string; output_json: string | null; rowid: number }[];
    if (runs.length !== 1) throw new Error(runs.length ? "Multiple active voice_generation stage runs" : "No active voice_generation stage run");
    const stage = runs[0]!;
    try {
        const config = loadVoiceGenerationConfig();
        const approvalStage = db.prepare("SELECT id,rowid FROM stage_runs WHERE job_id=? AND stage='script_approval' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, stage.rowid) as { id: string; rowid: number } | undefined;
        if (!approvalStage) throw new Error("Completed script_approval stage run is missing");
        const approval = db.prepare("SELECT id,status,stage_run_id FROM approvals WHERE job_id=? AND stage='script_approval' AND stage_run_id=?").get(jobId, approvalStage.id) as { id: string; status: string; stage_run_id: string } | undefined;
        const machineDecision=getAutonomousEditorialDecision(db,jobId,"script_approval",approvalStage.id);
        if(approval){if(approval.stage_run_id!==approvalStage.id||approval.status!=="approved")throw new Error(`Script approval is not approved: ${approval.status}`);}
        else if(!machineDecision||machineDecision.decision!=="approved"||!isAutonomousEditorialStageActivated(db,"script_approval"))throw new Error("Approved human approval or active machine editorial decision is required");
        const scriptStage = db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, approvalStage.rowid) as { id: string; output_json: string | null; rowid: number } | undefined;
        if (!scriptStage) throw new Error("Completed script_generation stage run is missing");
        const scriptOutput = assertScriptGenerationOutput(db, jobId, scriptStage.output_json, scriptStage.id);
        const narration = scriptOutput.content.fullNarration;
        const narrationHash = sha256(Buffer.from(narration, "utf8"));
        if (stage.output_json) {
            const output = VoiceGenerationOutputSchema.parse(JSON.parse(stage.output_json));
            assertVoiceGenerationOutput(db, jobId, stage, output);
            const advanced = advancePipelineStage(db, jobId);
            return { status: "completed", output, job: advanced };
        }
        const finalRelativePath = ["data", "artifacts", jobId, "voice", stage.id, "narration.wav"].join("/");
        const finalPath = resolveArtifactStoragePath(finalRelativePath);
        await fsp.mkdir(path.dirname(finalPath), { recursive: true });
        const tempPath = `${finalPath}.tmp-${crypto.randomUUID()}`;
        const provider = deps.provider ?? new KokoroTtsProvider();
        const probe = deps.probe ?? probeWavSync;
        try {
            const synthesis = await provider.synthesize({ text: narration, outputPath: tempPath, config });
            const audioProbe = probe(tempPath, config.expectedSampleRateHz);
            const stat = await fsp.stat(tempPath);
            if (stat.size <= 0) throw new Error("Generated audio is empty");
            const audioHash = sha256(await fsp.readFile(tempPath));
            await fsp.rename(tempPath, finalPath);
            const artifactId = crypto.randomUUID();
            const output = VoiceGenerationOutputSchema.parse({ version: 1, bindings: { scriptGenerationStageRunId: scriptStage.id, scriptApprovalStageRunId: approvalStage.id, ...(approval?{approvalId:approval.id}:{machineDecisionId:machineDecision!.id}) }, provider: { name: "kokoro", packageVersion: synthesis.packageVersion, voice: config.voice, languageCode: config.languageCode, speed: config.speed }, narration: { textSha256: narrationHash, wordCount: words(narration) }, audio: { artifactId, path: finalRelativePath, sha256: audioHash, format: "wav", sizeBytes: stat.size, durationSeconds: audioProbe.durationSeconds, sampleRateHz: audioProbe.sampleRateHz, channels: audioProbe.channels } });
            const transaction = db.transaction(() => {
                db.prepare("INSERT INTO artifacts (id,job_id,stage,kind,path,sha256,metadata_json) VALUES (?,?,?,?,?,?,?)").run(artifactId, jobId, "voice_generation", VOICE_ARTIFACT_KIND, finalRelativePath, audioHash, JSON.stringify({ provider: "kokoro", voice: config.voice, languageCode: config.languageCode, speed: config.speed, durationSeconds: audioProbe.durationSeconds, sampleRateHz: audioProbe.sampleRateHz, channels: audioProbe.channels, sizeBytes: stat.size, narrationTextSha256: narrationHash, scriptGenerationStageRunId: scriptStage.id, scriptApprovalStageRunId: approvalStage.id }));
                const updated = db.prepare("UPDATE stage_runs SET output_json=? WHERE id=? AND status='running' AND output_json IS NULL").run(JSON.stringify(output), stage.id);
                if (updated.changes !== 1) throw new Error("Voice generation stage state changed while saving output");
                appendResearchEvent(db, jobId, "voice_generation_completed", { voiceGenerationStageRunId: stage.id, scriptGenerationStageRunId: scriptStage.id, scriptApprovalStageRunId: approvalStage.id, artifactId, durationSeconds: audioProbe.durationSeconds, sampleRateHz: audioProbe.sampleRateHz, narrationTextSha256: narrationHash });
            });
            transaction();
            const advanced = advancePipelineStage(db, jobId);
            return { status: "completed", output, job: advanced };
        } finally { if (fs.existsSync(tempPath)) await fsp.rm(tempPath, { force: true }); }
    } catch (error) {
        return { status: "failed", error: error instanceof Error ? error.message : String(error), job: getJobById(db, jobId) };
    }
}
