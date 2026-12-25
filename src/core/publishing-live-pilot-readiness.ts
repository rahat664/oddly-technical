import type Database from "better-sqlite3";
import { getPublishingQueueMediaEligibility } from "./publishing-queue.js";
import { getSchedulerWorkerStatus } from "./publishing-scheduler-worker.js";
import { getQueueBoundReleaseIntent } from "./publishing.js";
import { getFacebookNewReelAuthorization } from "./facebook-reel-queue.js";
import { hasFacebookNewReelQueueSchema } from "../db/publishing-queue-schema.js";

const ACCOUNT_VERIFICATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FACEBOOK_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts"] as const;
const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
const CONTENT_TASKS = new Set(["CREATE_CONTENT", "PROFILE_PLUS_CREATE_CONTENT"]);

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Sanitized, read-only operational report. It never decrypts credentials or calls providers. */
export function getPublishingLivePilotReadiness(db: Database.Database, env: NodeJS.ProcessEnv = process.env, now = new Date()) {
  const configured = db.prepare("SELECT mode,scheduler_enabled,public_execution_enabled FROM publishing_scheduler_config WHERE id='local'").get() as any;
  const accounts = (db.prepare("SELECT id,platform,remote_account_id,display_name,status,scopes_json,tasks_json,updated_at FROM publishing_accounts ORDER BY platform,display_name").all() as any[]).map(row => {
    let storedScopes: string[] = [], storedTasks: string[] = [];
    try { storedScopes = stringArray(JSON.parse(row.scopes_json)); } catch { /* malformed legacy metadata is not evidence */ }
    try { storedTasks = stringArray(JSON.parse(row.tasks_json)); } catch { /* malformed legacy metadata is not evidence */ }
    const latest = db.prepare("SELECT payload_json,created_at FROM publishing_audit_events WHERE account_id=? AND event_type='publishing_account_readiness_checked' ORDER BY created_at DESC,rowid DESC LIMIT 1").get(row.id) as { payload_json: string; created_at: string } | undefined;
    let proof: any = null;
    try { proof = JSON.parse(latest?.payload_json ?? "null"); } catch { /* fail closed */ }
    const checkedAt = latest?.created_at ?? null;
    const checkedMs = checkedAt ? Date.parse(checkedAt) : Number.NaN;
    const updatedMs = Date.parse(String(row.updated_at ?? ""));
    const verificationCurrent = Boolean(
      proof?.ok === true && proof.accountId === row.id && proof.platform === row.platform &&
      proof.remoteAccountId === row.remote_account_id && proof.displayName === row.display_name &&
      proof.identityVerified === true && proof.tokenUsable === true &&
      (row.platform !== "facebook" || proof.requiredScopesPresent === true && proof.requiredPageTaskPresent === true) &&
      Number.isFinite(checkedMs) && Number.isFinite(updatedMs) && checkedMs >= updatedMs &&
      checkedMs <= now.getTime() + 5 * 60_000 && now.getTime() - checkedMs <= ACCOUNT_VERIFICATION_MAX_AGE_MS
    );
    // Facebook scopes/tasks_json can predate User-token verification. A recent,
    // identity-bound account-check audit is authoritative; persisted metadata alone is not.
    const verifiedScopes = row.platform === "facebook" && verificationCurrent ? stringArray(proof.scopes) : [];
    const verifiedTasks = row.platform === "facebook" && verificationCurrent ? stringArray(proof.tasks) : [];
    const requiredScopes = row.platform === "youtube" ? [YOUTUBE_SCOPE] : [...FACEBOOK_SCOPES];
    const effectiveScopes = row.platform === "facebook" ? verifiedScopes : storedScopes;
    const requiredScopesPresent = requiredScopes.every(scope => effectiveScopes.includes(scope));
    const effectiveTasks = row.platform === "facebook" ? verifiedTasks : storedTasks;
    const createContentTaskPresent = row.platform !== "facebook" && row.platform !== "youtube"
      ? false
      : row.platform === "facebook" && verificationCurrent && effectiveTasks.some(task => CONTENT_TASKS.has(task));
    const errorCode = typeof proof?.errorCode === "string" && /^[a-z0-9_:-]{1,180}$/iu.test(proof.errorCode) ? proof.errorCode : null;
    const verificationStatus = verificationCurrent ? "verified_current" : proof?.ok === false ? "failed" : checkedAt ? "stale_or_unbound" : "not_verified";
    return {
      id: row.id,
      platform: row.platform,
      destinationId: row.remote_account_id,
      displayName: row.display_name,
      status: row.status,
      requiredScopes,
      requiredScopesPresent,
      createContentTaskPresent,
      persistedScopes: storedScopes,
      grantedScopes: row.platform === "facebook" ? verifiedScopes : storedScopes,
      grantedTasks: row.platform === "facebook" ? verifiedTasks : storedTasks,
      scopeSource: row.platform === "facebook" ? (verificationCurrent ? "recent_live_verification_audit" : "unverified") : "persisted_oauth_grant",
      verificationStatus,
      verifiedAt: verificationCurrent ? checkedAt : null,
      verificationErrorCode: errorCode,
    };
  });

  const jobIds = (db.prepare("SELECT DISTINCT job_id FROM publishing_deliveries ORDER BY job_id").all() as { job_id: string }[]).map(row => row.job_id);
  const eligibilityChecks = jobIds.flatMap(jobId => getPublishingQueueMediaEligibility(db, jobId).map(item => ({ jobId, deliveryId: item.deliveryId, platform: item.platform, eligible: item.eligible, kind: item.kind, reason: item.reason })));
  const eligible = eligibilityChecks.filter(item => item.eligible).map(({ jobId, deliveryId, platform, kind }) => ({ jobId, deliveryId, platform, kind }));
  const queueRows = db.prepare(`SELECT id,platform,${hasFacebookNewReelQueueSchema(db) ? "reel_lifecycle_state" : "NULL AS reel_lifecycle_state"} FROM publishing_queue_items`).all() as any[];
  const queueCount = queueRows.length;
  const approvedIntentCount = queueRows.filter(queue => {
    const intent = queue.platform === "facebook" && queue.reel_lifecycle_state && queue.reel_lifecycle_state !== "LEGACY_STAGED"
      ? getFacebookNewReelAuthorization(db, queue.id)?.intent
      : getQueueBoundReleaseIntent(db, queue.id);
    return intent?.state === "approved" && intent.exactBinding === true && Date.parse(intent.expiresAt) > now.getTime();
  }).length;
  const worker = getSchedulerWorkerStatus(db, now);
  const gates = {
    actionsEnabled: env.OPERATOR_ACTIONS_ENABLED === "true",
    operatorExecutionEnabled: env.OPERATOR_EXECUTION_ENABLED === "true",
    providerExecutionEnabled: env.PUBLISHING_PROVIDER_EXECUTION_ENABLED === "true",
    publicEnvironmentGate: env.HARNESS_PUBLIC_PUBLISHING_ENABLED === "true",
    databaseSchedulerEnabled: configured?.scheduler_enabled === 1,
    databaseReviewRequired: configured?.mode === "REVIEW_REQUIRED",
    databasePublicExecutionEnabled: configured?.public_execution_enabled === 1,
    workerRunning: worker.running === true,
  };
  const youtube = accounts.some(account => account.platform === "youtube" && account.status === "connected" && account.requiredScopesPresent);
  const facebook = accounts.some(account => account.platform === "facebook" && account.status === "connected" && account.verificationStatus === "verified_current" && account.requiredScopesPresent && account.createContentTaskPresent);
  const blockers: string[] = [];
  if (!youtube) blockers.push("youtube_connected_account_or_force_ssl_scope_missing");
  const connectedFacebook = accounts.find(account => account.platform === "facebook" && account.status === "connected");
  if (!connectedFacebook) blockers.push("facebook_connected_page_missing");
  else if (connectedFacebook.verificationStatus === "failed") blockers.push(connectedFacebook.verificationErrorCode ?? "facebook_live_verification_failed");
  else if (connectedFacebook.verificationStatus !== "verified_current") blockers.push("facebook_live_verification_required");
  else {
    const missing = FACEBOOK_SCOPES.filter(scope => !connectedFacebook.grantedScopes.includes(scope));
    if (missing.length) blockers.push(`facebook_required_permissions_missing:${missing.join(",")}`);
    if (!connectedFacebook.createContentTaskPresent) blockers.push("facebook_create_content_task_missing");
  }
  if (eligible.length === 0) blockers.push("no_eligible_new_media");
  if (approvedIntentCount === 0) blockers.push("no_per_item_release_authorization");
  if (configured?.scheduler_enabled !== 1) blockers.push("scheduler_policy_disabled");
  if (!worker.running) blockers.push("scheduler_worker_not_running");
  if (configured?.public_execution_enabled !== 1) blockers.push("database_public_execution_gate_disabled");
  for (const [key, value] of Object.entries(gates)) {
    if (["actionsEnabled", "operatorExecutionEnabled", "providerExecutionEnabled", "publicEnvironmentGate", "databasePublicExecutionEnabled"].includes(key) && !value) blockers.push(`runtime_gate_missing:${key}`);
  }
  const pilotReady = Object.values(gates).every(Boolean) && eligible.length > 0 && approvedIntentCount > 0 && youtube && facebook;
  return {
    generatedAt: now.toISOString(), readOnly: true, providerCalls: 0,
    providerCapability: {
      youtube: "implemented_requires_force_ssl_scope_and_positive_public_readback",
      facebookReels: "implemented_new_reel_initial_public_finish_and_positive_status_readback",
      facebookLongForm: { state: "BLOCKED", reason: "facebook_page_video_contract_unverified" },
    },
    accounts, eligibleMedia: eligible, eligibleMediaCount: eligible.length, eligibilityChecks,
    artifactAndMetadataQa: { evaluated: true, eligibleCount: eligible.length, blockedCount: eligibilityChecks.length - eligible.length, perItemDispatchRechecksArtifactHashProductionApprovalMetadataAndDestination: true },
    releaseAuthorization: { activeExactApprovedQueueItemCount: approvedIntentCount, queueItemCount: queueCount },
    scheduler: { mode: configured?.mode ?? null, enabled: configured?.scheduler_enabled === 1, publicExecutionEnabled: configured?.public_execution_enabled === 1, workerRunning: worker.running, workerStale: worker.stale },
    runtimeGates: gates, blockers: [...new Set(blockers)], pilotReady,
  };
}
