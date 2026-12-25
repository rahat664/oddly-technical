import test from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";

import {
    initializeSchema,
    SCHEMA_VERSION,
} from "../db/schema.js";

function createDatabase():
    Database.Database {
    const db =
        new Database(
            ":memory:",
        );

    db.pragma(
        "foreign_keys = ON",
    );

    return db;
}

test(
    "fresh database creates latest schema with topic candidates",
    () => {
        const db =
            createDatabase();

        try {
            initializeSchema(
                db,
            );

            const version =
                db.pragma(
                    "user_version",
                    {
                        simple:
                            true,
                    },
                ) as number;

            assert.equal(
                version,
                14,
            );

            assert.equal(
                SCHEMA_VERSION,
                14,
            );

            const table =
                db.prepare(`
                    SELECT name
                    FROM sqlite_master
                    WHERE type = 'table'
                      AND name = 'topic_candidates'
                `).get() as
                    | {
                    name:
                        string;
                }
                    | undefined;

            assert.equal(
                table?.name,
                "topic_candidates",
            );

            const columns =
                db.prepare(`
                    PRAGMA table_info(
                        topic_candidates
                    )
                `).all() as Array<{
                    name:
                        string;
                }>;

            const names =
                new Set(
                    columns.map(
                        (column) =>
                            column.name,
                    ),
                );

            for (
                const required of [
                "id",
                "batch_id",
                "topic",
                "normalized_topic",
                "status",
                "evaluation_json",
                "score",
                "approved",
                "confidence",
                "duplicate_kind",
                "duplicate_candidate_id",
                "duplicate_similarity",
                "history_penalty",
                "job_id",
                "created_at",
                "evaluated_at",
                "selected_at",
                "updated_at",
                "duplicate_method",
            ]
                ) {
                assert.equal(
                    names.has(
                        required,
                    ),
                    true,
                    `Missing column: ${required}`,
                );
            }
        } finally {
            db.close();
        }
    },
);

test(
    "schema v5 migrates to latest without losing jobs",
    () => {
        const db =
            createDatabase();

        try {
            db.exec(`
                CREATE TABLE harness_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                        DEFAULT CURRENT_TIMESTAMP
                );

                CREATE TABLE jobs (
                    id TEXT PRIMARY KEY,

                    brand_id TEXT NOT NULL
                        DEFAULT 'oddly-technical',

                    content_type TEXT NOT NULL,

                    topic TEXT NOT NULL,

                    status TEXT NOT NULL
                        DEFAULT 'created',

                    current_stage TEXT,

                    created_at TEXT NOT NULL
                        DEFAULT CURRENT_TIMESTAMP,

                    updated_at TEXT NOT NULL
                        DEFAULT CURRENT_TIMESTAMP
                );

                INSERT INTO harness_meta (
                    key,
                    value
                )
                VALUES (
                    'schema_version',
                    '4'
                );

                INSERT INTO jobs (
                    id,
                    brand_id,
                    content_type,
                    topic,
                    status
                )
                VALUES (
                    'existing-job',
                    'oddly-technical',
                    'short',
                    'Existing topic',
                    'created'
                );

                PRAGMA user_version = 4;
            `);

            initializeSchema(
                db,
            );

            const version =
                db.pragma(
                    "user_version",
                    {
                        simple:
                            true,
                    },
                ) as number;

            assert.equal(
                version,
                14,
            );

            const job =
                db.prepare(`
                    SELECT topic
                    FROM jobs
                    WHERE id = ?
                `).get(
                    "existing-job",
                ) as {
                    topic:
                        string;
                };

            assert.equal(
                job.topic,
                "Existing topic",
            );

            const candidateTable =
                db.prepare(`
                    SELECT name
                    FROM sqlite_master
                    WHERE type = 'table'
                      AND name = 'topic_candidates'
                `).get();

            assert.ok(
                candidateTable,
            );
        } finally {
            db.close();
        }
    },
);

test(
    "topic candidate constraints reject invalid values",
    () => {
        const db =
            createDatabase();

        try {
            initializeSchema(
                db,
            );

            assert.throws(
                () =>
                    db.prepare(`
                        INSERT INTO topic_candidates (
                            id,
                            topic,
                            normalized_topic,
                            score
                        )
                        VALUES (
                            'candidate-invalid-score',
                            'Some topic',
                            'some topic',
                            101
                        )
                    `).run(),
            );

            assert.throws(
                () =>
                    db.prepare(`
                        INSERT INTO topic_candidates (
                            id,
                            topic,
                            normalized_topic,
                            duplicate_similarity
                        )
                        VALUES (
                            'candidate-invalid-similarity',
                            'Another topic',
                            'another topic',
                            1.5
                        )
                    `).run(),
            );

            assert.throws(
                () =>
                    db.prepare(`
                        INSERT INTO topic_candidates (
                            id,
                            topic,
                            normalized_topic,
                            status
                        )
                        VALUES (
                            'candidate-invalid-status',
                            'Third topic',
                            'third topic',
                            'published'
                        )
                    `).run(),
            );
        } finally {
            db.close();
        }
    },
);

test(
    "schema v5 migrates duplicate detection method through latest",
    () => {
        const db =
            createDatabase();

        try {
            /*
             * Create current schema first, then emulate
             * a v5 topic candidate table shape.
             */
            initializeSchema(
                db,
            );

            db.exec(`
                INSERT INTO topic_candidates (
                    id,
                    topic,
                    normalized_topic,
                    duplicate_kind,
                    duplicate_method,
                    history_penalty
                )
                VALUES (
                    'existing-near',
                    'How do QR codes survive damage?',
                    'how do qr codes survive damage',
                    'near',
                    NULL,
                    -20
                );

                PRAGMA user_version = 5;

                UPDATE harness_meta
                SET value = '5'
                WHERE key = 'schema_version';
            `);

            initializeSchema(
                db,
            );

            const row =
                db.prepare(`
                    SELECT
                        duplicate_kind,
                        duplicate_method
                    FROM topic_candidates
                    WHERE id = 'existing-near'
                `).get() as {
                    duplicate_kind:
                        string;

                    duplicate_method:
                        string;
                };

            assert.equal(
                row.duplicate_kind,
                "near",
            );

            assert.equal(
                row.duplicate_method,
                "lexical",
            );

            const version =
                db.pragma(
                    "user_version",
                    {
                        simple: true,
                    },
                ) as number;

            assert.equal(
                version,
                14,
            );
        } finally {
            db.close();
        }
    },
);
