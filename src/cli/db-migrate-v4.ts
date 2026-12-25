import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
    getDatabasePath,
    openDatabase,
} from "../db/database.js";

function timestamp(): string {
    return new Date()
        .toISOString()
        .replaceAll(":", "-")
        .replaceAll(".", "-");
}

async function main(): Promise<void> {
    const databasePath =
        getDatabasePath();

    if (
        !fs.existsSync(
            databasePath,
        )
    ) {
        throw new Error(
            `Database not found: ${databasePath}`,
        );
    }

    const backupDirectory =
        path.resolve(
            process.cwd(),
            "data",
            "backups",
        );

    fs.mkdirSync(
        backupDirectory,
        {
            recursive: true,
        },
    );

    const backupPath =
        path.join(
            backupDirectory,
            `harness-before-v4-${timestamp()}.db`,
        );

    console.log(
        `Database: ${databasePath}`,
    );

    /*
     * Do NOT use openDatabase() here.
     * It would run schema migration before backup.
     */
    const sourceDb =
        new Database(
            databasePath,
            {
                readonly: false,
            },
        );

    try {
        sourceDb.pragma(
            "foreign_keys = ON",
        );

        const beforeVersion =
            sourceDb.pragma(
                "user_version",
                {
                    simple: true,
                },
            ) as number;

        console.log(
            `Schema before migration: v${beforeVersion}`,
        );

        if (
            beforeVersion > 4
        ) {
            throw new Error(
                `Database is newer than expected: v${beforeVersion}`,
            );
        }

        console.log(
            `Creating backup: ${backupPath}`,
        );

        await sourceDb.backup(
            backupPath,
        );

        if (
            !fs.existsSync(
                backupPath,
            )
        ) {
            throw new Error(
                "Backup file was not created",
            );
        }

        const backupStats =
            fs.statSync(
                backupPath,
            );

        if (
            backupStats.size === 0
        ) {
            throw new Error(
                "Backup file is empty",
            );
        }

        console.log(
            `Backup complete: ${backupStats.size} bytes`,
        );
    } finally {
        sourceDb.close();
    }

    /*
     * openDatabase() now runs initializeSchema(),
     * which performs v3 → v4 migration.
     */
    const migratedDb =
        openDatabase();

    try {
        const afterVersion =
            migratedDb.pragma(
                "user_version",
                {
                    simple: true,
                },
            ) as number;

        console.log(
            `Schema after migration: v${afterVersion}`,
        );

        if (
            afterVersion !== 4
        ) {
            throw new Error(
                `Expected schema v4, got v${afterVersion}`,
            );
        }

        const integrity =
            migratedDb.pragma(
                "integrity_check",
                {
                    simple: true,
                },
            ) as string;

        console.log(
            `Integrity check: ${integrity}`,
        );

        if (
            integrity !== "ok"
        ) {
            throw new Error(
                `SQLite integrity check failed: ${integrity}`,
            );
        }

        const foreignKeyIssues =
            migratedDb.pragma(
                "foreign_key_check",
            ) as unknown[];

        console.log(
            `Foreign-key issues: ${foreignKeyIssues.length}`,
        );

        if (
            foreignKeyIssues.length >
            0
        ) {
            throw new Error(
                "Foreign-key validation failed",
            );
        }

        const approvalColumns =
            migratedDb
                .prepare(`
                    PRAGMA table_info(approvals)
                `)
                .all() as Array<{
                name: string;
            }>;

        const hasStageRunId =
            approvalColumns.some(
                (column) =>
                    column.name ===
                    "stage_run_id",
            );

        if (!hasStageRunId) {
            throw new Error(
                "approvals.stage_run_id is missing",
            );
        }

        console.log(
            "approvals.stage_run_id: present",
        );

        const indexes =
            migratedDb
                .prepare(`
                    SELECT
                        name
                    FROM sqlite_master
                    WHERE type = 'index'
                `)
                .all() as Array<{
                name: string;
            }>;

        const indexNames =
            new Set(
                indexes.map(
                    (row) =>
                        row.name,
                ),
            );

        for (
            const expectedIndex of [
            "idx_stage_runs_one_running_per_job",
            "idx_approvals_one_per_stage_run",
            "idx_approvals_stage_run",
        ]
            ) {
            if (
                !indexNames.has(
                    expectedIndex,
                )
            ) {
                throw new Error(
                    `Missing expected index: ${expectedIndex}`,
                );
            }

            console.log(
                `${expectedIndex}: present`,
            );
        }

        const duplicateRunning =
            migratedDb
                .prepare(`
                    SELECT
                        job_id,
                        COUNT(*) AS count
                    FROM stage_runs
                    WHERE status = 'running'
                    GROUP BY job_id
                    HAVING COUNT(*) > 1
                `)
                .all();

        if (
            duplicateRunning.length >
            0
        ) {
            throw new Error(
                "Multiple running stages found for at least one job",
            );
        }

        console.log(
            "Duplicate running stages: none",
        );

        const unboundApprovals =
            migratedDb
                .prepare(`
                    SELECT COUNT(*) AS count
                    FROM approvals
                    WHERE stage_run_id IS NULL
                `)
                .get() as {
                count: number;
            };

        console.log(
            `Historical approvals without stage-run binding: ${unboundApprovals.count}`,
        );

        /*
         * NULL historical approvals are allowed because some
         * pre-v4 data may not have a matching stage run.
         *
         * New runtime approvals must always be bound.
         */

        const versionMeta =
            migratedDb
                .prepare(`
                    SELECT value
                    FROM harness_meta
                    WHERE key = 'schema_version'
                `)
                .get() as
                | {
                value: string;
            }
                | undefined;

        if (
            versionMeta?.value !==
            "4"
        ) {
            throw new Error(
                `harness_meta schema version is '${versionMeta?.value ?? "missing"}'`,
            );
        }

        console.log(
            "harness_meta schema version: 4",
        );

        console.log("");
        console.log(
            "Migration verification PASSED",
        );

        console.log(
            `Backup preserved at: ${backupPath}`,
        );
    } finally {
        migratedDb.close();
    }
}

main().catch(
    (error: unknown) => {
        console.error(
            "Migration FAILED",
        );

        console.error(
            error,
        );

        process.exitCode = 1;
    },
);