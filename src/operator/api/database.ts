import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export function getOperatorDatabasePath(): string {
  return path.resolve(process.env.HARNESS_DATABASE_PATH ?? path.join(process.cwd(), "data", "harness.db"));
}

export function openOperatorReadOnlyDatabase(): Database.Database {
  const file = getOperatorDatabasePath();
  if (!fs.existsSync(file)) throw new Error("Operator database does not exist");
  return new Database(file, { readonly: true, fileMustExist: true });
}

/** Opens the same database for the small session lifecycle writes only. It does not run core migrations. */
export function openOperatorAuthDatabase(): Database.Database {
  const file = getOperatorDatabasePath();
  if (!fs.existsSync(file)) throw new Error("Operator database does not exist");
  const db = new Database(file, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  return db;
}
