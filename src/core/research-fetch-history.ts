import type Database from "better-sqlite3";
import { normalizeDiscoveryUrl } from "./research-discovery-ranking.js";

export type FetchHistoryDisposition = "eligible" | "retryable" | "backoff" | "terminal_for_stage";
export type FetchHistoryDecision = { disposition: FetchHistoryDisposition; reason: string; actualAttempts: number };

const nonTransientStatuses = new Set([401,403,404,410]);
const transientStatuses = new Set([408,429]);

function statusFromMetadata(value: string|null): number|null {
    if (!value) return null;
    try {
        const parsed=JSON.parse(value) as {error?:string};
        const match=typeof parsed.error === "string" ? /Research HTTP status (\d{3})/.exec(parsed.error) : null;
        return match ? Number(match[1]) : null;
    } catch { return null; }
}

export function researchFetchHistory(db: Database.Database, jobId: string, researchStageRunId: string, rawUrl: string): FetchHistoryDecision {
    const normalized=normalizeDiscoveryUrl(rawUrl);
    if (!normalized) return {disposition:"terminal_for_stage",reason:"invalid_normalized_url",actualAttempts:0};
    const rows=db.prepare(`SELECT a.outcome,a.reason,a.source_id,s.status,s.metadata_json,s.http_status,c.url,c.normalized_url
        FROM research_discovery_actions a
        JOIN research_discovery_runs r ON r.id=a.research_run_id
        JOIN research_discovery_candidates c ON c.id=a.candidate_id AND c.research_run_id=a.research_run_id
        LEFT JOIN research_sources s ON s.id=a.source_id OR (s.job_id=r.job_id AND s.url=c.url)
        WHERE r.job_id=? AND r.research_stage_run_id=?
        ORDER BY a.created_at,a.rowid`).all(jobId,researchStageRunId) as {
        outcome:string;reason:string;source_id:string|null;status:string|null;metadata_json:string|null;http_status:number|null;url:string;normalized_url:string|null
    }[];
    const matching=rows.filter(row=>normalizeDiscoveryUrl(row.normalized_url ?? row.url)===normalized);
    const attempts=matching.filter(row=>row.outcome==="fetch_attempt").length;
    if (matching.some(row=>row.outcome==="blocked_by_policy" && row.reason==="ssrf_or_redirect_policy_rejected"))
        return {disposition:"terminal_for_stage",reason:"historical_hard_fetch_rejection",actualAttempts:attempts};
    const sourceFailures=matching.filter(row=>(row.source_id || row.status) && (row.status==="failed" || row.status==="rejected"));
    for (const failure of sourceFailures) {
        const status=failure.http_status ?? statusFromMetadata(failure.metadata_json);
        if (status !== null && nonTransientStatuses.has(status))
            return {disposition:"terminal_for_stage",reason:"historical_non_transient_fetch_failure",actualAttempts:attempts};
        const error=failure.metadata_json ?? "";
        if (status !== null && !transientStatuses.has(status) && status >= 400 && status < 500)
            return {disposition:"terminal_for_stage",reason:"historical_non_transient_fetch_failure",actualAttempts:attempts};
        if (status !== null && (transientStatuses.has(status) || status >= 500)) {
            if (attempts >= 2) return {disposition:"terminal_for_stage",reason:"historical_fetch_retry_budget_exhausted",actualAttempts:attempts};
            return {disposition:"retryable",reason:"historical_transient_fetch_failure_retryable",actualAttempts:attempts};
        }
        if (/timeout|timed out|network|connection|transport/i.test(error)) {
            if (attempts >= 2) return {disposition:"terminal_for_stage",reason:"historical_fetch_retry_budget_exhausted",actualAttempts:attempts};
            return {disposition:"retryable",reason:"historical_transient_fetch_failure_retryable",actualAttempts:attempts};
        }
    }
    if (attempts >= 2) return {disposition:"terminal_for_stage",reason:"historical_fetch_retry_budget_exhausted",actualAttempts:attempts};
    if (attempts > 0) return {disposition:"retryable",reason:"historical_fetch_failure_retryable",actualAttempts:attempts};
    return {disposition:"eligible",reason:"no_stage_fetch_history",actualAttempts:0};
}
