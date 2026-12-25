import type Database from "better-sqlite3";

export function createResearchBlockerSchema(db:Database.Database):void {
    db.exec(`CREATE TABLE IF NOT EXISTS research_targeted_extractions (
        extraction_id TEXT PRIMARY KEY REFERENCES research_claim_extractions(id),
        research_run_id TEXT NOT NULL REFERENCES research_discovery_runs(id),
        target_verification_run_id TEXT NOT NULL, target_group_id TEXT NOT NULL,
        target_claim_text TEXT NOT NULL, purpose TEXT NOT NULL,
        source_id TEXT NOT NULL REFERENCES research_sources(id), source_sha256 TEXT NOT NULL,
        trigger_kind TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(research_run_id,target_group_id,source_id,source_sha256),
        FOREIGN KEY(target_verification_run_id,target_group_id) REFERENCES research_claim_group_verifications(run_id,group_id)
    );
    CREATE TABLE IF NOT EXISTS research_targeted_evidence (
        id TEXT PRIMARY KEY, extraction_id TEXT NOT NULL REFERENCES research_targeted_extractions(extraction_id),
        kind TEXT NOT NULL CHECK(kind IN ('support','qualification','scope_restriction','counterevidence')),
        evidence_text TEXT NOT NULL, evidence_start INTEGER NOT NULL, evidence_end INTEGER NOT NULL,
        detail_kind TEXT NOT NULL DEFAULT 'legacy',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS research_claim_group_resolutions (
        run_id TEXT NOT NULL, group_id TEXT NOT NULL,
        evidence_id TEXT NOT NULL REFERENCES research_targeted_evidence(id),
        resolution TEXT NOT NULL CHECK(resolution IN ('contradicted','scope_mismatch')),
        original_core_reasons_json TEXT NOT NULL, final_publication_relevance TEXT NOT NULL CHECK(final_publication_relevance='removable'),
        reasoning TEXT NOT NULL, factors_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(run_id,group_id), FOREIGN KEY(run_id,group_id) REFERENCES research_claim_group_verifications(run_id,group_id)
    );
    CREATE TABLE IF NOT EXISTS research_targeted_conflicts (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, group_id TEXT NOT NULL,
        evidence_id TEXT NOT NULL REFERENCES research_targeted_evidence(id),
        severity TEXT NOT NULL CHECK(severity='material'), resolution_status TEXT NOT NULL CHECK(resolution_status='unresolved'),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(run_id,group_id) REFERENCES research_claim_group_verifications(run_id,group_id)
    );`);
    for(const table of ["research_targeted_extractions","research_targeted_evidence","research_claim_group_resolutions","research_targeted_conflicts"])
        for(const op of ["UPDATE","DELETE"])db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_${op.toLowerCase()}_blocked BEFORE ${op} ON ${table}
            BEGIN SELECT RAISE(ABORT,'Blocker review history is append-only'); END;`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS targeted_attempt_running BEFORE INSERT ON research_targeted_extractions
        WHEN NOT EXISTS(SELECT 1 FROM research_discovery_runs d JOIN research_claim_extractions e ON e.job_id=d.job_id
            JOIN research_verification_runs v ON v.job_id=d.job_id AND v.id=NEW.target_verification_run_id
            WHERE d.id=NEW.research_run_id AND d.status='running' AND e.id=NEW.extraction_id AND e.status='running'
            AND e.source_id=NEW.source_id AND e.source_sha256=NEW.source_sha256)
        BEGIN SELECT RAISE(ABORT,'Targeted extraction needs active research and extraction'); END;
        CREATE TRIGGER IF NOT EXISTS targeted_evidence_running BEFORE INSERT ON research_targeted_evidence
        WHEN NOT EXISTS(SELECT 1 FROM research_claim_extractions WHERE id=NEW.extraction_id AND status='running')
        BEGIN SELECT RAISE(ABORT,'Targeted evidence requires running extraction'); END;
        CREATE TRIGGER IF NOT EXISTS blocker_resolution_running BEFORE INSERT ON research_claim_group_resolutions
        WHEN NOT EXISTS(SELECT 1 FROM research_verification_runs WHERE id=NEW.run_id AND status='running')
        BEGIN SELECT RAISE(ABORT,'Resolution requires running verification'); END;`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS targeted_conflict_running BEFORE INSERT ON research_targeted_conflicts
        WHEN NOT EXISTS(SELECT 1 FROM research_verification_runs WHERE id=NEW.run_id AND status='running')
        BEGIN SELECT RAISE(ABORT,'Conflict requires running verification'); END;`);
}

export function ensureResearchBlockerKindDetail(db:Database.Database):void {
    const columns=db.prepare("PRAGMA table_info(research_targeted_evidence)").all() as {name:string}[];
    if(!columns.some(column=>column.name==="detail_kind"))
        db.exec("ALTER TABLE research_targeted_evidence ADD COLUMN detail_kind TEXT NOT NULL DEFAULT 'legacy'");
}
