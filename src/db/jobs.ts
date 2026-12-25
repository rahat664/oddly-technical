import { randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

import {
    CreateJobInputSchema,
    JobStatusSchema,
    type CreateJobInput,
    type JobRecord,
    type JobStatus,
} from "../core/job.js";

import {
    assertJobTransition,
} from "../core/job-state.js";

export function createJob(
    db: Database.Database,
    input: CreateJobInput,
): JobRecord {
    const validated =
        CreateJobInputSchema.parse(input);

    const jobId = randomUUID();

    const insertJob = db.prepare(`
        INSERT INTO jobs (
            id,
            brand_id,
            content_type,
            topic,
            status,
            current_stage
        )
        VALUES (
                   @id,
                   @brandId,
                   @contentType,
                   @topic,
                   'created',
                   NULL
               )
    `);

    const insertEvent = db.prepare(`
        INSERT INTO events (
            job_id,
            type,
            payload_json
        )
        VALUES (
                   @jobId,
                   'job_created',
                   @payloadJson
               )
    `);

    const getJob = db.prepare(`
        SELECT
            id,
            brand_id,
            content_type,
            topic,
            status,
            current_stage,
            created_at,
            updated_at
        FROM jobs
        WHERE id = ?
    `);

    const transaction = db.transaction(
        (): JobRecord => {
            insertJob.run({
                id: jobId,
                brandId: validated.brandId,
                contentType: validated.contentType,
                topic: validated.topic,
            });

            insertEvent.run({
                jobId,
                payloadJson: JSON.stringify({
                    contentType: validated.contentType,
                    topic: validated.topic,
                }),
            });

            const row = getJob.get(
                jobId,
            ) as JobRecord | undefined;

            if (!row) {
                throw new Error(
                    "Job was inserted but could not be read back",
                );
            }

            return row;
        },
    );

    return transaction();
}

export function getJobById(
    db: Database.Database,
    jobId: string,
): JobRecord | undefined {
    return db
        .prepare(`
            SELECT
                id,
                brand_id,
                content_type,
                topic,
                status,
                current_stage,
                created_at,
                updated_at
            FROM jobs
            WHERE id = ?
        `)
        .get(jobId) as JobRecord | undefined;
}

/**
 * Direct job transitions are intentionally restricted.
 *
 * Pipeline-owned statuses such as:
 * - running
 * - waiting_approval
 * - completed
 *
 * must only be changed by the pipeline engine.
 *
 * This function currently exists only for explicit cancellation.
 */
export interface TransitionJobInput {
    jobId: string;
    targetStatus: JobStatus;

    /**
     * Kept temporarily for backwards compatibility with older callers.
     * Pipeline stages must never be mutated through transitionJob().
     */
    currentStage?: string | null;
}

export function transitionJob(
    db: Database.Database,
    input: TransitionJobInput,
): JobRecord {
    const targetStatus =
        JobStatusSchema.parse(
            input.targetStatus,
        );

    if (input.currentStage !== undefined) {
        throw new Error(
            "Direct currentStage mutation is not allowed. Pipeline stages are managed by the pipeline engine.",
        );
    }

    if (targetStatus !== "cancelled") {
        throw new Error(
            `Direct transition to '${targetStatus}' is not allowed. Only cancellation may use transitionJob().`,
        );
    }

    const transaction = db.transaction(
        (): JobRecord => {
            const currentJob =
                getJobById(
                    db,
                    input.jobId,
                );

            if (!currentJob) {
                throw new Error(
                    `Job not found: ${input.jobId}`,
                );
            }

            assertJobTransition(
                currentJob.status,
                targetStatus,
            );

            const activeStageRows =
                db.prepare(`
                    SELECT
                        id,
                        stage
                    FROM stage_runs
                    WHERE job_id = ?
                      AND status = 'running'
                `).all(
                    input.jobId,
                ) as Array<{
                    id: string;
                    stage: string;
                }>;

            const blockedStages =
                db.prepare(`
                    UPDATE stage_runs
                    SET
                        status = 'blocked',
                        error = CASE
                            WHEN error IS NULL
                            THEN 'Job cancelled'
                            ELSE error
                        END,
                        finished_at = COALESCE(
                            finished_at,
                            CURRENT_TIMESTAMP
                        )
                    WHERE job_id = ?
                      AND status = 'running'
                `).run(
                    input.jobId,
                );

            if (
                blockedStages.changes !==
                activeStageRows.length
            ) {
                throw new Error(
                    "Failed to terminate all active stage runs during cancellation",
                );
            }

            const updateResult =
                db.prepare(`
                    UPDATE jobs
                    SET
                        status = @targetStatus,
                        current_stage = NULL,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = @jobId
                      AND status = @currentStatus
                `).run({
                    jobId:
                    input.jobId,
                    currentStatus:
                    currentJob.status,
                    targetStatus,
                });

            if (updateResult.changes !== 1) {
                throw new Error(
                    "Job state changed concurrently. Transition aborted.",
                );
            }

            db.prepare(`
                INSERT INTO events (
                    job_id,
                    type,
                    payload_json
                )
                VALUES (
                    @jobId,
                    'job_status_changed',
                    @payloadJson
                )
            `).run({
                jobId:
                input.jobId,

                payloadJson:
                    JSON.stringify({
                        from:
                        currentJob.status,
                        to:
                        targetStatus,
                        previousStage:
                        currentJob.current_stage,
                        terminatedStageRuns:
                            activeStageRows.map(
                                (row) => ({
                                    id:
                                    row.id,
                                    stage:
                                    row.stage,
                                }),
                            ),
                        source:
                            "direct_cancellation",
                    }),
            });

            const updatedJob =
                getJobById(
                    db,
                    input.jobId,
                );

            if (!updatedJob) {
                throw new Error(
                    "Updated job could not be read back",
                );
            }

            return updatedJob;
        },
    );

    return transaction();
}