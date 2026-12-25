import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { bootstrapLocalAdministrator, createOperatorSession, hasOperatorAuthSchema, initializeOperatorAuthSchema, loginRateLimit, recordLoginFailure, resolveOperatorSession, revokeOperatorSession, validateCsrf } from "../operator/api/auth.js";

function fixture() { const db = new Database(":memory:"); initializeSchema(db); initializeOperatorAuthSchema(db); return db; }

test("local administrator bootstrap is one-time and stores only salted password hashes", async () => {
  const db = fixture();
  try {
    const principal = await bootstrapLocalAdministrator(db, "Local.Admin", "a long isolated test password");
    const stored = db.prepare("SELECT username,password_salt,password_hash FROM operator_users WHERE id=?").get(principal.id) as { username:string;password_salt:Buffer;password_hash:Buffer };
    assert.equal(stored.username, "local.admin");
    assert.equal(stored.password_salt.length, 32);
    assert.equal(stored.password_hash.length, 64);
    assert.notEqual(stored.password_hash.toString("utf8"), "a long isolated test password");
    await assert.rejects(() => bootstrapLocalAdministrator(db, "other.admin", "another long isolated password"), /already initialized/i);
  } finally { db.close(); }
});

test("login issues an unpredictable hashed session, validates expiry and CSRF, and logout revokes it", async () => {
  const db = fixture();
  try {
    await bootstrapLocalAdministrator(db, "operator.one", "correct horse battery staple");
    assert.equal(await createOperatorSession(db, "operator.one", "incorrect password", "127.0.0.9"), null);
    const session = await createOperatorSession(db, "operator.one", "correct horse battery staple", "127.0.0.9");
    assert.ok(session);
    assert.ok(session.token.length >= 40);
    assert.equal((db.prepare("SELECT token_hash FROM operator_sessions").get() as { token_hash:string }).token_hash.includes(session.token), false);
    assert.equal(resolveOperatorSession(db, session.token)?.id, session.operator.id);
    assert.equal(validateCsrf(db, session.token, session.csrfToken), true);
    assert.equal(validateCsrf(db, session.token, "attacker-token"), false);
    const expire = new Date(Date.now() - 1_000).toISOString();
    db.prepare("UPDATE operator_sessions SET expires_at=?").run(expire);
    assert.equal(resolveOperatorSession(db, session.token, new Date(Date.now() + 2_000)), null);
    assert.equal(validateCsrf(db, session.token, session.csrfToken), false);
    db.prepare("UPDATE operator_sessions SET expires_at=?").run(new Date(Date.now() + 60_000).toISOString());
    revokeOperatorSession(db, session.token);
    assert.equal(resolveOperatorSession(db, session.token), null);
  } finally { db.close(); }
});

test("login limiter blocks repeated failures for the local client window", () => {
  const address = "127.0.0.42";
  const start = Date.now() + 10_000;
  for (let i = 0; i < 5; i++) recordLoginFailure(address, start + i);
  assert.equal(loginRateLimit(address, start + 6).allowed, false);
  assert.equal(loginRateLimit(address, start + 16 * 60_000).allowed, true);
});

test("auth schema initialization is additive and does not alter the core schema version", () => {
  const db = fixture();
  try {
    assert.equal(hasOperatorAuthSchema(db), true);
    assert.equal((db.pragma("user_version") as Array<{user_version:number}>)[0]?.user_version, 14);
  } finally { db.close(); }
});
