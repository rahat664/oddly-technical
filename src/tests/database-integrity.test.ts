import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { assertSqliteIntegrity } from "../db/integrity.js";

test("SQLite integrity helper accepts the object rows returned by better-sqlite3", () => {
  const db = new Database(":memory:");
  try {
    assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
    assert.doesNotThrow(() => assertSqliteIntegrity(db, "test_database"));
  } finally { db.close(); }
});

test("SQLite integrity helper reports corruption results instead of accepting or hiding them", () => {
  const fake = { pragma: () => [{ integrity_check: "row 3 missing from index ix_example" }, { integrity_check: "malformed" }] } as unknown as Database.Database;
  assert.throws(() => assertSqliteIntegrity(fake, "test_database"), /test_database_integrity_check_failed:row 3 missing from index ix_example \| malformed/u);
});

test("SQLite integrity helper fails closed on an empty or malformed pragma result", () => {
  for (const value of [[], null, [{ other: "ok" }]]) {
    const fake = { pragma: () => value } as unknown as Database.Database;
    assert.throws(() => assertSqliteIntegrity(fake, "test_database"), /integrity_check_failed/u);
  }
});
