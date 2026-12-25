import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import { getJobById } from "../db/jobs.js";
import { advancePipelineStage, assertResearchValidationOutput, assertScriptGenerationOutput } from "../db/stages.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { resolveArtifactStoragePath } from "./artifact-storage.js";
import { ScriptSectionSchema, type ManualScriptGenerationOutput } from "./script-generation-output.js";
import { SCRIPT_GENERATION_CONFIG } from "./script-generation-config.js";
import { validateManualScriptContentSafety } from "./script-content-safety.js";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";

export const ManualScriptSubmissionSchema=z.object({
  stageRunId:z.string().uuid(),
  hook:ScriptSectionSchema.extend({text:z.string().trim().min(1).max(2400)}), body:z.array(ScriptSectionSchema.extend({text:z.string().trim().min(1).max(2400)})).min(1).max(8), closing:ScriptSectionSchema.extend({text:z.string().trim().min(1).max(2400)}),
}).strict();
export type ManualScriptSubmission=z.infer<typeof ManualScriptSubmissionSchema>;

type ValidationBinding={id:string;output_json:string|null;rowid:number};
function activeValidation(db:Database.Database,jobId:string,scriptRunId:string):{stage:ValidationBinding;output:ReturnType<typeof assertResearchValidationOutput>} {
  const script=db.prepare("SELECT id,rowid,input_json,status FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(scriptRunId,jobId) as {id:string;rowid:number;input_json:string|null;status:string}|undefined;
  if(!script||script.status!=="running")throw new Error("Manual submission requires the active script_generation stage run");
  const stage=db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId,script.rowid) as ValidationBinding|undefined;
  if(!stage)throw new Error("A completed research validation must precede manual script submission");
  const output=assertResearchValidationOutput(db,jobId,stage.output_json,stage.id);
  return {stage,output};
}

export function getManualScriptSubmissionContext(db:Database.Database,jobId:string){
  const job=getJobById(db,jobId); if(!job)throw new Error("Job not found");
  const run=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string}|undefined;
  const completed=db.prepare("SELECT id,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(jobId) as {id:string;output_json:string|null}|undefined;
  if(run){
    const {stage,output}=activeValidation(db,jobId,run.id);
    const claims=output.scriptEvidence.claims.map(claim=>{
      const source=db.prepare("SELECT id,url,canonical_url,title,content_sha256 FROM research_sources WHERE id=? AND job_id=? AND status='fetched'").get(claim.sourceId,jobId) as {id:string;url:string;canonical_url:string|null;title:string|null;content_sha256:string}|undefined;
      if(!source)throw new Error(`Validated source is unavailable: ${claim.sourceId}`);
      return {claimId:claim.claimId,text:claim.evidence.text,sourceId:source.id,sourceUrl:source.canonical_url??source.url,sourceTitle:source.title,sourceSha256:source.content_sha256};
    });
    return {mode:"submit" as const,stageRunId:run.id,validationStageRunId:stage.id,claims};
  }
  if(completed?.output_json){
    const parsed=JSON.parse(completed.output_json);
    if(parsed?.version===3&&parsed?.origin?.kind==="MANUAL_SUBMISSION"){
      const output=assertScriptGenerationOutput(db,jobId,completed.output_json,completed.id);
      if(output.version!==3)throw new Error("Manual script review output origin is inconsistent");
      return {mode:"review" as const,stageRunId:completed.id,submittedBy:output.origin.submittedBy,submittedAt:output.origin.submittedAt,content:output.content,citations:output.citations,warnings:output.review.warnings??[]};
    }
  }
  return {mode:"unavailable" as const};
}

export function submitManualScript(db:Database.Database,jobId:string,value:unknown,operator:OperatorPrincipal){
  assertActiveOperator(db,operator);
  const input=ManualScriptSubmissionSchema.parse(value);
  const job=getJobById(db,jobId); if(!job)throw new Error("Job not found");
  if(job.current_stage!=="script_generation"||job.status!=="running")throw new Error("Manual submission is accepted only while this job is at script_generation");
  const existing=db.prepare("SELECT output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation' AND status='running'").get(input.stageRunId,jobId) as {output_json:string|null}|undefined;
  if(!existing)throw new Error("Script stage identity is no longer active");
  if(existing.output_json)throw new Error("A script has already been submitted for this stage run");
  const {stage:validationStage,output:validation}=activeValidation(db,jobId,input.stageRunId);
  const claims=validation.scriptEvidence.claims;
  const normalized={hook:{...input.hook,text:input.hook.text.trim()},body:input.body.map(section=>({...section,text:section.text.trim()})),closing:{...input.closing,text:input.closing.text.trim()}};
  const ids=[normalized.hook,...normalized.body,normalized.closing].map(section=>section.id);
  if(new Set(ids).size!==ids.length)throw new Error("Manual script section IDs must be unique");
  validateManualScriptContentSafety(normalized,claims);
  const fullNarration=[normalized.hook,...normalized.body,normalized.closing].map(section=>section.text.trim()).join(" ").replace(/\s+/gu," ").trim();
  if(fullNarration.length>18000)throw new Error("Manual narration exceeds the existing persisted script size limit");
  const wordCount=fullNarration.split(/\s+/u).filter(Boolean).length;
  const estimatedDurationSeconds=wordCount/ SCRIPT_GENERATION_CONFIG.narrationWordsPerMinute*60;
  if(wordCount<SCRIPT_GENERATION_CONFIG.minShortWords||wordCount>SCRIPT_GENERATION_CONFIG.maxShortWords)throw new Error("Manual narration is outside the existing script word-count limits");
  if(estimatedDurationSeconds<SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds||estimatedDurationSeconds>SCRIPT_GENERATION_CONFIG.maximumShortDurationSeconds)throw new Error("Manual narration is outside the existing 15–45 second duration gate");
  const cited=normalized.hook.supportingClaimIds.concat(...normalized.body.map(section=>section.supportingClaimIds),normalized.closing.supportingClaimIds);
  const citations=cited.map(claimId=>{
    const claim=claims.find(item=>item.claimId===claimId); if(!claim)throw new Error(`Claim is not in the active validation: ${claimId}`);
    const section=[normalized.hook,...normalized.body,normalized.closing].find(item=>item.supportingClaimIds.includes(claimId))!;
    const source=db.prepare("SELECT id,url,canonical_url,content_text,content_sha256,status FROM research_sources WHERE id=? AND job_id=?").get(claim.sourceId,jobId) as {id:string;url:string;canonical_url:string|null;content_text:string|null;content_sha256:string|null;status:string}|undefined;
    if(!source)throw new Error("Validated evidence source row is missing from this job");
    if(source.status!=="fetched"||!source.content_text||!source.content_sha256)throw new Error("Validated evidence source is not fetched or has no stored content hash");
    if(crypto.createHash("sha256").update(source.content_text,"utf8").digest("hex")!==source.content_sha256)throw new Error("Validated evidence source content hash is invalid");
    if(!source.content_text.includes(claim.evidence.text))throw new Error(`Validated evidence excerpt is not present in source ${claim.sourceId}`);
    return {sectionId:section.id,claimId,sourceId:source.id,sourceUrl:source.canonical_url??source.url,sourceSha256:source.content_sha256,evidenceText:claim.evidence.text,evidenceStart:claim.evidence.start,evidenceEnd:claim.evidence.end};
  });
  const now=new Date().toISOString(); const submissionId=crypto.randomUUID();
  const narrationSha256=crypto.createHash("sha256").update(fullNarration,"utf8").digest("hex");
  const content={contentType:"short" as const,language:"en" as const,targetDurationSeconds:Math.round(estimatedDurationSeconds),...normalized,fullNarration,wordCount};
  const artifactText=`NON-AUTONOMOUS ORIGIN: MANUAL_SUBMISSION\nNOT APPROVED: pending human script approval\nSubmitted by operator: ${operator.username} (${operator.id})\nSubmission: ${submissionId}\nValidation stage: ${validationStage.id}\nNarration SHA-256: ${narrationSha256}\n\n${fullNarration}\n`;
  const artifactBytes=Buffer.from(artifactText,"utf8"),artifactSha256=crypto.createHash("sha256").update(artifactBytes).digest("hex"),artifactId=crypto.randomUUID();
  const artifactPath=["data","artifacts",jobId,"script",input.stageRunId,"manual-submission.txt"].join("/");
  const absolutePath=resolveArtifactStoragePath(artifactPath); fs.mkdirSync(path.dirname(absolutePath),{recursive:true});
  const temporaryPath=`${absolutePath}.${submissionId}.tmp`; fs.writeFileSync(temporaryPath,artifactBytes,{flag:"wx"}); fs.renameSync(temporaryPath,absolutePath);
  const closingWordCount=normalized.closing.text.split(/\s+/u).filter(Boolean).length;
  const reviewWarnings=closingWordCount<=3?["Closing section is very short; confirm it is complete and provides a meaningful payoff before approval. The submitted narration has not been rewritten."]:[];
  const output:ManualScriptGenerationOutput={version:3,origin:{kind:"MANUAL_SUBMISSION",submissionId,submittedBy:operator.username,submittedByOperatorId:operator.id,submittedAt:now,narrationSha256},bindings:{researchValidationStageRunId:validationStage.id,researchStageRunId:validation.researchStageRunId,researchRunId:validation.researchRunId,verificationRunId:validation.verificationRunId},content,citations,submissionArtifact:{artifactId,path:artifactPath,sha256:artifactSha256,sizeBytes:artifactBytes.length},review:{status:"pending_human_approval",...(reviewWarnings.length?{warnings:reviewWarnings}:{})}};
  const tx=db.transaction(()=>{
    const current=db.prepare("SELECT output_json,status FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(input.stageRunId,jobId) as {output_json:string|null;status:string}|undefined;
    if(!current||current.status!=="running"||current.output_json!==null)throw new Error("Script stage changed during manual submission");
    db.prepare("INSERT INTO artifacts(id,job_id,stage,kind,path,sha256,metadata_json) VALUES(?,?,?,?,?,?,?)").run(artifactId,jobId,"script_generation","manual_script_submission",artifactPath,artifactSha256,JSON.stringify({origin:"MANUAL_SUBMISSION",submissionId,submittedByOperatorId:operator.id,scriptStageRunId:input.stageRunId,validationStageRunId:validationStage.id,narrationSha256}));
    db.prepare("UPDATE stage_runs SET output_json=? WHERE id=? AND status='running' AND output_json IS NULL").run(JSON.stringify(output),input.stageRunId);
    appendResearchEvent(db,jobId,"manual_script_submitted",{submissionId,submittedBy:operator.username,submittedByOperatorId:operator.id,scriptStageRunId:input.stageRunId,validationStageRunId:validationStage.id,claimIds:[...new Set(cited)],sourceIds:[...new Set(citations.map(item=>item.sourceId))],narrationSha256,artifactId,artifactSha256});
  });
  tx();
  assertScriptGenerationOutput(db,jobId,JSON.stringify(output),input.stageRunId);
  const advanced=advancePipelineStage(db,jobId,"script_generation",input.stageRunId);
  return {job:advanced,output};
}
