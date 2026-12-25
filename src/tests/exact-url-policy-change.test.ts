import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { parse } from "yaml";
import { initializeSchema } from "../db/schema.js";
import { bootstrapLocalAdministrator, initializeOperatorAuthSchema, createOperatorSession, resolveOperatorSession, revokeOperatorSession } from "../operator/api/auth.js";
import { applyBatteryExactUrlPolicyChange, BATTERY_SOURCE_POLICY_CONFIRMATION, BATTERY_SOURCE_URLS, prepareBatteryExactUrlPolicy } from "../core/exact-url-policy-change.js";

const seedPolicy = `network:\n  allowed_exact_urls:\n    - https://kept.example/path\n  allowed_domains_initial:\n    - example.org\nURL_security:\n  allowed_schemes:\n    - https\n  redirects:\n    max: 5\n`;
const allow = (urls: string[], url: string) => urls.includes(url) ? { status: "allowed" as const, reason: "trusted_exact_url_policy" } : { status: "approval_required" as const, reason: "domain_not_allowed" };

test("exact URL change preserves the policy, records server principal audit, and confirms both exact resolver results", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-exact-policy-"));
  const configPath = path.join(directory, "security-policy.yaml");
  fs.writeFileSync(configPath, seedPolicy, "utf8");
  const db = new Database(":memory:"); initializeSchema(db); initializeOperatorAuthSchema(db);
  try {
    const operator = await bootstrapLocalAdministrator(db, "policy.operator", "isolated policy operator password");
    const session = await createOperatorSession(db, operator.username, "isolated policy operator password", "127.0.0.1");
    assert.ok(session);
    const principal = resolveOperatorSession(db, session.token);
    assert.ok(principal);
    const prepared = prepareBatteryExactUrlPolicy(seedPolicy);
    assert.deepEqual(prepared.afterUrls, ["https://kept.example/path", ...BATTERY_SOURCE_URLS]);
    assert.deepEqual(parse(prepared.content).network.allowed_domains_initial, ["example.org"]);
    const beforeSha256 = crypto.createHash("sha256").update(seedPolicy).digest("hex");
    assert.throws(() => applyBatteryExactUrlPolicyChange({ db, operator: principal, confirmation: "yes", expectedBeforeSha256: beforeSha256, configPath,
      resolvePermission: url => allow(parse(fs.readFileSync(configPath, "utf8")).network.allowed_exact_urls, url) }), /confirmation/);
    assert.equal(fs.readFileSync(configPath, "utf8"), seedPolicy);

    const result = applyBatteryExactUrlPolicyChange({ db, operator: principal, confirmation: BATTERY_SOURCE_POLICY_CONFIRMATION, expectedBeforeSha256: beforeSha256,
      configPath, now: () => new Date("2026-10-28T12:00:00.000Z"),
      resolvePermission: url => allow(parse(fs.readFileSync(configPath, "utf8")).network.allowed_exact_urls, url) });
    assert.equal(result.alreadyApplied, false);
    assert.deepEqual(result.permissions.map(item => item.permission), BATTERY_SOURCE_URLS.map(url => allow(result.afterUrls, url)));
    const after = parse(fs.readFileSync(configPath, "utf8"));
    assert.deepEqual(after.network.allowed_exact_urls, result.afterUrls);
    assert.deepEqual(after.network.allowed_domains_initial, ["example.org"]);
    const events = db.prepare("SELECT type,payload_json FROM events ORDER BY id").all() as Array<{type:string;payload_json:string}>;
    assert.deepEqual(events.map(event => event.type), ["security_policy_exact_url_change_prepared", "security_policy_exact_url_change_applied"]);
    const audit = JSON.parse(events[1]!.payload_json);
    assert.equal(audit.operatorId, operator.id); assert.equal(audit.operatorUsername, operator.username);
    assert.equal(audit.changeId, result.changeId); assert.equal(audit.changedAt, result.changedAt);
    assert.deepEqual(audit.beforeUrls, ["https://kept.example/path"]); assert.deepEqual(audit.afterUrls, result.afterUrls);
    assert.equal(audit.beforeSha256, crypto.createHash("sha256").update(seedPolicy).digest("hex"));
    assert.equal(audit.afterSha256, result.afterSha256); assert.match(audit.purpose, /f46f9650-d70d-4bce-a264-c2d184206da5/);
    assert.throws(() => db.prepare("DELETE FROM events WHERE type LIKE 'security_policy_exact_url_change_%'").run(), /immutable/);
    assert.equal(db.prepare("SELECT count(*) n FROM operator_sessions WHERE revoked_at IS NULL").get() && (db.prepare("SELECT count(*) n FROM operator_sessions WHERE revoked_at IS NULL").get() as {n:number}).n, 1);
    revokeOperatorSession(db, session.token);
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("exact URL policy change rejects inactive principals, unknown URLs, and non-policy modifications", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-exact-policy-"));
  const configPath = path.join(directory, "security-policy.yaml"); fs.writeFileSync(configPath, seedPolicy, "utf8");
  const db = new Database(":memory:"); initializeSchema(db); initializeOperatorAuthSchema(db);
  try {
    const operator = await bootstrapLocalAdministrator(db, "policy.operator", "isolated policy operator password");
    const principal = { ...operator, id: "not-the-server-principal" };
    assert.throws(() => applyBatteryExactUrlPolicyChange({ db, operator: principal, confirmation: BATTERY_SOURCE_POLICY_CONFIRMATION,
      expectedBeforeSha256: crypto.createHash("sha256").update(seedPolicy).digest("hex"), configPath }), /identity/);
    assert.throws(() => prepareBatteryExactUrlPolicy(`${seedPolicy}\nnot: [valid`), /YAML|end of the stream|flow sequence/u);
    assert.equal(fs.readFileSync(configPath, "utf8"), seedPolicy);
    assert.equal((db.prepare("SELECT count(*) n FROM events").get() as {n:number}).n, 0);
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the production permission resolver allows only the two approved URL identities", async () => {
  const originalCwd = process.cwd();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-real-policy-resolver-"));
  const configDirectory = path.join(directory, "config"); fs.mkdirSync(configDirectory);
  const configPath = path.join(configDirectory, "security-policy.yaml");
  const liveSource = fs.readFileSync(path.resolve(originalCwd, "config/security-policy.yaml"), "utf8");
  const source = liveSource.split(/\r?\n/u).filter(line => !BATTERY_SOURCE_URLS.some(url => line.trim() === `- ${url}`)).join(liveSource.includes("\r\n") ? "\r\n" : "\n");
  fs.writeFileSync(configPath, source, "utf8");
  const db = new Database(":memory:"); initializeSchema(db); initializeOperatorAuthSchema(db);
  try {
    process.chdir(directory);
    const { researchUrlPermission } = await import("../core/research-fetch.js");
    for (const url of BATTERY_SOURCE_URLS) assert.deepEqual(researchUrlPermission(url), { status: "approval_required", reason: "domain_not_allowed" });
    const operator = await bootstrapLocalAdministrator(db, "policy.operator", "isolated policy operator password");
    const result = applyBatteryExactUrlPolicyChange({ db, operator, confirmation: BATTERY_SOURCE_POLICY_CONFIRMATION,
      expectedBeforeSha256: crypto.createHash("sha256").update(source, "utf8").digest("hex"), configPath });
    assert.deepEqual(result.permissions.map(item => item.permission), BATTERY_SOURCE_URLS.map(() => ({ status: "allowed", reason: "trusted_exact_url_policy" })));
    for (const url of BATTERY_SOURCE_URLS) assert.deepEqual(researchUrlPermission(url), { status: "allowed", reason: "trusted_exact_url_policy" });
    assert.deepEqual(researchUrlPermission("https://www.ti.com/product/OTHER"), { status: "approval_required", reason: "domain_not_allowed" });
    assert.deepEqual(researchUrlPermission("https://www.analog.com/en/resources/technical-articles/another-page.html"), { status: "approval_required", reason: "domain_not_allowed" });
    assert.deepEqual(researchUrlPermission("http://www.ti.com/product/BQ27441-G1"), { status: "blocked_by_policy", reason: "https_required" });
  } finally { process.chdir(originalCwd); db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("already-effective URLs require authenticated audit attestation without false file-change attribution", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-exact-policy-attest-"));
  const configPath = path.join(directory, "security-policy.yaml");
  const existing = prepareBatteryExactUrlPolicy(seedPolicy).content;
  fs.writeFileSync(configPath, existing, "utf8");
  const db = new Database(":memory:"); initializeSchema(db); initializeOperatorAuthSchema(db);
  try {
    const operator = await bootstrapLocalAdministrator(db, "policy.operator", "isolated policy operator password");
    const hash = crypto.createHash("sha256").update(existing, "utf8").digest("hex");
    const resolver = (url: string) => allow(parse(fs.readFileSync(configPath, "utf8")).network.allowed_exact_urls, url);
    const result = applyBatteryExactUrlPolicyChange({ db, operator, confirmation: BATTERY_SOURCE_POLICY_CONFIRMATION,
      expectedBeforeSha256: hash, configPath, resolvePermission: resolver });
    assert.equal(result.alreadyApplied, true);
    assert.equal(fs.readFileSync(configPath, "utf8"), existing);
    const row = db.prepare("SELECT type,payload_json FROM events").get() as {type:string;payload_json:string};
    const audit = JSON.parse(row.payload_json);
    assert.equal(row.type, "security_policy_exact_url_state_approved");
    assert.equal(audit.result, "operator_attested_existing_exact_url_policy");
    assert.equal(audit.operatorId, operator.id);
    assert.equal(audit.beforeSha256, audit.afterSha256);
    assert.deepEqual(audit.beforeUrls, audit.afterUrls);
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("current repository policy grants only the two requested exact URLs", async () => {
  const { researchUrlPermission } = await import("../core/research-fetch.js");
  for (const url of BATTERY_SOURCE_URLS) assert.deepEqual(researchUrlPermission(url), { status: "allowed", reason: "trusted_exact_url_policy" });
  assert.deepEqual(researchUrlPermission("https://www.ti.com/product/OTHER"), { status: "approval_required", reason: "domain_not_allowed" });
  assert.deepEqual(researchUrlPermission("https://www.analog.com/en/resources/technical-articles/another-page.html"), { status: "approval_required", reason: "domain_not_allowed" });
  assert.deepEqual(researchUrlPermission("http://www.ti.com/product/BQ27441-G1"), { status: "blocked_by_policy", reason: "https_required" });
});
