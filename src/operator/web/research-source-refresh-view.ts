import type { ResearchSourceRefreshReadiness } from "./api.js";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
const text = (value: unknown): string | null => typeof value === "string" ? value : null;

export type SourceRefreshCardView = {
  eligible: boolean;
  policy: ResearchSourceRefreshReadiness["policy"];
  currentContentSha256: string | null;
  publicationDate: string | null;
  updateDate: string | null;
  updateDateProvenance: string | null;
  workerState: "absent" | "present" | "unknown";
  workerProcessIds: number[];
  reasons: string[];
  latestCapture: ResearchSourceRefreshReadiness["latestCapture"];
  latestOperation: ResearchSourceRefreshReadiness["latestOperation"];
};

export function canSubmitSourceRefresh(view: SourceRefreshCardView, access: { actionsEnabled: boolean; identityAvailable: boolean; isAdmin: boolean; rationale: string; busy: boolean }): boolean {
  return view.eligible && view.policy !== null && access.actionsEnabled && access.identityAvailable && access.isAdmin && access.rationale.trim().length >= 12 && !access.busy;
}

/** Runtime-safe projection for optional and historical API fields. Unknown data always disables refresh. */
export function sourceRefreshCardView(value: unknown, expected: { jobId: string; sourceId: string; historicalContentSha256: string; currentContentSha256?: string | null }): SourceRefreshCardView {
  const readiness = record(value);
  const rawPolicy = record(readiness?.policy);
  const rawWorker = record(readiness?.worker);
  const policy = rawPolicy && typeof rawPolicy.id === "string" && Number.isInteger(rawPolicy.version) && typeof rawPolicy.sha256 === "string"
    ? { id: rawPolicy.id, version: rawPolicy.version as number, sha256: rawPolicy.sha256 }
    : null;
  const workerState = rawWorker?.state === "absent" || rawWorker?.state === "present" ? rawWorker.state : "unknown";
  const processIds = Array.isArray(rawWorker?.processIds) ? rawWorker.processIds.filter((id): id is number => Number.isInteger(id)) : [];
  const reasons = Array.isArray(readiness?.reasons) ? readiness.reasons.filter((reason): reason is string => typeof reason === "string") : [];
  const latestCapture = record(readiness?.latestCapture);
  const safeCapture = latestCapture && typeof latestCapture.id === "string" && Number.isInteger(latestCapture.version) &&
      typeof latestCapture.contentSha256 === "string" && typeof latestCapture.capturedAt === "string"
    ? {
        id: latestCapture.id, version: latestCapture.version as number, contentSha256: latestCapture.contentSha256,
        responseSha256: text(latestCapture.responseSha256), publicationDate: text(latestCapture.publicationDate),
        updateDate: text(latestCapture.updateDate), capturedAt: latestCapture.capturedAt,
      }
    : null;
  const latestOperation = record(readiness?.latestOperation);
  const safeOperation = latestOperation && typeof latestOperation.id === "string" && typeof latestOperation.status === "string" &&
      typeof latestOperation.createdAt === "string"
    ? { id: latestOperation.id, status: latestOperation.status, createdAt: latestOperation.createdAt, captureId: text(latestOperation.captureId) }
    : null;
  const currentContentSha256 = text(readiness?.currentContentSha256);
  const eligible = readiness?.eligible === true && readiness.schemaReady === true && readiness.jobId === expected.jobId &&
    readiness.sourceId === expected.sourceId && typeof currentContentSha256 === "string" && /^[a-f0-9]{64}$/u.test(currentContentSha256) &&
    (expected.currentContentSha256 == null || currentContentSha256 === expected.currentContentSha256) &&
    (!safeCapture || safeCapture.contentSha256 === currentContentSha256) &&
    typeof expected.historicalContentSha256 === "string" && /^[a-f0-9]{64}$/u.test(expected.historicalContentSha256) &&
    policy !== null && workerState === "absent" && reasons.length === 0;
  return {
    eligible,
    policy,
    currentContentSha256,
    publicationDate: text(readiness?.publicationDate),
    updateDate: text(readiness?.updateDate),
    updateDateProvenance: text(readiness?.updateDateProvenance),
    workerState,
    workerProcessIds: processIds,
    reasons,
    latestCapture: safeCapture,
    latestOperation: safeOperation,
  };
}
