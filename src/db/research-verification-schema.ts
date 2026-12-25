import type Database from "better-sqlite3";

export function createResearchVerificationSchema(db: Database.Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS research_verification_runs (
            id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
            status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
            policy_version TEXT NOT NULL, policy_json TEXT NOT NULL, rules_version TEXT NOT NULL,
            model TEXT, prompt_version TEXT NOT NULL, as_of TEXT NOT NULL, input_sha256 TEXT NOT NULL,
            summary_json TEXT, error TEXT, started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            finished_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(id, job_id),
            CHECK((status = 'running' AND finished_at IS NULL) OR (status != 'running' AND finished_at IS NOT NULL))
        );
        CREATE TABLE IF NOT EXISTS research_source_classifications (
            id TEXT PRIMARY KEY, run_id TEXT NOT NULL, job_id TEXT NOT NULL, source_id TEXT NOT NULL,
            source_sha256 TEXT NOT NULL, publisher TEXT, publication_date TEXT,
            source_tier TEXT CHECK(source_tier IN ('A','B','C','D','E')),
            freshness_class TEXT NOT NULL CHECK(freshness_class IN ('evergreen','slowly_changing','changing','fast_moving','breaking')),
            confidence INTEGER NOT NULL CHECK(confidence BETWEEN 0 AND 100), reasoning TEXT NOT NULL,
            factors_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(run_id, source_id), UNIQUE(id,run_id),
            FOREIGN KEY(run_id,job_id) REFERENCES research_verification_runs(id,job_id),
            FOREIGN KEY(source_id,job_id) REFERENCES research_sources(id,job_id)
        );
        CREATE TABLE IF NOT EXISTS research_claim_classifications (
            run_id TEXT NOT NULL REFERENCES research_verification_runs(id), claim_id TEXT NOT NULL REFERENCES research_claims(id),
            source_classification_id TEXT NOT NULL,
            claim_type TEXT NOT NULL CHECK(claim_type IN ('factual','numerical','comparative','predictive','opinion','anecdotal')),
            importance INTEGER NOT NULL CHECK(importance BETWEEN 1 AND 5),
            independent_required INTEGER NOT NULL CHECK(independent_required IN (0,1)),
            freshness_matters INTEGER NOT NULL CHECK(freshness_matters IN (0,1)),
            numerical_required INTEGER NOT NULL CHECK(numerical_required IN (0,1)),
            factors_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY(run_id,claim_id),
            FOREIGN KEY(source_classification_id,run_id) REFERENCES research_source_classifications(id,run_id)
        );
        CREATE TABLE IF NOT EXISTS research_claim_groups (
            id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), canonical_claim_text TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(id,job_id)
        );
        CREATE TABLE IF NOT EXISTS research_claim_group_verifications (
            run_id TEXT NOT NULL, group_id TEXT NOT NULL, job_id TEXT NOT NULL,
            verification_status TEXT NOT NULL CHECK(verification_status IN ('unverified','verified','disputed','rejected')),
            confidence INTEGER NOT NULL CHECK(confidence BETWEEN 0 AND 100), reasoning TEXT NOT NULL,
            factors_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY(run_id,group_id),
            FOREIGN KEY(run_id,job_id) REFERENCES research_verification_runs(id,job_id),
            FOREIGN KEY(group_id,job_id) REFERENCES research_claim_groups(id,job_id)
        );
        CREATE TABLE IF NOT EXISTS research_claim_group_members (
            run_id TEXT NOT NULL, group_id TEXT NOT NULL, claim_id TEXT NOT NULL,
            PRIMARY KEY(run_id,claim_id),
            FOREIGN KEY(run_id,group_id) REFERENCES research_claim_group_verifications(run_id,group_id),
            FOREIGN KEY(run_id,claim_id) REFERENCES research_claim_classifications(run_id,claim_id)
        );
        CREATE TABLE IF NOT EXISTS research_claim_group_sources (
            run_id TEXT NOT NULL, group_id TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES research_sources(id),
            role TEXT NOT NULL CHECK(role IN ('supporting','contradicting')),
            PRIMARY KEY(run_id,group_id,source_id,role),
            FOREIGN KEY(run_id,group_id) REFERENCES research_claim_group_verifications(run_id,group_id)
        );
        CREATE TABLE IF NOT EXISTS research_claim_relations (
            run_id TEXT NOT NULL, first_claim_id TEXT NOT NULL, second_claim_id TEXT NOT NULL,
            relation TEXT NOT NULL CHECK(relation IN ('equivalent','contradicts','unrelated','uncertain')),
            factors_json TEXT NOT NULL, PRIMARY KEY(run_id,first_claim_id,second_claim_id),
            FOREIGN KEY(run_id,first_claim_id) REFERENCES research_claim_classifications(run_id,claim_id),
            FOREIGN KEY(run_id,second_claim_id) REFERENCES research_claim_classifications(run_id,claim_id)
        );
        CREATE TABLE IF NOT EXISTS research_contradictions (
            id TEXT PRIMARY KEY, run_id TEXT NOT NULL, group_id TEXT NOT NULL, opposing_group_id TEXT NOT NULL,
            supporting_source_ids_json TEXT NOT NULL, contradicting_source_ids_json TEXT NOT NULL,
            disagreement TEXT NOT NULL, severity TEXT NOT NULL CHECK(severity IN ('low','material','high')),
            resolution_status TEXT NOT NULL CHECK(resolution_status IN ('unresolved','resolved')),
            human_review_required INTEGER NOT NULL CHECK(human_review_required IN (0,1)),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(run_id,group_id) REFERENCES research_claim_group_verifications(run_id,group_id),
            FOREIGN KEY(run_id,opposing_group_id) REFERENCES research_claim_group_verifications(run_id,group_id)
        );
        CREATE INDEX IF NOT EXISTS idx_research_verification_job ON research_verification_runs(job_id,created_at);
        CREATE TRIGGER IF NOT EXISTS research_verification_run_terminal BEFORE UPDATE ON research_verification_runs
            WHEN OLD.status != 'running' BEGIN SELECT RAISE(ABORT,'Verification run is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS research_verification_run_no_delete BEFORE DELETE ON research_verification_runs
            BEGIN SELECT RAISE(ABORT,'Verification history is append-only'); END;
    `);
    for (const table of ["research_source_classifications", "research_claim_classifications", "research_claim_groups",
        "research_claim_group_verifications", "research_claim_group_members", "research_claim_group_sources",
        "research_claim_relations", "research_contradictions"]) {
        for (const operation of ["UPDATE", "DELETE"]) db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_${operation.toLowerCase()}_blocked
            BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Research verification history is append-only'); END;`);
        if (table !== "research_claim_groups") db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_running_only
            BEFORE INSERT ON ${table} WHEN NOT EXISTS(SELECT 1 FROM research_verification_runs WHERE id=NEW.run_id AND status='running')
            BEGIN SELECT RAISE(ABORT,'Verification run must be running'); END;`);
    }
}
