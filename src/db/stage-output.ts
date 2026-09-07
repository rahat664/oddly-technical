import type Database from "better-sqlite3";

export function saveRunningStageOutput(
    db: Database.Database,
    jobId: string,
    stage: string,
    output: unknown,
): void {
    const row = db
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
        ) as
        | { id: string }
        | undefined;

    if (!row) {
        throw new Error(
            `No running stage found: ${stage}`,
        );
    }

    const result = db
        .prepare(`
      UPDATE stage_runs
      SET output_json = ?
      WHERE id = ?
        AND status = 'running'
    `)
        .run(
            JSON.stringify(output),
            row.id,
        );

    if (
        result.changes !== 1
    ) {
        throw new Error(
            "Failed to persist stage output",
        );
    }
}