import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
    getDatabasePath,
    openDatabase,
} from "../db/database.js";

import {
    SCHEMA_VERSION,
} from "../db/schema.js";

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

    /*
     * Important:
     * Do not call openDatabase() before backup.
     * openDatabase() automatically initializes/migrates schema.
     */
    const sourceDb =
        new Database(
            databasePath,
        );

    let beforeVersion:
        number;

    try {
        sourceDb.pragma(
            "foreign_keys = ON",
        );

        beforeVersion =
            sourceDb.pragma(
                "user_version",
                {
                    simple:
                        true,
                },
            ) as number;

        console.log(
            `Database: ${databasePath}`,
        );

        console.log(
            `Schema before migration: v${beforeVersion}`,
        );

        console.log(
            `Target schema: v${SCHEMA_VERSION}`,
        );

        if (
            beforeVersion >
            SCHEMA_VERSION
        ) {
            throw new Error(
                `Database schema v${beforeVersion} is newer than this harness supports (v${SCHEMA_VERSION})`,
            );
        }

        if (
            beforeVersion ===
            SCHEMA_VERSION
        ) {
            console.log(
                "Database is already on the latest schema.",
            );

            return;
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
                recursive:
                    true,
            },
        );

        const backupPath =
            path.join(
                backupDirectory,
                `harness-before-v${SCHEMA_VERSION}-${timestamp()}.db`,
            );

        console.log(
            `Creating backup: ${backupPath}`,
        );

        await sourceDb.backup(
            backupPath,
        );

        const backupStats =
            fs.statSync(
                backupPath,
            );

        if (
            backupStats.size <= 0
        ) {
            throw new Error(
                "Backup file was created but is empty",
            );
        }

        console.log(
            `Backup complete: ${backupStats.size} bytes`,
        );

        sourceDb.close();

        const migratedDb =
            openDatabase();

        try {
            const afterVersion =
                migratedDb.pragma(
                    "user_version",
                    {
                        simple:
                            true,
                    },
                ) as number;

            console.log(
                `Schema after migration: v${afterVersion}`,
            );

            if (
                afterVersion !==
                SCHEMA_VERSION
            ) {
                throw new Error(
                    `Migration version mismatch. Expected v${SCHEMA_VERSION}, got v${afterVersion}`,
                );
            }

            const integrity =
                migratedDb.pragma(
                    "integrity_check",
                    {
                        simple:
                            true,
                    },
                ) as string;

            console.log(
                `Integrity check: ${integrity}`,
            );

            if (
                integrity !==
                "ok"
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

            const metadata =
                migratedDb
                    .prepare(`
                        SELECT value
                        FROM harness_meta
                        WHERE key = 'schema_version'
                    `)
                    .get() as
                    | {
                    value:
                        string;
                }
                    | undefined;

            if (
                metadata?.value !==
                String(
                    SCHEMA_VERSION,
                )
            ) {
                throw new Error(
                    `harness_meta version mismatch: ${metadata?.value ?? "missing"}`,
                );
            }

            const topicCandidates =
                migratedDb
                    .prepare(`
                        SELECT name
                        FROM sqlite_master
                        WHERE type = 'table'
                          AND name = 'topic_candidates'
                    `)
                    .get() as
                    | {
                    name:
                        string;
                }
                    | undefined;

            if (
                topicCandidates?.name !==
                "topic_candidates"
            ) {
                throw new Error(
                    "topic_candidates table is missing after migration",
                );
            }

            console.log(
                "topic_candidates table: present",
            );

            console.log(
                "harness_meta schema version: correct",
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
    } finally {
        if (
            sourceDb.open
        ) {
            sourceDb.close();
        }
    }
}

main().catch(
    (
        error: unknown,
    ) => {
        console.error("");
        console.error(
            "Migration FAILED",
        );

        console.error(
            error instanceof Error
                ? error.message
                : String(
                    error,
                ),
        );

        process.exitCode =
            1;
    },
);