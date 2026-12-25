import type Database from "better-sqlite3";

// Callers supply IDs, counts and controlled error codes, never source content,
// prompts, URL queries, credentials or raw provider errors.
export function appendResearchEvent(
    db: Database.Database, jobId: string, type: string, payload: Record<string, unknown>,
): number {
    const result = db.prepare("INSERT INTO events (job_id, type, payload_json) VALUES (?, ?, ?)")
        .run(jobId, type, JSON.stringify({
            action: type, actor: "harness", tool: "research",
            risk_class: type.startsWith("research_source_") ? "medium" : "low",
            result: type.endsWith("_failed") ? "failed" : type.endsWith("_rejected") ? "denied" :
                type.endsWith("_started") ? "started" : "succeeded",
            ...payload,
        }));
    return Number(result.lastInsertRowid);
}
