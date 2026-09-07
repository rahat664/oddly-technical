import type Database from "better-sqlite3";

export const SCHEMA_VERSION = 3;

export function initializeSchema(
    db: Database.Database,
): void {
    db.exec(`
    CREATE TABLE IF NOT EXISTS harness_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,

      brand_id TEXT NOT NULL DEFAULT 'oddly-technical',

      content_type TEXT NOT NULL
        CHECK (content_type IN ('short', 'long_form')),

      topic TEXT NOT NULL,

      status TEXT NOT NULL DEFAULT 'created'
        CHECK (
          status IN (
            'created',
            'running',
            'waiting_approval',
            'completed',
            'failed',
            'cancelled'
          )
        ),

      current_stage TEXT,

      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS stage_runs (
      id TEXT PRIMARY KEY,

      job_id TEXT NOT NULL,

      stage TEXT NOT NULL,

      status TEXT NOT NULL
        CHECK (
          status IN (
            'pending',
            'running',
            'completed',
            'failed',
            'blocked'
          )
        ),

      attempt INTEGER NOT NULL DEFAULT 1,

      input_json TEXT,
      output_json TEXT,
      error TEXT,

      started_at TEXT,
      finished_at TEXT,

      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      FOREIGN KEY (job_id)
        REFERENCES jobs(id)
        ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,

      job_id TEXT NOT NULL,

      stage TEXT NOT NULL,
      kind TEXT NOT NULL,

      path TEXT NOT NULL,

      sha256 TEXT,

      metadata_json TEXT,

      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      FOREIGN KEY (job_id)
        REFERENCES jobs(id)
        ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,

      job_id TEXT NOT NULL,

      stage TEXT NOT NULL,

      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
          status IN (
            'pending',
            'approved',
            'rejected'
          )
        ),

      note TEXT,

      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      decided_at TEXT,

      FOREIGN KEY (job_id)
        REFERENCES jobs(id)
        ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,

      job_id TEXT,

      type TEXT NOT NULL,

      payload_json TEXT,

      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      FOREIGN KEY (job_id)
        REFERENCES jobs(id)
        ON DELETE CASCADE
    );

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

    CREATE INDEX IF NOT EXISTS idx_events_job
      ON events(job_id);
    CREATE TABLE IF NOT EXISTS research_sources (
                                                  id TEXT PRIMARY KEY,

                                                  job_id TEXT NOT NULL,

                                                  url TEXT NOT NULL,
                                                  canonical_url TEXT,

                                                  title TEXT,
                                                  source_type TEXT NOT NULL DEFAULT 'web',

                                                  fetched_at TEXT,
                                                  http_status INTEGER,

                                                  content_text TEXT,
                                                  content_sha256 TEXT,

                                                  status TEXT NOT NULL DEFAULT 'pending'
                                                  CHECK (
                                                  status IN (
                                                  'pending',
                                                  'fetched',
                                                  'failed',
                                                  'rejected'
    )
      ),

      metadata_json TEXT,

      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      FOREIGN KEY (job_id)
      REFERENCES jobs(id)
      ON DELETE CASCADE,

      UNIQUE(job_id, url)
      );

    CREATE INDEX IF NOT EXISTS idx_research_sources_job
      ON research_sources(job_id);

    CREATE INDEX IF NOT EXISTS idx_research_sources_status
      ON research_sources(status);

    CREATE TABLE IF NOT EXISTS research_claims (
                                                   id TEXT PRIMARY KEY,

                                                   job_id TEXT NOT NULL,
                                                   source_id TEXT NOT NULL,

                                                   claim_text TEXT NOT NULL,
                                                   evidence_text TEXT NOT NULL,

                                                   importance INTEGER NOT NULL
                                                   CHECK (
                                                   importance >= 1
                                                   AND importance <= 5
    ),

        confidence INTEGER NOT NULL
        CHECK (
                  confidence >= 0
                  AND confidence <= 100
              ),

        evidence_verified INTEGER NOT NULL
        CHECK (
                  evidence_verified IN (0, 1)
        ),

        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

        FOREIGN KEY (job_id)
        REFERENCES jobs(id)
        ON DELETE CASCADE,

        FOREIGN KEY (source_id)
        REFERENCES research_sources(id)
        ON DELETE CASCADE
        );

    CREATE INDEX IF NOT EXISTS idx_research_claims_job
        ON research_claims(job_id);

    CREATE INDEX IF NOT EXISTS idx_research_claims_source
        ON research_claims(source_id);
  `);

    const statement = db.prepare(`
    INSERT INTO harness_meta (
      key,
      value,
      updated_at
    )
    VALUES (
      'schema_version',
      ?,
      CURRENT_TIMESTAMP
    )
    ON CONFLICT(key)
    DO UPDATE SET
      value = excluded.value,
      updated_at = CURRENT_TIMESTAMP
  `);

    statement.run(String(SCHEMA_VERSION));

    db.pragma(`user_version = ${SCHEMA_VERSION}`);
}