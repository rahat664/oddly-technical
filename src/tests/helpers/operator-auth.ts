import type Database from "better-sqlite3";
import crypto from "node:crypto";
import { createOperatorSession, initializeOperatorAuthSchema, type OperatorPrincipal } from "../../operator/api/auth.js";

export const TEST_OPERATOR: OperatorPrincipal = {
  id: "a2d84c58-5530-4e68-9124-ea973ac771fa",
  username: "test-operator",
  role: "admin",
};
export const TEST_OPERATOR_PASSWORD = "isolated operator fixture password";
const TEST_SALT = Buffer.alloc(32, 7);
const TEST_PASSWORD_HASH = crypto.scryptSync(TEST_OPERATOR_PASSWORD, TEST_SALT, 64, { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function createTestOperator(db: Database.Database): OperatorPrincipal {
  initializeOperatorAuthSchema(db);
  const existing = db.prepare("SELECT id,username,role FROM operator_users LIMIT 1").get() as OperatorPrincipal | undefined;
  if (existing) return existing;
  db.prepare("INSERT INTO operator_users(id,username,role,password_salt,password_hash) VALUES(?,?,'admin',?,?)")
    .run(TEST_OPERATOR.id, TEST_OPERATOR.username, TEST_SALT, TEST_PASSWORD_HASH);
  return TEST_OPERATOR;
}

export async function createTestOperatorSession(db: Database.Database): Promise<{ Cookie:string; "X-CSRF-Token":string }> {
  createTestOperator(db);
  const session = await createOperatorSession(db, TEST_OPERATOR.username, TEST_OPERATOR_PASSWORD, "127.0.0.1");
  if (!session) throw new Error("Test operator session could not be created");
  return { Cookie: `ot_operator_session=${session.token}`, "X-CSRF-Token": session.csrfToken };
}
