import type Database from "better-sqlite3";

const sourceProvenance = {
    domain: "TEXT",
    publisher: "TEXT",
    source_tier: "TEXT CHECK (source_tier IN ('A','B','C','D','E'))",
    publication_date: "TEXT",
    freshness_class: "TEXT CHECK (freshness_class IN ('evergreen','slowly_changing','changing','fast_moving','breaking'))",
    content_type: "TEXT",
    content_bytes: "INTEGER CHECK (content_bytes >= 0)",
    verified_at: "TEXT",
};

function createClaims(db: Database.Database, table: "research_claims" | "research_claims_v7"): void {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES research_sources(id) ON DELETE CASCADE,
        extraction_id TEXT NOT NULL REFERENCES research_claim_extractions(id),
        claim_text TEXT NOT NULL,
        evidence_text TEXT NOT NULL,
        importance INTEGER NOT NULL CHECK (importance BETWEEN 1 AND 5),
        confidence INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
        evidence_verified INTEGER NOT NULL CHECK (evidence_verified IN (0,1)),
        claim_type TEXT CHECK (claim_type IN ('factual','numerical','comparative','predictive','opinion','anecdotal')),
        verification_status TEXT NOT NULL DEFAULT 'unverified'
            CHECK (verification_status IN ('unverified','verified','disputed','rejected')),
        verified_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (extraction_id, job_id, source_id)
            REFERENCES research_claim_extractions(id, job_id, source_id)
    )`);
}

function protectResearchHistory(db: Database.Database): void {
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_research_claims_extraction ON research_claims(extraction_id);
        CREATE INDEX IF NOT EXISTS idx_research_claims_job ON research_claims(job_id);
        CREATE INDEX IF NOT EXISTS idx_research_claims_source ON research_claims(source_id);
        CREATE TRIGGER IF NOT EXISTS research_extraction_identity_immutable
        BEFORE UPDATE OF id, job_id, source_id, source_sha256, prompt_version, started_at, created_at
        ON research_claim_extractions
        BEGIN SELECT RAISE(ABORT, 'Extraction provenance is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS research_extraction_no_delete
        BEFORE DELETE ON research_claim_extractions
        BEGIN SELECT RAISE(ABORT, 'Extraction history is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS research_claim_payload_immutable
        BEFORE UPDATE OF id, job_id, source_id, extraction_id, claim_text, evidence_text,
            importance, confidence, evidence_verified, created_at ON research_claims
        BEGIN SELECT RAISE(ABORT, 'Extracted claim payload is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS research_claim_no_delete
        BEFORE DELETE ON research_claims
        BEGIN SELECT RAISE(ABORT, 'Claim history is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS research_claim_requires_running_extraction
        BEFORE INSERT ON research_claims
        WHEN NOT EXISTS (SELECT 1 FROM research_claim_extractions e
            WHERE e.id = NEW.extraction_id AND e.job_id = NEW.job_id
            AND e.source_id = NEW.source_id AND e.status = 'running')
        BEGIN SELECT RAISE(ABORT, 'Claims require a running extraction'); END;
    `);
}

export function createResearchSchema(db: Database.Database): void {
    db.exec(`CREATE TABLE IF NOT EXISTS research_sources (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        canonical_url TEXT,
        title TEXT,
        source_type TEXT NOT NULL DEFAULT 'web',
        fetched_at TEXT,
        http_status INTEGER,
        content_text TEXT,
        content_sha256 TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','fetched','failed','rejected')),
        metadata_json TEXT,
        ${Object.entries(sourceProvenance).map(([name, definition]) => `${name} ${definition}`).join(",\n")},
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (job_id, url)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_research_sources_identity ON research_sources(id, job_id);
    CREATE TABLE IF NOT EXISTS research_claim_extractions (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES research_sources(id) ON DELETE CASCADE,
        source_sha256 TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','completed','failed')),
        model TEXT,
        prompt_version TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (id, job_id, source_id),
        FOREIGN KEY (source_id, job_id) REFERENCES research_sources(id, job_id),
        CHECK ((status = 'running' AND finished_at IS NULL) OR
               (status != 'running' AND finished_at IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_research_extractions_source ON research_claim_extractions(job_id, source_id);
    CREATE TRIGGER IF NOT EXISTS research_extraction_terminal_immutable
    BEFORE UPDATE ON research_claim_extractions WHEN OLD.status != 'running'
    BEGIN SELECT RAISE(ABORT, 'Completed and failed extractions are immutable'); END;`);
    createClaims(db, "research_claims");
    // A v6 migration invokes this before rebuilding the legacy claims table.
    if ((db.pragma("table_info(research_claims)") as { name: string }[])
        .some((column) => column.name === "extraction_id")) protectResearchHistory(db);
}

// Called inside the schema-version transaction. The original claims are copied
// verbatim; legacy:unknown explicitly denotes an unavailable historical hash.
export function migrateResearchV6ToV7(db: Database.Database): void {
    createResearchSchema(db);
    const columns = db.pragma("table_info(research_sources)") as { name: string }[];
    for (const [name, definition] of Object.entries(sourceProvenance)) {
        if (!columns.some((column) => column.name === name)) {
            db.exec(`ALTER TABLE research_sources ADD COLUMN ${name} ${definition}`);
        }
    }
    const claimsColumns = db.pragma("table_info(research_claims)") as { name: string }[];
    if (!claimsColumns.some((column) => column.name === "extraction_id")) {
        db.exec(`INSERT INTO research_claim_extractions
            (id, job_id, source_id, source_sha256, status, prompt_version, started_at, finished_at, created_at)
            SELECT 'legacy:' || hex(c.job_id) || ':' || hex(c.source_id), c.job_id, c.source_id,
                COALESCE(s.content_sha256, 'legacy:unknown'), 'completed', 'legacy-v6',
                MIN(c.created_at), MAX(c.created_at), MIN(c.created_at)
            FROM research_claims c JOIN research_sources s ON s.id = c.source_id
            GROUP BY c.job_id, c.source_id`);
        createClaims(db, "research_claims_v7");
        db.exec(`INSERT INTO research_claims_v7
            (id, job_id, source_id, extraction_id, claim_text, evidence_text, importance,
             confidence, evidence_verified, created_at)
            SELECT id, job_id, source_id, 'legacy:' || hex(job_id) || ':' || hex(source_id),
                claim_text, evidence_text, importance, confidence, evidence_verified, created_at
            FROM research_claims;
            DROP TABLE research_claims;
            ALTER TABLE research_claims_v7 RENAME TO research_claims;`);
    }
    if ((db.pragma("foreign_key_check") as unknown[]).length > 0) {
        throw new Error("Research migration failed foreign-key validation");
    }
    protectResearchHistory(db);
}
