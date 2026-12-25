import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";
import { researchUrlPermission, type ResearchPermission } from "./research-fetch.js";

export const BATTERY_SOURCE_URLS = [
  "https://www.ti.com/product/BQ27441-G1",
  "https://www.analog.com/en/resources/technical-articles/a-closer-look-at-state-of-charge-and-state-health-estimation-tech.html",
] as const;
export const BATTERY_SOURCE_POLICY_CONFIRMATION = "AUTHORIZE THESE TWO EXACT URLS";
const PURPOSE = "Read-only technical source retrieval for battery research job f46f9650-d70d-4bce-a264-c2d184206da5";

type Policy = { network: { allowed_exact_urls: string[]; [key: string]: unknown }; [key: string]: unknown };
export type ExactUrlPolicyChangeResult = {
  changeId: string;
  operator: Pick<OperatorPrincipal, "id" | "username">;
  changedAt: string;
  beforeUrls: string[];
  afterUrls: string[];
  beforeSha256: string;
  afterSha256: string;
  permissions: Array<{ url: string; permission: ResearchPermission }>;
  alreadyApplied: boolean;
};

function sha256(value: string): string { return crypto.createHash("sha256").update(value, "utf8").digest("hex"); }
function parsePolicy(source: string): Policy {
  const value = parse(source) as Policy;
  if (!value || typeof value !== "object" || !value.network || !Array.isArray(value.network.allowed_exact_urls) ||
      value.network.allowed_exact_urls.some(url => typeof url !== "string")) {
    throw new Error("security-policy.yaml has an invalid network.allowed_exact_urls value");
  }
  return value;
}

/** Produces a byte-preserving, two-entry-only edit to the exact URL list. */
export function prepareBatteryExactUrlPolicy(source: string): { content: string; beforeUrls: string[]; afterUrls: string[] } {
  const policy = parsePolicy(source);
  const beforeUrls = [...policy.network.allowed_exact_urls];
  const afterUrls = [...beforeUrls];
  for (const url of BATTERY_SOURCE_URLS) if (!afterUrls.includes(url)) afterUrls.push(url);
  if (afterUrls.length === beforeUrls.length) return { content: source, beforeUrls, afterUrls };

  const expected = structuredClone(policy);
  expected.network.allowed_exact_urls = afterUrls;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex(line => /^  allowed_exact_urls:\s*(?:#.*)?$/u.test(line));
  if (start < 0) throw new Error("network.allowed_exact_urls section was not found");
  let end = start + 1;
  while (end < lines.length && !/^  [A-Za-z0-9_-]+:\s*(?:#.*)?$/u.test(lines[end]!)) end++;
  const additions = BATTERY_SOURCE_URLS.filter(url => !beforeUrls.includes(url)).map(url => `    - ${url}`);
  lines.splice(end, 0, ...additions);
  const content = lines.join(newline);
  const afterPolicy = parsePolicy(content);
  if (!isDeepStrictEqual(afterPolicy, expected)) throw new Error("Proposed policy edit changed fields outside network.allowed_exact_urls");
  return { content, beforeUrls, afterUrls };
}

function atomicReplace(filePath: string, content: string): void {
  const directory = path.dirname(filePath);
  const mode = fs.statSync(filePath).mode;
  const temporary = path.join(directory, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, filePath);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function writeAudit(db: Database.Database, type: string, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(NULL,?,?)").run(type, JSON.stringify(payload));
}
function ensurePolicyAuditImmutability(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS security_policy_audit_no_update BEFORE UPDATE ON events
    WHEN OLD.type LIKE 'security_policy_exact_url_%'
    BEGIN SELECT RAISE(ABORT,'Security policy authorization audit records are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS security_policy_audit_no_delete BEFORE DELETE ON events
    WHEN OLD.type LIKE 'security_policy_exact_url_%'
    BEGIN SELECT RAISE(ABORT,'Security policy authorization audit records are immutable'); END;
  `);
}

/** Authenticated, interactive CLI calls this only after exact typed confirmation. */
export function applyBatteryExactUrlPolicyChange(input: {
  db: Database.Database;
  operator: OperatorPrincipal;
  confirmation: string;
  expectedBeforeSha256: string;
  configPath?: string;
  resolvePermission?: (url: string) => ResearchPermission;
  now?: () => Date;
}): ExactUrlPolicyChangeResult {
  assertActiveOperator(input.db, input.operator);
  if (input.confirmation !== BATTERY_SOURCE_POLICY_CONFIRMATION) throw new Error("Exact policy confirmation did not match");
  const configPath = path.resolve(input.configPath ?? path.join(process.cwd(), "config", "security-policy.yaml"));
  if (path.basename(configPath).toLowerCase() !== "security-policy.yaml") throw new Error("Only security-policy.yaml may be changed");
  const lockPath = `${configPath}.operator-change.lock`;
  let lockFd: number | undefined;
  try { lockFd = fs.openSync(lockPath, "wx", 0o600); }
  catch { throw new Error("A security policy change is already in progress or its lock requires operator review"); }

  const changeId = crypto.randomUUID();
  const changedAt = (input.now?.() ?? new Date()).toISOString();
  let original = "";
  let preparedAudit = false;
  let effectiveWrite = false;
  let completedAudit = false;
  try {
    fs.writeSync(lockFd, JSON.stringify({ changeId, pid: process.pid, startedAt: changedAt }));
    fs.fsyncSync(lockFd);
    original = fs.readFileSync(configPath, "utf8");
    if (sha256(original) !== input.expectedBeforeSha256) throw new Error("Security policy changed after the operator reviewed it; no policy edit was applied");
    const prepared = prepareBatteryExactUrlPolicy(original);
    if (prepared.content === original) {
      const resolver = input.resolvePermission ?? researchUrlPermission;
      const permissions = BATTERY_SOURCE_URLS.map(url => ({ url, permission: resolver(url) }));
      if (permissions.some(item => item.permission.status !== "allowed" || item.permission.reason !== "trusted_exact_url_policy")) throw new Error("Policy already contains the URLs but the effective resolver does not allow both through exact URL policy");
      ensurePolicyAuditImmutability(input.db);
      const currentSha256 = sha256(original);
      const audit = { action: "security_policy_exact_url_state_approved", actor: "operator", operatorId: input.operator.id,
        operatorUsername: input.operator.username, tool: "policy:authorize-battery-sources", risk_class: "high", changeId,
        changedAt, purpose: PURPOSE, configPath: path.relative(process.cwd(), configPath).replaceAll("\\", "/"),
        beforeUrls: prepared.beforeUrls, afterUrls: prepared.afterUrls, beforeSha256: currentSha256, afterSha256: currentSha256,
        result: "operator_attested_existing_exact_url_policy", permissions };
      input.db.pragma("synchronous = FULL");
      input.db.transaction(() => writeAudit(input.db, "security_policy_exact_url_state_approved", audit))();
      return { changeId, operator: { id: input.operator.id, username: input.operator.username }, changedAt,
        beforeUrls: prepared.beforeUrls, afterUrls: prepared.afterUrls, beforeSha256: sha256(original), afterSha256: sha256(original), permissions, alreadyApplied: true };
    }
    const afterSha256 = sha256(prepared.content);
    const auditBase = { action: "security_policy_exact_url_change", actor: "operator", operatorId: input.operator.id,
      operatorUsername: input.operator.username, tool: "policy:authorize-battery-sources", risk_class: "high", changeId,
      changedAt, purpose: PURPOSE, configPath: path.relative(process.cwd(), configPath).replaceAll("\\", "/"),
      beforeUrls: prepared.beforeUrls, afterUrls: prepared.afterUrls, beforeSha256: sha256(original), afterSha256 };
    input.db.pragma("synchronous = FULL");
    ensurePolicyAuditImmutability(input.db);
    input.db.transaction(() => writeAudit(input.db, "security_policy_exact_url_change_prepared", { ...auditBase, result: "authorized_pending" }))();
    preparedAudit = true;

    // Detect edits made while the operator was authenticating or confirming.
    if (sha256(fs.readFileSync(configPath, "utf8")) !== auditBase.beforeSha256) throw new Error("Security policy changed after audit preparation; no policy edit was applied");
    atomicReplace(configPath, prepared.content);
    effectiveWrite = true;
    const resolver = input.resolvePermission ?? researchUrlPermission;
    const permissions = BATTERY_SOURCE_URLS.map(url => ({ url, permission: resolver(url) }));
    if (permissions.some(item => item.permission.status !== "allowed" || item.permission.reason !== "trusted_exact_url_policy")) {
      atomicReplace(configPath, original); effectiveWrite = false;
      throw new Error("Post-write policy resolver did not grant only the intended exact URL permission; original policy restored");
    }
    input.db.transaction(() => writeAudit(input.db, "security_policy_exact_url_change_applied", { ...auditBase, result: "succeeded", permissions }))();
    completedAudit = true;
    return { changeId, operator: { id: input.operator.id, username: input.operator.username }, changedAt,
      beforeUrls: prepared.beforeUrls, afterUrls: prepared.afterUrls, beforeSha256: auditBase.beforeSha256,
      afterSha256, permissions, alreadyApplied: false };
  } catch (error) {
    if (effectiveWrite) {
      try { atomicReplace(configPath, original); effectiveWrite = false; }
      catch { /* the prepared audit row and retained lock make the partial state explicit */ }
    }
    if (preparedAudit) {
      try { input.db.transaction(() => writeAudit(input.db, "security_policy_exact_url_change_failed", {
        action: "security_policy_exact_url_change", actor: "operator", operatorId: input.operator.id,
        operatorUsername: input.operator.username, tool: "policy:authorize-battery-sources", risk_class: "high",
        changeId, changedAt, result: effectiveWrite ? "failed_policy_state_requires_operator_reconciliation" : "failed_no_effective_change",
      }))(); } catch { /* prepared row remains a durable audit marker */ }
    }
    throw error;
  } finally {
    if (lockFd !== undefined) fs.closeSync(lockFd);
    if ((!effectiveWrite || completedAudit) && fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  }
}
