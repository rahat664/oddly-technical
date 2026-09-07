import { randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

import {
    INITIAL_PIPELINE_STAGE,
    PipelineStageSchema,
    getNextStage,
    isApprovalStage,
    type PipelineStage,
} from "../core/pipeline-stage.js";

import {
    assertJobTransition,
} from "../core/job-state.js";

import {
    getJobById,
} from "./jobs.js";

import type {
    JobRecord,
    JobStatus,
} from "../core/job.js";

interface StageRunRow {
    id: string;
}

interface ApprovalRow {
    id: string;
    status:
        | "pending"
        | "approved"
        | "rejected";
}

function insertEvent(
    db: Database.Database,
    jobId: string,
    type: string,
    payload: unknown,
): void {
    db.prepare(`
    INSERT INTO events (
      job_id,
      type,
      payload_json
    )
    VALUES (?, ?, ?)
  `).run(
        jobId,
        type,
        JSON.stringify(payload),
    );
}

function createStageRun(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): void {
    db.prepare(`
    INSERT INTO stage_runs (
      id,
      job_id,
      stage,
      status,
      attempt,
      started_at
    )
    VALUES (
      @id,
      @jobId,
      @stage,
      'running',
      1,
      CURRENT_TIMESTAMP
    )
  `).run({
        id: randomUUID(),
        jobId,
        stage,
    });
}

function createApproval(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): void {
    db.prepare(`
    INSERT INTO approvals (
      id,
      job_id,
      stage,
      status
    )
    VALUES (
      @id,
      @jobId,
      @stage,
      'pending'
    )
  `).run({
        id: randomUUID(),
        jobId,
        stage,
    });
}

function getRunningStageRun(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): StageRunRow | undefined {
    return db
        .prepare(`
      SELECT id
      FROM stage_runs
      WHERE job_id = ?
        AND stage = ?
        AND status = 'running'
      ORDER BY rowid DESC
      LIMIT 1
    `)
        .get(
            jobId,
            stage,
        ) as StageRunRow | undefined;
}

function getLatestApproval(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): ApprovalRow | undefined {
    return db
        .prepare(`
      SELECT
        id,
        status
      FROM approvals
      WHERE job_id = ?
        AND stage = ?
      ORDER BY rowid DESC
      LIMIT 1
    `)
        .get(
            jobId,
            stage,
        ) as ApprovalRow | undefined;
}

function validateApprovalBeforeLeavingStage(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): void {
    if (!isApprovalStage(stage)) {
        return;
    }

    const approval =
        getLatestApproval(
            db,
            jobId,
            stage,
        );

    if (!approval) {
        throw new Error(
            `Approval record missing for stage: ${stage}`,
        );
    }

    if (approval.status === "pending") {
        throw new Error(
            `Approval required before leaving stage: ${stage}`,
        );
    }

    if (approval.status === "rejected") {
        throw new Error(
            `Approval was rejected for stage: ${stage}`,
        );
    }
}

function assertJobStatusChange(
    from: JobStatus,
    to: JobStatus,
): void {
    if (from === to) {
        return;
    }

    assertJobTransition(from, to);
}

export function startPipeline(
    db: Database.Database,
    jobId: string,
): JobRecord {
    const transaction = db.transaction(
        (): JobRecord => {
            const job = getJobById(
                db,
                jobId,
            );

            if (!job) {
                throw new Error(
                    `Job not found: ${jobId}`,
                );
            }

            if (job.status !== "created") {
                throw new Error(
                    `Pipeline can only start from created status. Current status: ${job.status}`,
                );
            }

            if (job.current_stage !== null) {
                throw new Error(
                    `Pipeline already has a current stage: ${job.current_stage}`,
                );
            }

            assertJobTransition(
                "created",
                "running",
            );

            const result = db
                .prepare(`
          UPDATE jobs
          SET
            status = 'running',
            current_stage = @stage,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = @jobId
            AND status = 'created'
            AND current_stage IS NULL
        `)
                .run({
                    jobId,
                    stage:
                    INITIAL_PIPELINE_STAGE,
                });

            if (result.changes !== 1) {
                throw new Error(
                    "Pipeline start aborted because job state changed",
                );
            }

            createStageRun(
                db,
                jobId,
                INITIAL_PIPELINE_STAGE,
            );

            insertEvent(
                db,
                jobId,
                "pipeline_started",
                {
                    stage:
                    INITIAL_PIPELINE_STAGE,
                },
            );

            const updated =
                getJobById(
                    db,
                    jobId,
                );

            if (!updated) {
                throw new Error(
                    "Started job could not be read back",
                );
            }

            return updated;
        },
    );

    return transaction();
}

export function advancePipelineStage(
    db: Database.Database,
    jobId: string,
): JobRecord {
    const transaction = db.transaction(
        (): JobRecord => {
            const job = getJobById(
                db,
                jobId,
            );

            if (!job) {
                throw new Error(
                    `Job not found: ${jobId}`,
                );
            }

            if (!job.current_stage) {
                throw new Error(
                    "Job has no active pipeline stage",
                );
            }

            const currentStage =
                PipelineStageSchema.parse(
                    job.current_stage,
                );

            validateApprovalBeforeLeavingStage(
                db,
                jobId,
                currentStage,
            );

            const runningStage =
                getRunningStageRun(
                    db,
                    jobId,
                    currentStage,
                );

            if (!runningStage) {
                throw new Error(
                    `No running stage record found for: ${currentStage}`,
                );
            }

            const nextStage =
                getNextStage(
                    currentStage,
                );

            db.prepare(`
        UPDATE stage_runs
        SET
          status = 'completed',
          finished_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND status = 'running'
      `).run(
                runningStage.id,
            );

            if (nextStage === null) {
                assertJobStatusChange(
                    job.status,
                    "completed",
                );

                const result = db
                    .prepare(`
            UPDATE jobs
            SET
              status = 'completed',
              current_stage = NULL,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = @jobId
              AND status = @currentStatus
              AND current_stage = @currentStage
          `)
                    .run({
                        jobId,
                        currentStatus:
                        job.status,
                        currentStage,
                    });

                if (result.changes !== 1) {
                    throw new Error(
                        "Pipeline completion aborted because job state changed",
                    );
                }

                insertEvent(
                    db,
                    jobId,
                    "pipeline_completed",
                    {
                        completedStage:
                        currentStage,
                    },
                );

                const completedJob =
                    getJobById(
                        db,
                        jobId,
                    );

                if (!completedJob) {
                    throw new Error(
                        "Completed job could not be read back",
                    );
                }

                return completedJob;
            }

            const nextJobStatus: JobStatus =
                isApprovalStage(nextStage)
                    ? "waiting_approval"
                    : "running";

            assertJobStatusChange(
                job.status,
                nextJobStatus,
            );

            const updateResult = db
                .prepare(`
          UPDATE jobs
          SET
            status = @nextStatus,
            current_stage = @nextStage,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = @jobId
            AND status = @currentStatus
            AND current_stage = @currentStage
        `)
                .run({
                    jobId,
                    currentStatus:
                    job.status,
                    currentStage,
                    nextStatus:
                    nextJobStatus,
                    nextStage,
                });

            if (updateResult.changes !== 1) {
                throw new Error(
                    "Stage advance aborted because job state changed",
                );
            }

            createStageRun(
                db,
                jobId,
                nextStage,
            );

            if (
                isApprovalStage(
                    nextStage,
                )
            ) {
                createApproval(
                    db,
                    jobId,
                    nextStage,
                );
            }

            insertEvent(
                db,
                jobId,
                "pipeline_stage_advanced",
                {
                    from: currentStage,
                    to: nextStage,
                    jobStatus:
                    nextJobStatus,
                },
            );

            const updated =
                getJobById(
                    db,
                    jobId,
                );

            if (!updated) {
                throw new Error(
                    "Advanced job could not be read back",
                );
            }

            return updated;
        },
    );

    return transaction();
}

export function decideCurrentApproval(
    db: Database.Database,
    jobId: string,
    decision:
        | "approved"
        | "rejected",
    note?: string,
): void {
    const transaction = db.transaction(
        (): void => {
            const job = getJobById(
                db,
                jobId,
            );

            if (!job) {
                throw new Error(
                    `Job not found: ${jobId}`,
                );
            }

            if (
                job.status !==
                "waiting_approval"
            ) {
                throw new Error(
                    `Job is not waiting for approval. Current status: ${job.status}`,
                );
            }

            if (!job.current_stage) {
                throw new Error(
                    "Job has no current stage",
                );
            }

            const stage =
                PipelineStageSchema.parse(
                    job.current_stage,
                );

            if (!isApprovalStage(stage)) {
                throw new Error(
                    `Current stage is not an approval stage: ${stage}`,
                );
            }

            const approval =
                getLatestApproval(
                    db,
                    jobId,
                    stage,
                );

            if (!approval) {
                throw new Error(
                    `Approval record missing for stage: ${stage}`,
                );
            }

            if (
                approval.status !==
                "pending"
            ) {
                throw new Error(
                    `Approval already decided: ${approval.status}`,
                );
            }

            db.prepare(`
        UPDATE approvals
        SET
          status = @decision,
          note = @note,
          decided_at = CURRENT_TIMESTAMP
        WHERE id = @id
          AND status = 'pending'
      `).run({
                id: approval.id,
                decision,
                note: note ?? null,
            });

            insertEvent(
                db,
                jobId,
                "approval_decided",
                {
                    stage,
                    decision,
                    note: note ?? null,
                },
            );
        },
    );

    transaction();
}