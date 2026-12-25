import React, { useState } from "react";
import { postApi, type ResearchSourceRefreshReadiness, type ResearchSourceRefreshResult } from "./api.js";
import { canSubmitSourceRefresh, sourceRefreshCardView } from "./research-source-refresh-view.js";

export type ResearchSourceRefreshCardProps = {
  jobId: string;
  source: { id: string; url: string; sha256: string; currentContentSha256?: string | null; refreshReadiness?: ResearchSourceRefreshReadiness | null };
  actionsEnabled: boolean;
  identityAvailable: boolean;
  isAdmin: boolean;
  onRefreshed: () => void;
};

export function ResearchSourceRefreshCard({ jobId, source, actionsEnabled, identityAvailable, isAdmin, onRefreshed }: ResearchSourceRefreshCardProps) {
  const view = sourceRefreshCardView(source.refreshReadiness, { jobId, sourceId: source.id, historicalContentSha256: source.sha256, currentContentSha256: source.currentContentSha256 ?? null });
  const currentContentSha256 = source.currentContentSha256 ?? view.currentContentSha256;
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ResearchSourceRefreshResult | null>(null);
  const canSubmit = canSubmitSourceRefresh(view, { actionsEnabled, identityAvailable, isAdmin, rationale, busy });

  const refresh = async () => {
    if (!canSubmit || !view.policy) return;
    const policy = view.policy;
    if (!currentContentSha256 || !view.eligible) return;
    const prompt = `Refresh only this exact already-authorized research source?\n${source.url}\nCurrent content SHA-256: ${currentContentSha256}\nPolicy v${policy.version}: ${policy.sha256}\nNo Research or verification will be started.`;
    if (!window.confirm(prompt)) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const value = await postApi<ResearchSourceRefreshResult>(`/api/actions/jobs/${encodeURIComponent(jobId)}/research-sources/${encodeURIComponent(source.id)}/refresh`, {
        jobId, sourceId: source.id, expectedContentSha256: currentContentSha256, policyId: policy.id, policyVersion: policy.version,
        policySha256: policy.sha256, requestId: crypto.randomUUID(), rationale: rationale.trim(), confirmation: "REFRESH EXACT RESEARCH SOURCE",
      });
      setResult(value); setRationale(""); onRefreshed();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Source refresh was rejected; recheck readiness.");
    } finally { setBusy(false); }
  };

  return <details className="source-refresh-card">
    <summary>Source capture refresh · {view.eligible ? "eligible" : "blocked"}</summary>
    <div className="source-refresh-body">
      <p><strong>Exact URL:</strong> <a href={source.url} target="_blank" rel="noreferrer">{source.url}</a></p>
      <p className="mono">Current content SHA-256: {currentContentSha256 ?? "unavailable"}<br />
        Historical extraction SHA-256: {source.sha256}<br />
        Policy binding: {view.policy ? `${view.policy.id} · v${view.policy.version} · ${view.policy.sha256}` : "unavailable"}<br />
        Current publication date: {view.publicationDate ?? "undated"}<br />
        Current update date: {view.updateDate ?? "undated"}{view.updateDateProvenance ? ` · ${view.updateDateProvenance}` : ""}<br />
        Worker: {view.workerState}{view.workerProcessIds.length ? ` (${view.workerProcessIds.join(", ")})` : ""}</p>
      {view.latestCapture && <p className="mono">Latest immutable capture v{view.latestCapture.version} · content {view.latestCapture.contentSha256} · response {view.latestCapture.responseSha256 ?? "legacy response hash unavailable"} · captured {view.latestCapture.capturedAt}</p>}
      {view.latestOperation && <p className="mono">Latest refresh audit operation {view.latestOperation.id} · {view.latestOperation.status} · capture {view.latestOperation.captureId ?? "none"} · {view.latestOperation.createdAt}</p>}
      {view.reasons.length > 0 ? <ul className="review-concerns">{view.reasons.map((reason, index) => <li key={`${reason}-${index}`}>{reason}</li>)}</ul>
        : view.eligible ? <p className="muted">Preflight passed. Refresh reuses the exact active policy rule and normal network protections. It will not verify claims or start Research.</p>
          : <p className="muted">Refresh readiness is unavailable or incomplete. No refresh can be submitted from this state.</p>}
      {!isAdmin && <p className="warning">An authenticated administrator is required.</p>}
      {isAdmin && <><label className="review-rationale">Administrator audit rationale<textarea value={rationale} onChange={event => setRationale(event.target.value)} minLength={12} maxLength={2000} rows={2} disabled={!actionsEnabled || !identityAvailable || !view.eligible || busy} placeholder="Why is a fresh capture needed?" /></label>
        <button className="button" disabled={!canSubmit} onClick={() => void refresh()}>{busy ? "Refreshing…" : "Refresh exact source capture"}</button></>}
      {result && <p className="review-recorded" role="status">{result.status} · capture v{result.captureVersion} · audit operation {result.operationId} · content {result.beforeContentSha256} → {result.afterContentSha256}. Verification was not performed.</p>}
      {error && <p className="action-error" role="alert">{error}</p>}
      {!actionsEnabled && <p className="muted">Operator actions are disabled.</p>}
      {!identityAvailable && <p className="muted">Sign in to use authenticated source refresh.</p>}
    </div>
  </details>;
}
