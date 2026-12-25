import type Database from "better-sqlite3";

/** Normalize better-sqlite3 PRAGMA rows and fail closed on every result except one `ok`. */
export function assertSqliteIntegrity(db: Database.Database, label: string): void {
  const rows = db.pragma("integrity_check") as unknown;
  const messages = Array.isArray(rows) ? rows.map((row) => {
    if (typeof row === "string") return row;
    if (row && typeof row === "object") {
      const value = (row as Record<string, unknown>).integrity_check;
      if (typeof value === "string") return value;
    }
    return "invalid_integrity_result";
  }) : [];
  if (messages.length !== 1 || messages[0] !== "ok") {
    throw new Error(`${label}_integrity_check_failed:${messages.length ? messages.join(" | ") : "empty_or_invalid_result"}`);
  }
}
