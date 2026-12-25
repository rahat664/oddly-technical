import { createResearchBlockerSchema, ensureResearchBlockerKindDetail } from "./research-blocker-schema.js";
import { createResearchDiscoverySchema } from "./research-discovery-schema.js";
import type Database from "better-sqlite3";

import { createResearchSchema, migrateResearchV6ToV7 } from "./research-schema.js";

import { createResearchVerificationSchema } from "./research-verification-schema.js";
import { createVerificationV9 } from "./research-verification-v9.js";
import { createAuthorityV10 } from "./research-authority-v10.js";
import { createResearchCandidateReviewSchema, migrateResearchCandidateReviewV13ToV14 } from "./research-candidate-review-v14.js";

export const SCHEMA_VERSION = 14;

function getUserVersion(
    db: Database.Database,
): number {
    return db.pragma(
        "user_version",
        {
            simple: true,
        },
    ) as number;
}

function setSchemaVersion(
    db: Database.Database,
    version: number,
): void {
    db.prepare(`
        INSERT INTO harness_meta (key,
                                  value,
                                  updated_at)
        VALUES ('schema_version',
                ?,
                CURRENT_TIMESTAMP) ON CONFLICT(key)
        DO
        UPDATE SET
            value = excluded.value,
            updated_at = CURRENT_TIMESTAMP
    `).run(
        String(version),
    );

    db.pragma(
        `user_version = ${version}`,
    );
}

function createTopicCandidateSchema(
    db: Database.Database,
): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS topic_candidates
        (
            id
            TEXT
            PRIMARY
            KEY,

            batch_id
            TEXT,

            brand_id
            TEXT
            NOT
            NULL
            DEFAULT
            'oddly-technical',

            content_type
            TEXT
            NOT
            NULL
            DEFAULT
            'short'
            CHECK (
            content_type
            IN
        (
            'short',
            'long_form'
        )
            ),

            source_kind TEXT NOT NULL
            DEFAULT 'manual',

            source_ref TEXT,

            topic TEXT NOT NULL,

            normalized_topic TEXT NOT NULL,

            status TEXT NOT NULL
            DEFAULT 'pending'
            CHECK
        (
            status
            IN
        (
            'pending',
            'evaluated',
            'rejected',
            'shortlisted',
            'selected'
        )
            ),

            evaluation_json TEXT,

            score INTEGER
            CHECK
        (
            score
            IS
            NULL
            OR
        (
            score
            >=
            0
            AND
            score
            <=
            100
        )
            ),

            approved INTEGER
            CHECK
        (
            approved
            IS
            NULL
            OR
            approved
            IN
        (
            0,
            1
        )
            ),

            confidence INTEGER
            CHECK
        (
            confidence
            IS
            NULL
            OR
        (
            confidence
            >=
            0
            AND
            confidence
            <=
            100
        )
            ),

            duplicate_kind TEXT
            CHECK
        (
            duplicate_kind
            IS
            NULL
            OR
            duplicate_kind
            IN
        (
            'exact',
            'near'
        )
            ),

            duplicate_method TEXT
            CHECK (
                      duplicate_method IS NULL
                      OR duplicate_method IN (
                      'normalization',
                      'lexical',
                      'semantic'
                                             )
            ),

            duplicate_candidate_id TEXT,

            duplicate_similarity REAL
            CHECK
        (
            duplicate_similarity
            IS
            NULL
            OR
        (
            duplicate_similarity
            >=
            0
            AND
            duplicate_similarity
            <=
            1
        )
            ),

            history_penalty INTEGER NOT NULL
            DEFAULT 0
            CHECK
        (
            history_penalty
            <=
            0
        ),

            job_id TEXT,

            created_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP,

            evaluated_at TEXT,

            selected_at TEXT,

            updated_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY
        (
            duplicate_candidate_id
        )
            REFERENCES topic_candidates
        (
            id
        )
            ON DELETE SET NULL,
            FOREIGN KEY
        (
            job_id
        )
            REFERENCES jobs
        (
            id
        )
            ON DELETE SET NULL
            );

        CREATE INDEX IF NOT EXISTS
            idx_topic_candidates_status
            ON topic_candidates(status);

        CREATE INDEX IF NOT EXISTS
            idx_topic_candidates_created
            ON topic_candidates(created_at);

        CREATE INDEX IF NOT EXISTS
            idx_topic_candidates_score
            ON topic_candidates(score);

        CREATE INDEX IF NOT EXISTS
            idx_topic_candidates_batch
            ON topic_candidates(batch_id);

        CREATE INDEX IF NOT EXISTS
            idx_topic_candidates_history_lookup
            ON topic_candidates(
            brand_id,
            content_type,
            normalized_topic,
            created_at
            );

        CREATE INDEX IF NOT EXISTS
            idx_topic_candidates_duplicate
            ON topic_candidates(
            duplicate_candidate_id
            );

        CREATE UNIQUE INDEX IF NOT EXISTS
            idx_topic_candidates_one_candidate_per_job
            ON topic_candidates(job_id)
            WHERE job_id IS NOT NULL;
    `);
}

function createLatestSchema(
    db: Database.Database,
): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS harness_meta
        (
            key
            TEXT
            PRIMARY
            KEY,
            value
            TEXT
            NOT
            NULL,
            updated_at
            TEXT
            NOT
            NULL
            DEFAULT
            CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS jobs
        (
            id
            TEXT
            PRIMARY
            KEY,

            brand_id
            TEXT
            NOT
            NULL
            DEFAULT
            'oddly-technical',

            content_type
            TEXT
            NOT
            NULL
            CHECK (
            content_type
            IN
        (
            'short',
            'long_form'
        )
            ),

            topic TEXT NOT NULL,

            status TEXT NOT NULL
            DEFAULT 'created'
            CHECK
        (
            status
            IN
        (
            'created',
            'running',
            'waiting_approval',
            'completed',
            'failed',
            'cancelled'
        )
            ),

            current_stage TEXT,

            created_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP,

            updated_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP
            );

        CREATE TABLE IF NOT EXISTS stage_runs
        (
            id
            TEXT
            PRIMARY
            KEY,

            job_id
            TEXT
            NOT
            NULL,

            stage
            TEXT
            NOT
            NULL,

            status
            TEXT
            NOT
            NULL
            CHECK (
            status
            IN
        (
            'pending',
            'running',
            'completed',
            'failed',
            'blocked'
        )
            ),

            attempt INTEGER NOT NULL
            DEFAULT 1,

            input_json TEXT,
            output_json TEXT,
            error TEXT,

            started_at TEXT,
            finished_at TEXT,

            created_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY
        (
            job_id
        )
            REFERENCES jobs
        (
            id
        )
            ON DELETE CASCADE
            );

        CREATE TABLE IF NOT EXISTS artifacts
        (
            id
            TEXT
            PRIMARY
            KEY,

            job_id
            TEXT
            NOT
            NULL,

            stage
            TEXT
            NOT
            NULL,
            kind
            TEXT
            NOT
            NULL,

            path
            TEXT
            NOT
            NULL,

            sha256
            TEXT,

            metadata_json
            TEXT,

            created_at
            TEXT
            NOT
            NULL
            DEFAULT
            CURRENT_TIMESTAMP,

            FOREIGN
            KEY
        (
            job_id
        )
            REFERENCES jobs
        (
            id
        )
            ON DELETE CASCADE
            );

        CREATE TABLE IF NOT EXISTS approvals
        (
            id
            TEXT
            PRIMARY
            KEY,

            job_id
            TEXT
            NOT
            NULL,

            stage_run_id
            TEXT,

            stage
            TEXT
            NOT
            NULL,

            status
            TEXT
            NOT
            NULL
            DEFAULT
            'pending'
            CHECK (
            status
            IN
        (
            'pending',
            'approved',
            'rejected'
        )
            ),

            note TEXT,

            created_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP,

            decided_at TEXT,
            FOREIGN KEY
        (
            job_id
        )
            REFERENCES jobs
        (
            id
        )
            ON DELETE CASCADE,
            FOREIGN KEY
        (
            stage_run_id
        )
            REFERENCES stage_runs
        (
            id
        )
            ON DELETE CASCADE
            );

        CREATE TABLE IF NOT EXISTS events
        (
            id
            INTEGER
            PRIMARY
            KEY
            AUTOINCREMENT,

            job_id
            TEXT,

            type
            TEXT
            NOT
            NULL,

            payload_json
            TEXT,

            created_at
            TEXT
            NOT
            NULL
            DEFAULT
            CURRENT_TIMESTAMP,

            FOREIGN
            KEY
        (
            job_id
        )
            REFERENCES jobs
        (
            id
        )
            ON DELETE CASCADE
            );

    `);
    createResearchSchema(db);
    createResearchVerificationSchema(db);
    createVerificationV9(db);
    createAuthorityV10(db);
    createResearchDiscoverySchema(db);
    createResearchBlockerSchema(db);
    ensureResearchBlockerKindDetail(db);
    createResearchCandidateReviewSchema(db);
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_jobs_status
            ON jobs(status);

        CREATE INDEX IF NOT EXISTS idx_stage_runs_job
            ON stage_runs(job_id);

        CREATE INDEX IF NOT EXISTS idx_stage_runs_status
            ON stage_runs(status);

        CREATE INDEX IF NOT EXISTS idx_artifacts_job
            ON artifacts(job_id);

        CREATE INDEX IF NOT EXISTS idx_approvals_job
            ON approvals(job_id);

        CREATE INDEX IF NOT EXISTS idx_approvals_stage_run
            ON approvals(stage_run_id);

        CREATE INDEX IF NOT EXISTS idx_events_job
            ON events(job_id);

        CREATE INDEX IF NOT EXISTS idx_research_sources_job
            ON research_sources(job_id);

        CREATE INDEX IF NOT EXISTS idx_research_sources_status
            ON research_sources(status);

        CREATE INDEX IF NOT EXISTS idx_research_claims_job
            ON research_claims(job_id);

        CREATE INDEX IF NOT EXISTS idx_research_claims_source
            ON research_claims(source_id);

        CREATE UNIQUE INDEX IF NOT EXISTS
            idx_stage_runs_one_running_per_job
            ON stage_runs(job_id)
            WHERE status = 'running';

        CREATE UNIQUE INDEX IF NOT EXISTS
            idx_approvals_one_per_stage_run
            ON approvals(stage_run_id)
            WHERE stage_run_id IS NOT NULL;
    `);
    createTopicCandidateSchema(db);
}

function assertNoDuplicateRunningStages(
    db: Database.Database,
): void {
    const duplicate =
        db.prepare(`
            SELECT job_id,
                   COUNT(*) AS count
            FROM stage_runs
            WHERE status = 'running'
            GROUP BY job_id
            HAVING COUNT (*)
                 > 1
                LIMIT 1
        `).get() as
            | {
            job_id: string;
            count: number;
        }
            | undefined;

    if (duplicate) {
        throw new Error(
            `Cannot migrate database: job ${duplicate.job_id} has ${duplicate.count} running stage records`,
        );
    }
}

function migrateV3ToV4(
    db: Database.Database,
): void {
    const transaction =
        db.transaction(
            (): void => {
                assertNoDuplicateRunningStages(
                    db,
                );

                const columns =
                    db.prepare(`
                        PRAGMA table_info(approvals)
                    `).all() as Array<{
                        name: string;
                    }>;

                const hasStageRunId =
                    columns.some(
                        (column) =>
                            column.name ===
                            "stage_run_id",
                    );

                if (!hasStageRunId) {
                    db.exec(`
                        ALTER TABLE approvals
                            ADD COLUMN stage_run_id TEXT
                                REFERENCES stage_runs (id)
                                    ON DELETE CASCADE;
                    `);
                }

                /*
                 * Pre-v4 approvals were only bound to:
                 *
                 *   job_id + stage
                 *
                 * Retry/version support did not exist yet, so the
                 * newest matching historical stage run is the best
                 * migration target available.
                 *
                 * Rows without any matching stage run remain NULL.
                 * New runtime code will never create such approvals.
                 */
                db.exec(`
                    UPDATE approvals
                    SET stage_run_id = (SELECT sr.id
                                        FROM stage_runs sr
                                        WHERE sr.job_id =
                                              approvals.job_id
                                          AND sr.stage =
                                              approvals.stage
                                        ORDER BY sr.rowid DESC
                        LIMIT 1
                        )
                    WHERE stage_run_id IS NULL;
                `);

                db.exec(`
                    CREATE INDEX IF NOT EXISTS
                        idx_approvals_stage_run
                        ON approvals(stage_run_id);

                    CREATE UNIQUE INDEX IF NOT EXISTS
                        idx_stage_runs_one_running_per_job
                        ON stage_runs(job_id)
                        WHERE status = 'running';

                    CREATE UNIQUE INDEX IF NOT EXISTS
                        idx_approvals_one_per_stage_run
                        ON approvals(stage_run_id)
                        WHERE stage_run_id IS NOT NULL;
                `);

                setSchemaVersion(
                    db,
                    4,
                );
            },
        );

    transaction();
}

function migrateV4ToV5(
    db: Database.Database,
): void {
    const transaction =
        db.transaction(
            (): void => {
                createTopicCandidateSchema(
                    db,
                );

                setSchemaVersion(
                    db,
                    5,
                );
            },
        );

    transaction();
}

function migrateV5ToV6(
    db: Database.Database,
): void {
    const transaction =
        db.transaction(
            (): void => {
                const columns =
                    db.prepare(`
                        PRAGMA table_info(
                            topic_candidates
                        )
                    `).all() as Array<{
                        name: string;
                    }>;

                const hasDuplicateMethod =
                    columns.some(
                        (column) =>
                            column.name ===
                            "duplicate_method",
                    );

                if (
                    !hasDuplicateMethod
                ) {
                    db.exec(`
                        ALTER TABLE topic_candidates
                        ADD COLUMN duplicate_method TEXT
                        CHECK (
                            duplicate_method IS NULL
                            OR duplicate_method IN (
                                'normalization',
                                'lexical',
                                'semantic'
                            )
                        );
                    `);
                }

                /*
                 * Existing v5 records already tell us
                 * which detector produced the match.
                 */
                db.exec(`
                    UPDATE topic_candidates
                    SET duplicate_method =
                        CASE
                            WHEN duplicate_kind = 'exact'
                                THEN 'normalization'

                            WHEN duplicate_kind = 'near'
                                THEN 'lexical'

                            ELSE NULL
                        END
                    WHERE duplicate_method IS NULL;
                `);

                setSchemaVersion(
                    db,
                    6,
                );
            },
        );

    transaction();
}

export function initializeSchema(
    db: Database.Database,
): void {
    let currentVersion =
        getUserVersion(db);

    if (currentVersion > SCHEMA_VERSION) {
        throw new Error(
            `Database schema version ${currentVersion} is newer than supported version ${SCHEMA_VERSION}`,
        );
    }

    /*
     * Fresh database.
     *
     * Build the latest schema directly instead of replaying
     * historical migrations.
     */
    if (currentVersion === 0) {
        const transaction =
            db.transaction(
                (): void => {
                    createLatestSchema(
                        db,
                    );

                    setSchemaVersion(
                        db,
                        SCHEMA_VERSION,
                    );
                },
            );

        transaction();

        return;
    }

    while (
        currentVersion <
        SCHEMA_VERSION
        ) {
        switch (currentVersion) {
            case 3: {
                migrateV3ToV4(
                    db,
                );

                break;
            }

            case 4: {
                migrateV4ToV5(
                    db,
                );

                break;
            }

            case 5: {
                migrateV5ToV6(
                    db,
                );

                break;
            }

            case 6: {
                db.transaction(() => {
                    migrateResearchV6ToV7(db);
                    setSchemaVersion(db, 7);
                })();
                break;
            }

            case 7: {
                db.transaction(() => {
                    createResearchVerificationSchema(db);
                    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("Verification migration foreign-key failure");
                    setSchemaVersion(db, 8);
                })();
                break;
            }
            case 8: {
                db.transaction(() => {
                    createVerificationV9(db);
                    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("Verification migration foreign-key failure");
                    setSchemaVersion(db, 9);
                })();
                break;
            }
            case 9: {
                const foreignKeys = db.pragma("foreign_keys", { simple: true });
                db.pragma("foreign_keys = OFF");
                try {
                    db.transaction(() => {
                        createAuthorityV10(db);
                        if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("Authority migration foreign-key failure");
                        setSchemaVersion(db, 10);
                    })();
                } finally { db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`); }
                break;
            }
            case 10: {
                db.transaction(()=>{
                    createResearchDiscoverySchema(db);
                    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("Discovery migration foreign-key failure");
                    setSchemaVersion(db,11);
                })();
                break;
            }
            case 11: {
                db.transaction(()=>{createResearchBlockerSchema(db);
                    if((db.pragma("foreign_key_check") as unknown[]).length)throw new Error("Blocker migration foreign key check failed");
                    setSchemaVersion(db,12);})();
                break;
            }
            case 12: {
                db.transaction(()=>{ensureResearchBlockerKindDetail(db);setSchemaVersion(db,13);})();
                break;
            }
            case 13: {
                db.transaction(()=>{migrateResearchCandidateReviewV13ToV14(db);setSchemaVersion(db,14);})();
                break;
            }
            default: {
                throw new Error(
                    `No migration path exists from schema version ${currentVersion}`,
                );
            }
        }

        currentVersion =
            getUserVersion(db);
    }

    /*
     * Idempotently ensure indexes/tables expected by the
     * current version are present.
     *
     * This is not a migration replacement. Migrations above
     * are responsible for changing existing table shapes.
     */
    createLatestSchema(db);


    setSchemaVersion(
        db,
        SCHEMA_VERSION,
    );
}
