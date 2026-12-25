import type Database from "better-sqlite3";
import { AnyRenderOutputSchema } from "../../core/render-output.js";
import { RenderQaOutputSchema } from "../../core/render-qa-output.js";
import { AnyScriptGenerationOutputSchema } from "../../core/script-generation-output.js";
import { analyzeHook } from "../../core/hook-scoring.js";
import { analyzeScriptRetention } from "../../core/script-retention-diagnostics.js";
import { evaluateCreatorVoiceText, loadCreatorVoiceProfile } from "../../core/creator-voice.js";
import { diagnosePackaging } from "../../core/packaging-diagnostics.js";
import { getScriptDurationPolicy } from "../../core/script-generation-config.js";
import { getRegisteredArtifact, resolveRegisteredArtifactPath } from "./artifact-content.js";
import { getOperatorResearchClaimReviews } from "../../core/operator-research-claim-review.js";
import { inspectResearchDiscoveryRecovery } from "../../db/research-discovery-recovery.js";
import { inspectOrphanedAssetPlanning, inspectAssetPlanningWorkers, type AssetPlanningWorkerInspection } from "../../db/asset-planning-recovery.js";

const safeJson = (value: string | null): { value: unknown; status: "valid" | "invalid" | "missing" } => { if (value === null) return { value: null, status: "missing" }; try { return { value: JSON.parse(value), status: "valid" }; } catch { return { value: null, status: "invalid" }; } };
const outputVersion = (raw: string | null): number | null => { const parsed = safeJson(raw); return parsed.status === "valid" && typeof parsed.value === "object" && parsed.value !== null && typeof (parsed.value as any).version === "number" ? (parsed.value as any).version : null; };

export function listJobs(db: Database.Database): unknown[] { return db.prepare("SELECT id,brand_id AS brandId,content_type AS contentType,topic,status,current_stage AS currentStage,created_at AS createdAt,updated_at AS updatedAt FROM jobs ORDER BY created_at DESC").all(); }
export function researchClaimReviews(db:Database.Database,id:string,options?:Parameters<typeof getOperatorResearchClaimReviews>[2]):unknown{return getOperatorResearchClaimReviews(db,id,options);}
export function researchDiscoveryRecovery(db:Database.Database,id:string):unknown{return inspectResearchDiscoveryRecovery(db,id);}
export function assetPlanningRecovery(db:Database.Database,id:string,stageRunId:string,inspectWorkers:(jobId:string)=>AssetPlanningWorkerInspection=inspectAssetPlanningWorkers):unknown{return inspectOrphanedAssetPlanning(db,id,stageRunId,inspectWorkers);}
export function jobDetail(db: Database.Database, id: string): unknown | undefined { const job = db.prepare("SELECT id,brand_id AS brandId,content_type AS contentType,topic,status,current_stage AS currentStage,created_at AS createdAt,updated_at AS updatedAt FROM jobs WHERE id=?").get(id) as any; if (!job) return undefined; const count = (table: string) => (db.prepare(`SELECT COUNT(1) AS n FROM ${table} WHERE job_id=?`).get(id) as any).n; const briefRow=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='operator_job_creation_requested' ORDER BY rowid DESC LIMIT 1").get(id) as {payload_json:string}|undefined; let productionSpec=null; if(briefRow){try{productionSpec=JSON.parse(briefRow.payload_json).productionSpec??null}catch{productionSpec=null}} return { ...job, productionSpec, counts: { stageRuns: count("stage_runs"), approvals: count("approvals"), artifacts: count("artifacts"), events: count("events") }, pipelineCompleted: Boolean(db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='pipeline_completed' LIMIT 1").get(id)) }; }
export function stages(db: Database.Database, id: string): unknown[] { return (db.prepare("SELECT rowid,id,stage,attempt,status,started_at AS startedAt,finished_at AS finishedAt,error,output_json FROM stage_runs WHERE job_id=? ORDER BY rowid ASC").all(id) as any[]).map(r => ({ rowid: r.rowid,id:r.id,stage:r.stage,attempt:r.attempt,status:r.status,startedAt:r.startedAt,finishedAt:r.finishedAt,error:r.error,hasOutput:r.output_json !== null,outputVersion:outputVersion(r.output_json),outputParseStatus:r.output_json === null ? "missing" : outputVersion(r.output_json) === null ? "invalid" : "valid" })); }
export function approvals(db: Database.Database, id: string): unknown[] { const hasAudit=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_approval_attributions'").get()); return hasAudit?db.prepare("SELECT a.id,a.stage,a.status,a.note,a.created_at AS createdAt,a.decided_at AS decidedAt,a.stage_run_id AS stageRunId,x.operator_id AS decidedByOperatorId,u.username AS decidedBy FROM approvals a LEFT JOIN operator_approval_attributions x ON x.approval_id=a.id LEFT JOIN operator_users u ON u.id=x.operator_id WHERE a.job_id=? ORDER BY a.rowid ASC").all(id):db.prepare("SELECT id,stage,status,note,created_at AS createdAt,decided_at AS decidedAt,stage_run_id AS stageRunId,NULL AS decidedByOperatorId,NULL AS decidedBy FROM approvals WHERE job_id=? ORDER BY rowid ASC").all(id); }
export function events(db: Database.Database, id: string): unknown[] { return (db.prepare("SELECT id,type,created_at AS createdAt,payload_json FROM events WHERE job_id=? ORDER BY id ASC").all(id) as any[]).map(e => { const p=safeJson(e.payload_json); return { id:e.id,type:e.type,createdAt:e.createdAt,payload:p.value,payloadParseStatus:p.status,...(p.status === "invalid" ? {rawPayload:e.payload_json} : {}) }; }); }
export function artifacts(db: Database.Database, id: string): unknown[] { return db.prepare("SELECT a.id,a.stage,a.kind,a.path,a.sha256,a.created_at AS createdAt,s.id AS stageRunId,s.attempt,s.status AS stageStatus FROM artifacts a LEFT JOIN stage_runs s ON s.job_id=a.job_id AND s.stage=a.stage AND a.path LIKE '%' || s.id || '%' WHERE a.job_id=? ORDER BY a.created_at ASC,a.id ASC").all(id); }
function renderRows(db: Database.Database, id: string): any[] { return db.prepare("SELECT rowid,* FROM stage_runs WHERE job_id=? AND stage='render' ORDER BY rowid ASC").all(id) as any[]; }
export function renderHistory(db: Database.Database, id: string): unknown[] { return renderRows(db,id).map(r => { const parsed=safeJson(r.output_json); const out=parsed.status === "valid" ? AnyRenderOutputSchema.safeParse(parsed.value) : null; const o=out?.success ? out.data : null; return {stageRunId:r.id,attempt:r.attempt,status:r.status,startedAt:r.started_at,finishedAt:r.finished_at,outputVersion:o?.version ?? null,outputParseStatus:r.output_json===null?"missing":o?"valid":"invalid",sourceAssetAcquisitionStageRunId:o?.bindings.assetAcquisitionStageRunId ?? null,sourceVoiceGenerationStageRunId:o?.bindings.voiceGenerationStageRunId ?? null,duration:o?.video.durationSeconds ?? null,width:o?.video.width ?? null,height:o?.video.height ?? null,fps:o?.video.fps ?? null,encoderPreferred:o?.encoder.preferred ?? null,encoderUsed:o?.encoder.used ?? null,fallbackUsed:o?.encoder.fallbackUsed ?? null,videoArtifactId:o?.video.artifactId ?? null,videoPath:o?.video.path ?? null,videoSha256:o?.video.sha256 ?? null}; }); }
export function renderQaHistory(db: Database.Database, id: string): unknown[] { return (db.prepare("SELECT rowid,* FROM stage_runs WHERE job_id=? AND stage='render_qa' ORDER BY rowid ASC").all(id) as any[]).map(r => { const parsed=safeJson(r.output_json); const out=parsed.status === "valid" ? RenderQaOutputSchema.safeParse(parsed.value) : null; const o=out?.success ? out.data : null; return {stageRunId:r.id,attempt:r.attempt,status:r.status,startedAt:r.started_at,finishedAt:r.finished_at,outputVersion:o?.version ?? null,outputParseStatus:r.output_json===null?"missing":o?"valid":"invalid",boundRenderStageRunId:o?.bindings.renderStageRunId ?? null,verdict:o?.verdict ?? null,blockers:o?.blockers ?? [],warnings:o?.warnings ?? [],minimumFrameSsim:o?.checks.frameFidelity.minimumSsim ?? null,checks:o?.checks ?? null}; }); }
export function scriptDiagnostics(db: Database.Database, id: string): unknown {
  const hasJobsTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get());
  const job = hasJobsTable
    ? db.prepare("SELECT content_type AS contentType FROM jobs WHERE id=?").get(id) as {contentType:string}|undefined
    : undefined;
  const durationPolicy = getScriptDurationPolicy(job?.contentType ?? "short");
  let profile: ReturnType<typeof loadCreatorVoiceProfile> | undefined;
  let profileError: string | undefined;
  try {
    profile = loadCreatorVoiceProfile();
  } catch (error) {
    profileError = error instanceof Error ? error.message : String(error);
  }

  const rows = db.prepare("SELECT id,attempt,status,started_at AS startedAt,finished_at AS finishedAt,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY rowid ASC").all(id) as any[];
  return {
    creatorVoiceProfile: profile ? { status: "loaded", version: profile.version } : { status: "unavailable", error: profileError },
    packaging: diagnosePackaging({}),
    durationPolicy,
    attempts: rows.map((r) => {
      const parsed = safeJson(r.output_json);
      const output = parsed.status === "valid" ? AnyScriptGenerationOutputSchema.safeParse(parsed.value) : null;
      const value = output?.success ? output.data : null;
      const content = value?.content;
      const voiceViolations = content && profile
        ? evaluateCreatorVoiceText(content.fullNarration, profile)
        : [];
      return {
        stageRunId: r.id,
        attempt: r.attempt,
        status: r.status,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        outputVersion: value?.version ?? null,
        outputParseStatus: r.output_json === null ? "missing" : value ? "valid" : "invalid",
        diagnostics: content ? {
          hook: { text: content.hook.text, analysis: analyzeHook(content.hook.text) },
          retention: analyzeScriptRetention({ hook: content.hook, body: content.body, closing: content.closing }, profile),
          creatorVoice: {
            status: profile ? "evaluated" : "unavailable",
            version: profile?.version ?? null,
            violations: voiceViolations,
            disposition: "advisory_only_no_candidate_or_stage_rejection",
          },
        } : null,
      };
    }),
  };
}

export function resolveFinalRenderForJob(db: Database.Database, id: string): any { const job=db.prepare("SELECT id FROM jobs WHERE id=?").get(id); if(!job) return {resolved:false,reason:"Job not found"}; const approvalStage=db.prepare("SELECT rowid,* FROM stage_runs WHERE job_id=? AND stage='final_approval' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(id) as any; if(!approvalStage) return {resolved:false,reason:"Completed final approval stage is unavailable"}; const approval=db.prepare("SELECT * FROM approvals WHERE job_id=? AND stage='final_approval' AND stage_run_id=? AND status='approved'").get(id,approvalStage.id) as any; if(!approval) return {resolved:false,reason:"Approved final approval is not bound to the completed stage"}; const qa=db.prepare("SELECT rowid,* FROM stage_runs WHERE job_id=? AND stage='render_qa' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(id,approvalStage.rowid) as any; if(!qa) return {resolved:false,reason:"Completed render QA lineage is unavailable"}; const qaRaw=safeJson(qa.output_json); const qaParsed=qaRaw.status === "valid" ? RenderQaOutputSchema.safeParse(qaRaw.value) : null; if(!qaParsed?.success || qaParsed.data.verdict!=="pass") return {resolved:false,reason:"Render QA did not provide a proven PASS result"}; const renderId=qaParsed.data.bindings.renderStageRunId; const render=db.prepare("SELECT rowid,* FROM stage_runs WHERE id=? AND job_id=? AND stage='render' AND status='completed'").get(renderId,id) as any; if(!render) return {resolved:false,reason:"Bound completed render is unavailable"}; const roRaw=safeJson(render.output_json); const ro=roRaw.status === "valid" ? AnyRenderOutputSchema.safeParse(roRaw.value) : null; if(!ro?.success) return {resolved:false,reason:"Bound render output is invalid"}; const ar=getRegisteredArtifact(db,ro.data.video.artifactId); if(!ar||ar.job_id!==id||ar.stage!=="render"||ar.kind!=="render_video"||ar.path!==ro.data.video.path) return {resolved:false,reason:"Bound render video artifact is unavailable"}; try { resolveRegisteredArtifactPath(ar); } catch { return {resolved:false,reason:"Bound render video artifact path is unsafe"}; } return {resolved:true,finalApprovalStageRunId:approvalStage.id,finalApprovalId:approval.id,renderQaStageRunId:qa.id,renderStageRunId:render.id,renderAttempt:render.attempt,artifact:{id:ar.id,kind:ar.kind,path:ar.path,sizeBytes:ro.data.video.sizeBytes,sha256:ar.sha256},media:{duration:ro.data.video.durationSeconds,width:ro.data.video.width,height:ro.data.video.height,fps:ro.data.video.fps,codec:ro.data.video.videoCodec},contentUrl:`/api/artifacts/${encodeURIComponent(ar.id)}/content`}; }
