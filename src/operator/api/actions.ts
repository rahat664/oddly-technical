import type Database from "better-sqlite3";
import { z } from "zod";
import { decideCurrentApproval, advancePipelineStage, retryCurrentStage, reworkRenderQaToRender, RENDER_REWORK_REASONS } from "../../db/stages.js";
import { PipelineStageSchema, type PipelineStage } from "../../core/pipeline-stage.js";
import { getJobById } from "../../db/jobs.js";
import { StageExecutionManager, isExecutableStage } from "./stage-execution.js";
import { OrchestrationManager } from "./orchestration.js";
import { submitManualScript } from "../../core/manual-script-submission.js";
import { reviewOperatorResearchClaim, type ResearchClaimReviewDecision } from "../../core/operator-research-claim-review.js";
import { interruptOrphanedResearchDiscovery } from "../../db/research-discovery-recovery.js";
import { recoverOrphanedAssetPlanning, type AssetPlanningWorkerInspection } from "../../db/asset-planning-recovery.js";
import { recoverFailedResearchExecution, type ResearchWorkerInspection } from "../../db/operator-research-execution-recovery.js";
import type { OperatorPrincipal } from "./auth.js";

const ApprovalDecisionSchema = z.object({ stageRunId:z.string().min(1), approvalId:z.string().min(1), decision:z.enum(["approved","rejected"]), note:z.string().max(4000) }).strict();
const AdvanceSchema = z.object({ stage:z.string().min(1), stageRunId:z.string().min(1) }).strict();
const RetrySchema = z.object({ stage:z.string().min(1), stageRunId:z.string().min(1), confirmed:z.literal(true) }).strict();
const ReworkSchema = z.object({ stageRunId:z.string().min(1), sourceRenderStageRunId:z.string().min(1), reason:z.enum(RENDER_REWORK_REASONS), confirmed:z.literal(true) }).strict();
const RunStageSchema = z.object({ stage:z.string().min(1), stageRunId:z.string().min(1), confirmed:z.literal(true) }).strict();
const OrchestrationStartSchema = z.object({ stage:z.string().min(1), stageRunId:z.string().min(1), confirmed:z.literal(true) }).strict();
const OrchestrationIdSchema = z.object({ orchestrationId:z.string().uuid() }).strict();
const ResearchClaimReviewSchema=z.object({stageRunId:z.string().uuid(),verificationRunId:z.string().uuid(),groupId:z.string().min(1).max(200),decision:z.enum(["accept_for_normal_verification","reject_ambiguous","require_clarification"]),rationale:z.string().min(12).max(2000),supersedesReviewId:z.string().uuid().optional()}).strict();
const ResearchDiscoveryRecoverySchema=z.object({stageRunId:z.string().uuid(),discoveryRunId:z.string().uuid(),expectedCreatedAt:z.string().min(1).max(40),confirmedNoActiveWorker:z.literal(true)}).strict();
const AssetPlanningRecoverySchema=z.object({jobId:z.string().uuid(),stageRunId:z.string().uuid(),expectedStartedAt:z.string().min(1).max(40),confirmedJobId:z.string().uuid(),confirmedNoActiveWorker:z.literal(true)}).strict();
const FailedResearchExecutionRecoverySchema=z.object({stageRunId:z.string().uuid(),executionId:z.string().uuid(),expectedExecutionFinishedAt:z.string().min(1).max(40),confirmedNoActiveWorker:z.literal(true),confirmation:z.literal("RECOVER FAILED RESEARCH EXECUTION")}).strict();
export function parseApprovalDecision(value: unknown){return ApprovalDecisionSchema.parse(value);}
export function parseAdvance(value: unknown){return AdvanceSchema.parse(value);}
export function parseRetry(value: unknown){return RetrySchema.parse(value);}
export function parseRenderQaRework(value: unknown){return ReworkSchema.parse(value);}
export function parseRunStage(value: unknown){return RunStageSchema.parse(value);}
export function applyApprovalDecision(db: Database.Database, jobId: string, value: unknown, operator: OperatorPrincipal){const payload=parseApprovalDecision(value);decideCurrentApproval(db,jobId,payload.decision,payload.note,payload.approvalId,payload.stageRunId,operator);const job=getJobById(db,jobId);if(!job)throw new Error("Job no longer exists");return {job,decision:payload.decision,approvalId:payload.approvalId,stageRunId:payload.stageRunId,decidedByOperatorId:operator.id};}
export function applyManualScriptSubmission(db:Database.Database,jobId:string,value:unknown,operator:OperatorPrincipal){return submitManualScript(db,jobId,value,operator);}
export function applyResearchClaimReview(db:Database.Database,jobId:string,value:unknown,operator:OperatorPrincipal){const payload=ResearchClaimReviewSchema.parse(value);const {supersedesReviewId,...review}=payload;return reviewOperatorResearchClaim(db,{...review,jobId,decision:payload.decision as ResearchClaimReviewDecision,...(supersedesReviewId?{supersedesReviewId}:{}),operator});}
export function applyResearchDiscoveryRecovery(db:Database.Database,jobId:string,value:unknown,operator:OperatorPrincipal){const payload=ResearchDiscoveryRecoverySchema.parse(value);return interruptOrphanedResearchDiscovery(db,{...payload,jobId,operator});}
export function applyAssetPlanningRecovery(db:Database.Database,jobId:string,value:unknown,operator:OperatorPrincipal,inspectWorkers?:(jobId:string)=>AssetPlanningWorkerInspection){const payload=AssetPlanningRecoverySchema.parse(value);if(payload.jobId!==jobId||payload.confirmedJobId!==jobId)throw new Error("asset_planning_recovery_job_confirmation_mismatch");return recoverOrphanedAssetPlanning(db,{...payload,operator,...(inspectWorkers?{inspectWorkers}:{})});}
export function applyFailedResearchExecutionRecovery(db:Database.Database,jobId:string,value:unknown,operator:OperatorPrincipal,inspectWorkers?:(jobId:string,stageRunId:string)=>ResearchWorkerInspection){if(operator.role!=="admin")throw new Error("administrator_required");const payload=FailedResearchExecutionRecoverySchema.parse(value);return recoverFailedResearchExecution(db,{...payload,jobId,operator,...(inspectWorkers?{inspectWorkers}:{})});}
export function applyAdvance(db: Database.Database, jobId: string, value: unknown){const payload=parseAdvance(value);const job=advancePipelineStage(db,jobId,payload.stage as PipelineStage,payload.stageRunId);return {job,stage:payload.stage,stageRunId:payload.stageRunId};}
export function applyRetry(db: Database.Database, jobId: string, value: unknown){const payload=parseRetry(value);const stage=PipelineStageSchema.parse(payload.stage);const job=retryCurrentStage(db,jobId,stage,payload.stageRunId);return {job,stage,stageRunId:payload.stageRunId};}
export function applyRenderQaRework(db: Database.Database, jobId: string, value: unknown){const payload=parseRenderQaRework(value);const job=reworkRenderQaToRender(db,jobId,payload.reason,payload.stageRunId,payload.sourceRenderStageRunId);return {job,reason:payload.reason,stageRunId:payload.stageRunId,sourceRenderStageRunId:payload.sourceRenderStageRunId};}
export async function applyRunStage(manager: StageExecutionManager, jobId: string, value: unknown){const payload=parseRunStage(value);if(!isExecutableStage(payload.stage)) throw new Error(`Stage is not supported for operator execution: ${payload.stage}`);const execution=await manager.start(jobId,payload.stage,payload.stageRunId);return {execution};}
export async function applyOrchestrationStart(manager:OrchestrationManager,jobId:string,value:unknown){const payload=OrchestrationStartSchema.parse(value);return {orchestration:await manager.start(jobId,payload.stage,payload.stageRunId,payload.confirmed)};}
export async function applyOrchestrationResume(manager:OrchestrationManager,jobId:string,value:unknown){const payload=OrchestrationIdSchema.parse(value);return {orchestration:await manager.resume(jobId,payload.orchestrationId)};}
export function applyOrchestrationPause(manager:OrchestrationManager,jobId:string,value:unknown){const payload=OrchestrationIdSchema.parse(value);return {orchestration:manager.pause(jobId,payload.orchestrationId)};}
