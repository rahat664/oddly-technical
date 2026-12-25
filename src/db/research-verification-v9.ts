import type Database from "better-sqlite3";
import { appendResearchEvent } from "./research-audit.js";

export function createVerificationV9(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info(research_verification_runs)").all() as { name: string }[];
    if (!columns.some(c => c.name === "snapshot_json")) db.exec("ALTER TABLE research_verification_runs ADD COLUMN snapshot_json TEXT");
    if (!columns.some(c => c.name === "metrics_json")) db.exec("ALTER TABLE research_verification_runs ADD COLUMN metrics_json TEXT");
    // Resolve pre-v9 duplicate owners transactionally before creating the index.
    const duplicates = db.prepare(`SELECT id,job_id FROM research_verification_runs r WHERE status='running'
        AND EXISTS(SELECT 1 FROM research_verification_runs n WHERE n.job_id=r.job_id AND n.status='running' AND n.rowid>r.rowid)`)
        .all() as { id: string; job_id: string }[];
    for (const run of duplicates) failVerificationRun(db, run.id, "verification_abandoned");
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_verification_one_running ON research_verification_runs(job_id) WHERE status='running';
        CREATE TRIGGER IF NOT EXISTS verification_snapshot_immutable BEFORE UPDATE OF snapshot_json,input_sha256,job_id,policy_json,policy_version,rules_version,as_of ON research_verification_runs
        BEGIN SELECT RAISE(ABORT,'Verification snapshot is immutable'); END;`);
}

export function failVerificationRun(db: Database.Database, runId: string, category: "verification_interrupted" | "verification_abandoned", metrics?: Record<string, unknown>): void {
    db.transaction(() => {
        const run = db.prepare("SELECT job_id FROM research_verification_runs WHERE id=? AND status='running'").get(runId) as { job_id: string } | undefined;
        if (!run) return;
        db.prepare("UPDATE research_verification_runs SET status='failed',finished_at=CURRENT_TIMESTAMP,error=?,metrics_json=COALESCE(?,metrics_json) WHERE id=? AND status='running'")
            .run(category, metrics ? JSON.stringify(metrics) : null, runId);
        appendResearchEvent(db, run.job_id, "research_verification_failed", { runId, error: category, ...(metrics ? { metrics } : {}) });
    })();
}

export function recoverStaleVerifications(db: Database.Database, jobId: string, now: Date, staleSeconds: number): void {
    const rows = db.prepare(`SELECT id FROM research_verification_runs WHERE job_id=? AND status='running'
        AND julianday(started_at) <= julianday(?) - ? / 86400.0`).all(jobId, now.toISOString(), staleSeconds) as { id: string }[];
    for (const row of rows) failVerificationRun(db, row.id, "verification_abandoned");
}
