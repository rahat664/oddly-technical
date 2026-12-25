import type Database from "better-sqlite3";
import { recreateDiscoveryRunTerminalTrigger } from "./research-discovery-schema.js";

export function createResearchCandidateReviewSchema(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info(research_discovery_runs)").all() as { name: string }[];
    if (columns.length && !columns.some(column => column.name === "research_stage_run_id")) {
        db.exec("ALTER TABLE research_discovery_runs ADD COLUMN research_stage_run_id TEXT REFERENCES stage_runs(id)");
    }
    db.exec(`
        CREATE TABLE IF NOT EXISTS research_candidate_reviews (
            id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
            research_stage_run_id TEXT NOT NULL REFERENCES stage_runs(id),
            research_run_id TEXT NOT NULL REFERENCES research_discovery_runs(id),
            candidate_id TEXT NOT NULL, normalized_url TEXT NOT NULL,
            decision TEXT NOT NULL CHECK(decision IN ('approved','rejected')),
            note TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(candidate_id,research_run_id) REFERENCES research_discovery_candidates(id,research_run_id)
        );
        CREATE INDEX IF NOT EXISTS idx_candidate_reviews_effective ON research_candidate_reviews(research_stage_run_id,normalized_url,created_at,id);
        CREATE INDEX IF NOT EXISTS idx_candidate_reviews_candidate ON research_candidate_reviews(candidate_id,research_run_id,created_at);
        CREATE TRIGGER IF NOT EXISTS candidate_reviews_update_blocked BEFORE UPDATE ON research_candidate_reviews BEGIN SELECT RAISE(ABORT,'Research candidate review history is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS candidate_reviews_delete_blocked BEFORE DELETE ON research_candidate_reviews BEGIN SELECT RAISE(ABORT,'Research candidate review history is append-only'); END;
    `);
}

export function migrateResearchCandidateReviewV13ToV14(db: Database.Database, failAfterBackfill = false): void {
    const hasStageRuns = (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stage_runs'").get() as unknown) !== undefined;
    if (!hasStageRuns) return;
    db.exec("DROP TRIGGER IF EXISTS discovery_run_terminal");
    createResearchCandidateReviewSchema(db);
    db.exec(`
        UPDATE research_discovery_runs
        SET research_stage_run_id = (
            SELECT sr.id FROM stage_runs sr
            WHERE sr.job_id = research_discovery_runs.job_id AND sr.stage = 'research'
              AND sr.started_at <= research_discovery_runs.created_at
              AND (sr.finished_at IS NULL OR sr.finished_at >= research_discovery_runs.created_at)
            ORDER BY sr.started_at DESC, sr.rowid DESC LIMIT 1
        ) WHERE research_stage_run_id IS NULL;
    `);
    if (failAfterBackfill) throw new Error("simulated candidate-review migration failure");
    recreateDiscoveryRunTerminalTrigger(db);
    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("Candidate review migration foreign-key failure");
}
