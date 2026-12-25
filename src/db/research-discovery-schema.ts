import type Database from "better-sqlite3";

export function recreateDiscoveryRunTerminalTrigger(db: Database.Database): void {
    db.exec(`CREATE TRIGGER IF NOT EXISTS discovery_run_terminal BEFORE UPDATE ON research_discovery_runs
        WHEN OLD.status!='running' OR NEW.status='running' OR NEW.id!=OLD.id OR NEW.job_id!=OLD.job_id OR NEW.config_json!=OLD.config_json
        BEGIN SELECT RAISE(ABORT,'Discovery history is immutable'); END;`);
}

export function createResearchDiscoverySchema(db:Database.Database):void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS research_discovery_runs (
            id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), research_stage_run_id TEXT REFERENCES stage_runs(id),
            status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
            config_json TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            finished_at TEXT, UNIQUE(id,job_id),
            CHECK((status='running' AND finished_at IS NULL) OR (status!='running' AND finished_at IS NOT NULL))
        );
        CREATE TABLE IF NOT EXISTS research_reviewed_source_seeds (
            id TEXT PRIMARY KEY,
            job_id TEXT NOT NULL REFERENCES jobs(id),
            research_stage_run_id TEXT NOT NULL REFERENCES stage_runs(id),
            url TEXT NOT NULL,
            normalized_url TEXT NOT NULL,
            reason TEXT NOT NULL,
            provenance TEXT NOT NULL CHECK(provenance='reviewed_operator_canonical_source'),
            permission_status TEXT NOT NULL CHECK(permission_status='allowed'),
            permission_reason TEXT NOT NULL,
            rework_context_json TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(job_id,research_stage_run_id,normalized_url)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_one_running ON research_discovery_runs(job_id) WHERE status='running';
        CREATE TABLE IF NOT EXISTS research_queries (
            id TEXT PRIMARY KEY, research_run_id TEXT NOT NULL, job_id TEXT NOT NULL,
            round INTEGER NOT NULL, query TEXT NOT NULL, query_kind TEXT NOT NULL,
            purpose TEXT NOT NULL, target_claim_group_id TEXT REFERENCES research_claim_groups(id),
            preferred_source_tiers TEXT NOT NULL, freshness_requirement TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(id,research_run_id), FOREIGN KEY(research_run_id,job_id) REFERENCES research_discovery_runs(id,job_id)
        );
        CREATE TABLE IF NOT EXISTS research_discovery_candidates (
            id TEXT PRIMARY KEY, research_run_id TEXT NOT NULL, query_id TEXT NOT NULL,
            url TEXT NOT NULL, normalized_url TEXT, domain TEXT, title TEXT NOT NULL, snippet TEXT,
            provider TEXT NOT NULL, provider_rank INTEGER NOT NULL, discovered_at TEXT NOT NULL,
            discovery_status TEXT NOT NULL CHECK(discovery_status IN ('allowed','approval_required','blocked_by_policy','duplicate')),
            duplicate_of TEXT, authority_hint TEXT, score REAL NOT NULL, reason TEXT NOT NULL,
            factors_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(id,research_run_id),
            FOREIGN KEY(query_id,research_run_id) REFERENCES research_queries(id,research_run_id)
        );
        CREATE TABLE IF NOT EXISTS research_discovery_actions (
            id TEXT PRIMARY KEY, research_run_id TEXT NOT NULL REFERENCES research_discovery_runs(id),
            candidate_id TEXT NOT NULL,
            outcome TEXT NOT NULL, source_id TEXT REFERENCES research_sources(id), reason TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(candidate_id,research_run_id) REFERENCES research_discovery_candidates(id,research_run_id)
        );
        CREATE TABLE IF NOT EXISTS research_discovery_rounds (
            research_run_id TEXT NOT NULL REFERENCES research_discovery_runs(id), round INTEGER NOT NULL,
            verification_run_id TEXT REFERENCES research_verification_runs(id), result_json TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(research_run_id,round)
        );
        CREATE TRIGGER IF NOT EXISTS discovery_run_terminal BEFORE UPDATE ON research_discovery_runs
            WHEN OLD.status!='running' OR NEW.status='running' OR NEW.id!=OLD.id OR NEW.job_id!=OLD.job_id OR NEW.config_json!=OLD.config_json
            BEGIN SELECT RAISE(ABORT,'Discovery history is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS discovery_run_delete BEFORE DELETE ON research_discovery_runs
            BEGIN SELECT RAISE(ABORT,'Discovery history is immutable'); END;
    `);
    for(const table of ["research_queries","research_discovery_candidates","research_discovery_actions","research_discovery_rounds"]) {
        for(const op of ["UPDATE","DELETE"]) db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_${op.toLowerCase()}_blocked
            BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'Discovery history is append-only'); END;`);
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_running_only BEFORE INSERT ON ${table}
            WHEN NOT EXISTS(SELECT 1 FROM research_discovery_runs WHERE id=NEW.research_run_id AND status='running')
            BEGIN SELECT RAISE(ABORT,'Discovery run must be running'); END;`);
    }
    db.exec(`
        CREATE TRIGGER IF NOT EXISTS reviewed_source_seeds_update_blocked
            BEFORE UPDATE ON research_reviewed_source_seeds
            BEGIN SELECT RAISE(ABORT,'Reviewed source seed history is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS reviewed_source_seeds_delete_blocked
            BEFORE DELETE ON research_reviewed_source_seeds
            BEGIN SELECT RAISE(ABORT,'Reviewed source seed history is append-only'); END;
    `);
    const runColumns = db.prepare("PRAGMA table_info(research_discovery_runs)").all() as { name: string }[];
    if (!runColumns.some(column => column.name === "research_stage_run_id"))
        db.exec("ALTER TABLE research_discovery_runs ADD COLUMN research_stage_run_id TEXT REFERENCES stage_runs(id)");
    db.exec(`
        CREATE TABLE IF NOT EXISTS research_candidate_reviews (
            id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), research_stage_run_id TEXT NOT NULL REFERENCES stage_runs(id),
            research_run_id TEXT NOT NULL REFERENCES research_discovery_runs(id), candidate_id TEXT NOT NULL, normalized_url TEXT NOT NULL,
            decision TEXT NOT NULL CHECK(decision IN ('approved','rejected')), note TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(candidate_id,research_run_id) REFERENCES research_discovery_candidates(id,research_run_id)
        );
        CREATE INDEX IF NOT EXISTS idx_candidate_reviews_effective ON research_candidate_reviews(research_stage_run_id,normalized_url,created_at,id);
        CREATE INDEX IF NOT EXISTS idx_candidate_reviews_candidate ON research_candidate_reviews(candidate_id,research_run_id,created_at);
        CREATE TRIGGER IF NOT EXISTS candidate_reviews_update_blocked BEFORE UPDATE ON research_candidate_reviews BEGIN SELECT RAISE(ABORT,'Research candidate review history is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS candidate_reviews_delete_blocked BEFORE DELETE ON research_candidate_reviews BEGIN SELECT RAISE(ABORT,'Research candidate review history is append-only'); END;
    `);
}
