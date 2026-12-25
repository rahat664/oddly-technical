import crypto from "node:crypto";
import type Database from "better-sqlite3";

export const OPERATOR_SESSION_COOKIE = "ot_operator_session";
export const OPERATOR_SESSION_TTL_SECONDS = 8 * 60 * 60;
const PASSWORD_BYTES = 64;
const SCRYPT_OPTIONS = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DUMMY_SALT = Buffer.from("operator-auth-dummy-salt-v1", "utf8");
const DUMMY_HASH = Buffer.alloc(PASSWORD_BYTES);

export type OperatorPrincipal = { id: string; username: string; role: "admin" };
export type OperatorSession = { token: string; csrfToken: string; expiresAt: string; operator: OperatorPrincipal };
type UserRow = { id: string; username: string; role: "admin"; password_salt: Buffer; password_hash: Buffer; disabled_at: string | null };
type SessionRow = { token_hash: string; csrf_hash: string; expires_at: string; operator_id: string; username: string; role: "admin" };

export function initializeOperatorAuthSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS operator_users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      role TEXT NOT NULL CHECK (role = 'admin'),
      password_salt BLOB NOT NULL,
      password_hash BLOB NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      disabled_at TEXT
    );
    CREATE TRIGGER IF NOT EXISTS operator_users_single_admin
    BEFORE INSERT ON operator_users
    WHEN EXISTS (SELECT 1 FROM operator_users)
    BEGIN SELECT RAISE(ABORT, 'only one local administrator is supported'); END;
    CREATE TABLE IF NOT EXISTS operator_sessions (
      token_hash TEXT PRIMARY KEY,
      operator_id TEXT NOT NULL REFERENCES operator_users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_operator_sessions_expiry ON operator_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS operator_approval_attributions (
      approval_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE RESTRICT,
      operator_id TEXT NOT NULL REFERENCES operator_users(id) ON DELETE RESTRICT,
      decided_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS operator_approval_attributions_no_update
    BEFORE UPDATE ON operator_approval_attributions
    BEGIN SELECT RAISE(ABORT, 'operator approval attribution is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS operator_approval_attributions_no_delete
    BEFORE DELETE ON operator_approval_attributions
    BEGIN SELECT RAISE(ABORT, 'operator approval attribution is immutable'); END;
  `);
}

export function hasOperatorAuthSchema(db: Database.Database): boolean {
  const required = ["operator_users", "operator_sessions", "operator_approval_attributions"];
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  const names = new Set(rows.map(row => row.name));
  return required.every(name => names.has(name));
}

export function normalizeOperatorUsername(value: unknown): string {
  if (typeof value !== "string") throw new Error("Username must be text");
  const username = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/u.test(username)) throw new Error("Username must be 3–32 letters, numbers, dots, underscores, or hyphens");
  return username;
}

function validatePassword(value: unknown): string {
  if (typeof value !== "string" || value.length < 14 || value.length > 1024) throw new Error("Password must be between 14 and 1024 characters");
  return value;
}

async function hashPassword(password: string, salt: Buffer): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => crypto.scrypt(password, salt, PASSWORD_BYTES, SCRYPT_OPTIONS, (error, key) => error ? reject(error) : resolve(key as Buffer)));
}

export async function bootstrapLocalAdministrator(db: Database.Database, usernameValue: unknown, passwordValue: unknown): Promise<OperatorPrincipal> {
  if (!hasOperatorAuthSchema(db)) throw new Error("Operator authentication schema is not initialized");
  const username = normalizeOperatorUsername(usernameValue);
  const password = validatePassword(passwordValue);
  if ((db.prepare("SELECT count(*) AS count FROM operator_users").get() as { count: number }).count !== 0) throw new Error("Local administrator is already initialized");
  const id = crypto.randomUUID();
  const salt = crypto.randomBytes(32);
  const passwordHash = await hashPassword(password, salt);
  try {
    db.prepare("INSERT INTO operator_users(id,username,role,password_salt,password_hash) VALUES(?,?,'admin',?,?)").run(id, username, salt, passwordHash);
  } catch (cause) {
    throw new Error("Local administrator bootstrap could not be completed", { cause });
  }
  return { id, username, role: "admin" };
}

const loginFailures = new Map<string, { count: number; startedAt: number; blockedUntil: number }>();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

export function loginRateLimit(remoteAddress: string | undefined, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
  const key = remoteAddress ?? "unknown";
  const entry = loginFailures.get(key);
  if (!entry) return { allowed: true, retryAfterSeconds: 0 };
  if (entry.blockedUntil > now) return { allowed: false, retryAfterSeconds: Math.ceil((entry.blockedUntil - now) / 1000) };
  if (now - entry.startedAt >= LOGIN_WINDOW_MS) loginFailures.delete(key);
  return { allowed: true, retryAfterSeconds: 0 };
}

export function recordLoginFailure(remoteAddress: string | undefined, now = Date.now()): void {
  const key = remoteAddress ?? "unknown";
  const old = loginFailures.get(key);
  const entry = !old || now - old.startedAt >= LOGIN_WINDOW_MS ? { count: 0, startedAt: now, blockedUntil: 0 } : old;
  entry.count++;
  if (entry.count >= LOGIN_MAX_FAILURES) entry.blockedUntil = now + LOGIN_WINDOW_MS;
  loginFailures.set(key, entry);
}

export function clearLoginFailures(remoteAddress: string | undefined): void {
  loginFailures.delete(remoteAddress ?? "unknown");
}

function csrfForSession(token: string): string {
  return crypto.createHmac("sha256", token).update("oddly-technical-operator-csrf-v1", "utf8").digest("base64url");
}

export async function createOperatorSession(db: Database.Database, usernameValue: unknown, passwordValue: unknown, remoteAddress: string | undefined): Promise<OperatorSession | null> {
  if (!hasOperatorAuthSchema(db)) return null;
  const rate = loginRateLimit(remoteAddress);
  if (!rate.allowed) return null;
  // Reserve the attempt before asynchronous password work so parallel guesses
  // cannot all pass the limiter at once.
  recordLoginFailure(remoteAddress);
  let username = "";
  try { username = normalizeOperatorUsername(usernameValue); } catch { /* use same password work and generic denial */ }
  const password = typeof passwordValue === "string" && passwordValue.length <= 1024 ? passwordValue : "invalid-password-input";
  const row = username ? db.prepare("SELECT id,username,role,password_salt,password_hash,disabled_at FROM operator_users WHERE username=? COLLATE NOCASE").get(username) as UserRow | undefined : undefined;
  const salt = row?.password_salt ?? DUMMY_SALT;
  const expected = row?.password_hash ?? DUMMY_HASH;
  const actual = await hashPassword(password, salt);
  const valid = Boolean(row && !row.disabled_at && passwordValue === password && actual.length === expected.length && crypto.timingSafeEqual(actual, expected));
  if (!valid) return null;
  clearLoginFailures(remoteAddress);
  const token = crypto.randomBytes(32).toString("base64url");
  const csrfToken = csrfForSession(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OPERATOR_SESSION_TTL_SECONDS * 1000).toISOString();
  db.prepare("INSERT INTO operator_sessions(token_hash,operator_id,created_at,expires_at) VALUES(?,?,?,?)")
    .run(hashToken(token), row!.id, now.toISOString(), expiresAt);
  return { token, csrfToken, expiresAt, operator: { id: row!.id, username: row!.username, role: "admin" } };
}

export function hashToken(token: string): string { return crypto.createHash("sha256").update(token, "utf8").digest("hex"); }

export function resolveOperatorSession(db: Database.Database, token: string | undefined, now = new Date()): (OperatorPrincipal & { csrfToken: string; expiresAt: string }) | null {
  if (!token || !hasOperatorAuthSchema(db)) return null;
  const row = db.prepare(`SELECT s.token_hash,s.expires_at,s.operator_id,u.username,u.role
    FROM operator_sessions s JOIN operator_users u ON u.id=s.operator_id
    WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.disabled_at IS NULL`)
    .get(hashToken(token), now.toISOString()) as SessionRow | undefined;
  if (!row) return null;
  const csrfToken = csrfForSession(token);
  return { id: row.operator_id, username: row.username, role: row.role, csrfToken, expiresAt: row.expires_at };
}

export function validateCsrf(db: Database.Database, token: string | undefined, csrfToken: string | undefined): boolean {
  if (!token || !csrfToken || csrfToken.length > 128 || !hasOperatorAuthSchema(db)) return false;
  const row = db.prepare("SELECT token_hash FROM operator_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at>? ").get(hashToken(token), new Date().toISOString()) as { token_hash: string } | undefined;
  if (!row) return false;
  const expected = Buffer.from(csrfForSession(token));
  const actual = Buffer.from(csrfToken);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function revokeOperatorSession(db: Database.Database, token: string | undefined): void {
  if (!token || !hasOperatorAuthSchema(db)) return;
  db.prepare("UPDATE operator_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL").run(new Date().toISOString(), hashToken(token));
}

export function assertActiveOperator(db: Database.Database, principal: OperatorPrincipal): void {
  if (!principal || !hasOperatorAuthSchema(db)) throw new Error("Authenticated operator principal is required");
  const row = db.prepare("SELECT username,role,disabled_at FROM operator_users WHERE id=?").get(principal.id) as { username: string; role: string; disabled_at: string | null } | undefined;
  if (!row || row.disabled_at || row.role !== "admin" || row.username !== principal.username || principal.role !== "admin") throw new Error("Authenticated operator identity is invalid or no longer active");
}

export function tokenFromCookieHeader(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const entry of header.split(";")) {
    const split = entry.trim().indexOf("=");
    if (split < 0) continue;
    if (entry.trim().slice(0, split) === OPERATOR_SESSION_COOKIE) {
      const value = entry.trim().slice(split + 1);
      return /^[A-Za-z0-9_-]{40,64}$/u.test(value) ? value : undefined;
    }
  }
  return undefined;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase().replace(/^::ffff:/u, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized.startsWith("127.");
}
