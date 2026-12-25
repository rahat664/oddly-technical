import type Database from "better-sqlite3";

import {
    PipelineStageSchema,
    type PipelineStage,
} from "../core/pipeline-stage.js";

interface ActiveStageRow {
    id: string;
    output_json: string | null;
    current_stage: string | null;
    job_status: string;
}

export function saveRunningStageOutput(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
    output: unknown,
): void {
    const validatedStage =
        PipelineStageSchema.parse(stage);

    const serializedOutput =
        JSON.stringify(output);

    if (serializedOutput === undefined) {
        throw new Error(
            "Stage output could not be serialized",
        );
    }

    const transaction = db.transaction(
        (): void => {
            const row = db
                .prepare(`
                    SELECT
                        sr.id,
                        sr.output_json,
                        j.current_stage,
                        j.status AS job_status
                    FROM stage_runs sr
                    INNER JOIN jobs j
                        ON j.id = sr.job_id
                    WHERE sr.job_id = ?
                      AND sr.stage = ?
                      AND sr.status = 'running'
                    ORDER BY sr.rowid DESC
                    LIMIT 1
                `)
                .get(
                    jobId,
                    validatedStage,
                ) as ActiveStageRow | undefined;

            if (!row) {
                throw new Error(
                    `No running stage found: ${validatedStage}`,
                );
            }

            if (
                row.current_stage !==
                validatedStage
            ) {
                throw new Error(
                    `Stage ${validatedStage} is not the job's active stage. Current stage: ${row.current_stage ?? "none"}`,
                );
            }

            if (
                row.job_status !==
                "running"
            ) {
                throw new Error(
                    `Stage output cannot be saved while job status is '${row.job_status}'`,
                );
            }

            if (row.output_json !== null) {
                throw new Error(
                    `Stage output already exists for ${validatedStage}. Existing output cannot be overwritten.`,
                );
            }

            const result = db
                .prepare(`
                    UPDATE stage_runs
                    SET output_json = @outputJson
                    WHERE id = @stageRunId
                      AND status = 'running'
                      AND output_json IS NULL
                `)
                .run({
                    stageRunId: row.id,
                    outputJson:
                    serializedOutput,
                });

            if (result.changes !== 1) {
                throw new Error(
                    "Failed to persist stage output because the stage state changed",
                );
            }
        },
    );

    transaction();
}