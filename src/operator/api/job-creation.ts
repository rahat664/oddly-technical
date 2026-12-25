import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { createJob, getJobById } from "../../db/jobs.js";
import { startPipeline } from "../../db/stages.js";
import type { OperatorPrincipal } from "./auth.js";

export const CreateOperatorJobRequestSchema = z.object({
  requestId: z.string().uuid(),
  topic: z.string().trim().min(3).max(500),
  contentMode: z.enum(["standalone_short", "long_form_documentary", "repurposed_short"]),
  language: z.literal("en"),
  targetDurationSeconds: z.number().int().min(15).max(480),
  aspectRatio: z.enum(["9:16", "16:9"]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  creativeInstructions: z.string().trim().max(2000).default(""),
  parentVideoReference: z.string().trim().max(200).optional(),
}).strict();

export type CreateOperatorJobRequest = z.infer<typeof CreateOperatorJobRequestSchema>;
export class JobCreationError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); this.name = "JobCreationError"; }
}
function publicJob(job: NonNullable<ReturnType<typeof getJobById>>) {
  return { id: job.id, brandId: job.brand_id, contentType: job.content_type, topic: job.topic, status: job.status,
    currentStage: job.current_stage, createdAt: job.created_at, updatedAt: job.updated_at };
}

function assertParentIsVerifiedPublishedLongForm(db: Database.Database, reference: string): void {
  const exists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publishing_deliveries'").get());
  if (!exists) throw new JobCreationError("parent_video_not_verified", "The referenced parent is not a verified public long-form delivery.");
  const row = db.prepare(`SELECT d.remote_video_id,d.status,d.visibility,d.verified_at,d.verified_remote_json,j.content_type,j.status AS job_status
    FROM publishing_deliveries d JOIN jobs j ON j.id=d.job_id WHERE d.remote_video_id=?`).get(reference) as {
      remote_video_id: string | null; status: string; visibility: string; verified_at: string | null; verified_remote_json: string | null; content_type: string; job_status: string;
    } | undefined;
  if (!row || row.content_type !== "long_form" || row.job_status !== "completed" || row.status !== "published" || row.visibility !== "public" || !row.verified_at || !row.verified_remote_json)
    throw new JobCreationError("parent_video_not_verified", "The parent must be a completed long-form job with a provider-verified public delivery.");
  let evidence: unknown;
  try { evidence = JSON.parse(row.verified_remote_json); } catch { throw new JobCreationError("parent_video_verification_invalid", "The parent delivery verification record is invalid."); }
  const value = evidence as Record<string, unknown>;
  const returnedId = value.videoId ?? value.remoteVideoId ?? value.id;
  const published = value.privacyStatus === "public" || value.visibility === "public" || value.publishStatus === "published" || value.publish_status === "published";
  if (returnedId !== reference || !published) throw new JobCreationError("parent_video_not_verified", "Provider evidence does not positively confirm this exact parent video as public.");
}

export function createOperatorJob(db: Database.Database, raw: unknown, operator: OperatorPrincipal) {
  if (operator.role !== "admin") throw new JobCreationError("administrator_required", "An authenticated administrator is required to create a job.", 403);
  const input = CreateOperatorJobRequestSchema.parse(raw);
  const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");

  if (input.contentMode === "repurposed_short") {
    if (!input.parentVideoReference) throw new JobCreationError("parent_video_required", "Choose the exact verified public long-form parent video.", 400);
    assertParentIsVerifiedPublishedLongForm(db, input.parentVideoReference);
    throw new JobCreationError("repurposed_short_pipeline_unavailable", "The parent is eligible, but automatic clip selection, vertical reframing, and Shorts generation are not installed. No job was created.");
  }
  if (input.contentMode === "long_form_documentary") {
    if (input.targetDurationSeconds < 420 || input.targetDurationSeconds > 480 || input.aspectRatio !== "16:9" || input.width !== 1920 || input.height !== 1080)
      throw new JobCreationError("long_form_spec_invalid", "Long-form jobs require 420–480 seconds and 1920x1080 at 16:9.", 400);
    throw new JobCreationError("long_form_pipeline_unavailable", "The current script and render pipeline does not support 7–8 minute 16:9 documentaries. No job was created.");
  }
  if (input.targetDurationSeconds < 15 || input.targetDurationSeconds > 45 || input.aspectRatio !== "9:16" || input.width !== 1080 || input.height !== 1920)
    throw new JobCreationError("short_spec_invalid", "Standalone Shorts require 15–45 seconds and 1080x1920 at 9:16.", 400);

  return db.transaction(() => {
    const prior = db.prepare("SELECT payload_json FROM events WHERE type='operator_job_creation_requested' AND json_valid(payload_json) AND json_extract(payload_json,'$.requestId')=? LIMIT 1").get(input.requestId) as { payload_json: string } | undefined;
    if (prior) {
      let payload: any;
      try { payload = JSON.parse(prior.payload_json); } catch { throw new JobCreationError("job_creation_record_inconsistent", "The prior job submission record is invalid.", 409); }
      if (payload.operatorId !== operator.id || payload.requestHash !== requestHash)
        throw new JobCreationError("job_creation_idempotency_conflict", "This submission key was already used for a different request.", 409);
      const existing = getJobById(db, String(payload.jobId));
      if (!existing) throw new JobCreationError("job_creation_record_inconsistent", "The prior job submission record is inconsistent.", 409);
      return { job: publicJob(existing), created: false };
    }

    const created = createJob(db, { brandId: "oddly-technical", contentType: "short", topic: input.topic });
    const job = startPipeline(db, created.id);
    db.prepare("INSERT INTO events (job_id,type,payload_json) VALUES (?,?,?)").run(job.id, "operator_job_creation_requested", JSON.stringify({
      requestId: input.requestId, requestHash, jobId: job.id, operatorId: operator.id, operatorUsername: operator.username,
      productionSpec: {
        contentMode: input.contentMode, language: input.language, targetDurationSeconds: input.targetDurationSeconds,
        aspectRatio: input.aspectRatio, width: input.width, height: input.height,
        creativeInstructions: input.creativeInstructions,
      },
    }));
    return { job: publicJob(job), created: true };
  }).immediate();
}
