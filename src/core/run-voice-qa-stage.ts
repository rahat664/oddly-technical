import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { getJobById } from "../db/jobs.js";
import { advancePipelineStage, assertScriptGenerationOutput, assertVoiceGenerationOutput, failCurrentStage } from "../db/stages.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { probeWavSync } from "./audio-validation.js";
import { loadVoiceQaConfig, VOICE_TRANSCRIPT_KIND } from "./voice-qa-config.js";
import { compareVoiceText, voiceQaBlockers, normalizeVoiceText, voiceTokens } from "./voice-qa-metrics.js";
import { VoiceQaOutputSchema, type VoiceQaOutput } from "./voice-qa-output.js";
import { WhisperCliProvider, type SpeechToTextProvider } from "./speech-to-text-provider.js";
import { resolveArtifactStoragePath } from "./artifact-storage.js";

const hash = (value: Buffer | string) => crypto.createHash("sha256").update(Buffer.isBuffer(value) ? value : Buffer.from(value,"utf8")).digest("hex");
export interface VoiceQaDependencies { provider?: SpeechToTextProvider; probe?: (filePath:string, expectedSampleRateHz:number) => {durationSeconds:number;sampleRateHz:number;channels:number;codec:string}; }
export type VoiceQaStageResult = {status:"completed";output:VoiceQaOutput;job:ReturnType<typeof getJobById>} | {status:"failed";error:string;job:ReturnType<typeof getJobById>};

export async function runVoiceQaStage(db:Database.Database, jobId:string, deps:VoiceQaDependencies = {}):Promise<VoiceQaStageResult> {
    const job=getJobById(db,jobId);
    if(!job || job.status!=="running" || job.current_stage!=="voice_qa") throw new Error("Job must be running at voice_qa");
    const runs=db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='voice_qa' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string;output_json:string|null;rowid:number}[];
    if(runs.length!==1) throw new Error(runs.length ? "Multiple active voice_qa stage runs" : "No active voice_qa stage run");
    const stage=runs[0]!;
    try {
        const config=loadVoiceQaConfig();
        const voiceStage=db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='voice_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId,stage.rowid) as {id:string;output_json:string|null;rowid:number}|undefined;
        if(!voiceStage) throw new Error("Completed voice_generation stage run is missing");
        const voiceOutput=assertVoiceGenerationOutput(db,jobId,voiceStage,voiceStage.output_json ? JSON.parse(voiceStage.output_json) : undefined);
        const scriptStage=db.prepare("SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation' AND status='completed'").get(voiceOutput.bindings.scriptGenerationStageRunId,jobId) as {id:string;output_json:string|null}|undefined;
        if(!scriptStage) throw new Error("Voice output script generation lineage is missing");
        const scriptOutput=assertScriptGenerationOutput(db,jobId,scriptStage.output_json,scriptStage.id);
        const audioPath=resolveArtifactStoragePath(voiceOutput.audio.path);
        const audioProbe=(deps.probe??probeWavSync)(audioPath,24_000);
        if(audioProbe.sampleRateHz!==24_000 || audioProbe.durationSeconds<=0) throw new Error("Voice audio failed QA media validation");
        if(stage.output_json){const output=VoiceQaOutputSchema.parse(JSON.parse(stage.output_json)); assertVoiceQaOutputForStage(db,jobId,stage,output); const advanced=advancePipelineStage(db,jobId); return {status:"completed",output,job:advanced};}
        const transcriptRelative=["data","artifacts",jobId,"voice_qa",stage.id,"transcript.txt"].join("/");
        const transcriptPath=resolveArtifactStoragePath(transcriptRelative);
        const workDirectory=path.dirname(transcriptPath);
        await fsp.mkdir(workDirectory,{recursive:true});
        const provider=deps.provider??new WhisperCliProvider();
        const transcription=await provider.transcribe({audioPath,outputDirectory:workDirectory,config});
        const normalizedTranscript=normalizeVoiceText(transcription.transcript);
        const comparison=compareVoiceText(scriptOutput.content.fullNarration,transcription.transcript);
        const speechRateWpm=scriptOutput.content.wordCount/(audioProbe.durationSeconds/60);
        const blockers=voiceQaBlockers(comparison,speechRateWpm,config);
        const passed=blockers.length===0;
        const transcriptTemp=path.join(workDirectory,`.transcript-${crypto.randomUUID()}.tmp`);
        await fsp.writeFile(transcriptTemp,normalizedTranscript,"utf8");
        if(!passed){await fsp.rm(transcriptTemp,{force:true}); appendResearchEvent(db,jobId,"voice_qa_failed",{voiceQaStageRunId:stage.id,voiceGenerationStageRunId:voiceStage.id,wer:comparison.wer,tokenRecall:comparison.tokenRecall,numericFactRecall:comparison.numericFactRecall,acronymRecall:comparison.acronymRecall,speechRateWpm,blockers}); const failed=failCurrentStage(db,jobId,`Voice QA failed: ${blockers.join(", ")}`); return {status:"failed",error:`Voice QA failed: ${blockers.join(", ")}`,job:failed};}
        const transcriptBytes=await fsp.readFile(transcriptTemp), transcriptHash=hash(transcriptBytes), stat=await fsp.stat(transcriptTemp);
        await fsp.rename(transcriptTemp,transcriptPath);
        const transcriptArtifactId=crypto.randomUUID();
        const output=VoiceQaOutputSchema.parse({version:1,bindings:{voiceGenerationStageRunId:voiceStage.id,voiceArtifactId:voiceOutput.audio.artifactId,scriptGenerationStageRunId:voiceOutput.bindings.scriptGenerationStageRunId,scriptApprovalStageRunId:voiceOutput.bindings.scriptApprovalStageRunId},transcription:{provider:"whisper.cpp",model:transcription.model,language:"en",transcriptArtifactId,transcriptSha256:transcriptHash,wordCount:normalizedTranscript.split(/\s+/u).filter(Boolean).length},comparison, audio:{durationSeconds:audioProbe.durationSeconds,speechRateWpm,sampleRateHz:audioProbe.sampleRateHz,channels:audioProbe.channels,sha256:voiceOutput.audio.sha256},gate:{passed:true,blockers:[]}});
        const transaction=db.transaction(()=>{db.prepare("INSERT INTO artifacts (id,job_id,stage,kind,path,sha256,metadata_json) VALUES (?,?,?,?,?,?,?)").run(transcriptArtifactId,jobId,"voice_qa",VOICE_TRANSCRIPT_KIND,transcriptRelative,transcriptHash,JSON.stringify({provider:"whisper.cpp",model:transcription.model,language:"en",sourceVoiceGenerationStageRunId:voiceStage.id,sourceAudioArtifactId:voiceOutput.audio.artifactId,sourceAudioSha256:voiceOutput.audio.sha256,sizeBytes:stat.size})); const updated=db.prepare("UPDATE stage_runs SET output_json=? WHERE id=? AND status='running' AND output_json IS NULL").run(JSON.stringify(output),stage.id); if(updated.changes!==1)throw new Error("Voice QA stage state changed while saving output"); appendResearchEvent(db,jobId,"voice_qa_completed",{voiceQaStageRunId:stage.id,voiceGenerationStageRunId:voiceStage.id,transcriptArtifactId,wer:comparison.wer,tokenRecall:comparison.tokenRecall,numericFactRecall:comparison.numericFactRecall,acronymRecall:comparison.acronymRecall,speechRateWpm,passed:true});});
        transaction(); const advanced=advancePipelineStage(db,jobId); return {status:"completed",output,job:advanced};
    } catch(error){const message=error instanceof Error?error.message:String(error); try {const failed=failCurrentStage(db,jobId,message.slice(0,500)); return {status:"failed",error:message,job:failed};} catch {return {status:"failed",error:message,job:getJobById(db,jobId)};}}
}

export function assertVoiceQaOutputForStage(db:Database.Database,jobId:string,runningStage:{id:string;output_json:string|null},outputInput?:unknown):VoiceQaOutput {
    const output=VoiceQaOutputSchema.parse(outputInput??(runningStage.output_json?JSON.parse(runningStage.output_json):null));
    if(!output.gate.passed || output.gate.blockers.length) throw new Error("Voice QA output is not passing");
    const voiceStage=db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'").get(output.bindings.voiceGenerationStageRunId,jobId) as {id:string;output_json:string|null;rowid:number}|undefined;
    if(!voiceStage) throw new Error("Voice QA voice_generation lineage is missing");
    const voiceOutput=assertVoiceGenerationOutput(db,jobId,voiceStage,voiceStage.output_json ? JSON.parse(voiceStage.output_json) : undefined);
    if(voiceOutput.audio.artifactId!==output.bindings.voiceArtifactId || voiceOutput.bindings.scriptGenerationStageRunId!==output.bindings.scriptGenerationStageRunId || voiceOutput.bindings.scriptApprovalStageRunId!==output.bindings.scriptApprovalStageRunId) throw new Error("Voice QA lineage bindings are invalid");
    const scriptStage=db.prepare("SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation' AND status='completed'").get(output.bindings.scriptGenerationStageRunId,jobId) as {id:string;output_json:string|null}|undefined;
    if(!scriptStage) throw new Error("Voice QA script lineage is missing");
    const script=assertScriptGenerationOutput(db,jobId,scriptStage.output_json,scriptStage.id);
    if(hash(script.content.fullNarration)!==output.comparison.referenceTextSha256) throw new Error("Voice QA reference text hash does not match approved script");
    const artifact=db.prepare("SELECT id,job_id,stage,kind,path,sha256 FROM artifacts WHERE id=?").get(output.transcription.transcriptArtifactId) as {id:string;job_id:string;stage:string;kind:string;path:string;sha256:string|null}|undefined;
    if(!artifact || artifact.job_id!==jobId || artifact.stage!=="voice_qa" || artifact.kind!==VOICE_TRANSCRIPT_KIND || artifact.sha256!==output.transcription.transcriptSha256) throw new Error("Voice transcript artifact binding is invalid");
    const expectedPath=["data","artifacts",jobId,"voice_qa",runningStage.id,"transcript.txt"].join("/"); if(artifact.path!==expectedPath) throw new Error("Voice transcript artifact path is invalid");
    const transcriptPath=resolveArtifactStoragePath(artifact.path); if(!fs.existsSync(transcriptPath))throw new Error("Voice transcript artifact is missing");
    const bytes=fs.readFileSync(transcriptPath); if(hash(bytes)!==output.transcription.transcriptSha256 || hash(bytes)!==artifact.sha256)throw new Error("Voice transcript artifact SHA-256 does not match output");
    const transcript=bytes.toString("utf8"), recomputed=compareVoiceText(script.content.fullNarration,transcript), config=loadVoiceQaConfig();
    for(const key of ["referenceTextSha256","normalizedReferenceSha256","normalizedTranscriptSha256"] as const) if(recomputed[key]!==output.comparison[key]) throw new Error(`Voice QA comparison metric changed: ${key}`);
    for(const key of ["substitutions","deletions","insertions","editDistance","referenceWordCount","transcriptWordCount","tokenRecall","numericFactRecall","acronymRecall"] as const) if(Math.abs(Number(recomputed[key])-Number(output.comparison[key]))>1e-9) throw new Error(`Voice QA comparison metric changed: ${key}`);
    for(const key of ["expectedNumericFacts","matchedNumericFacts","missingNumericFacts","expectedAcronyms","matchedAcronyms","missingAcronyms"] as const) if(JSON.stringify(recomputed[key])!==JSON.stringify(output.comparison[key])) throw new Error(`Voice QA comparison detail changed: ${key}`);
    if(output.transcription.wordCount!==voiceTokens(transcript).length) throw new Error("Voice QA transcript word count changed");
    const audioProbe=probeWavSync(resolveArtifactStoragePath(voiceOutput.audio.path),24_000); if(audioProbe.sampleRateHz!==output.audio.sampleRateHz || audioProbe.channels!==output.audio.channels || Math.abs(audioProbe.durationSeconds-output.audio.durationSeconds)>0.05)throw new Error("Voice QA audio metadata changed");
    const speechRate=script.content.wordCount/(audioProbe.durationSeconds/60); if(Math.abs(speechRate-output.audio.speechRateWpm)>0.01)throw new Error("Voice QA speech rate changed");
    const blockers=voiceQaBlockers(recomputed,speechRate,config); if(blockers.length)throw new Error(`Voice QA thresholds are no longer passing: ${blockers.join(", ")}`);
    return output;
}

export const assertVoiceQaOutput = assertVoiceQaOutputForStage;
