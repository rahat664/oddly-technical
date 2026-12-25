import type Database from "better-sqlite3";
import { createResearchVerificationSchema } from "./research-verification-schema.js";

// Existing classifications are copied verbatim; legacy rows are not reclassified.
// Parent-table rebuild requires foreign_keys disabled by the migration caller,
// followed by foreign_key_check inside the same transaction before commit.
export function createAuthorityV10(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info(research_source_classifications)").all() as { name: string; notnull: number }[];
    if (columns.find(c => c.name === "source_tier")?.notnull) {
        const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='research_source_classifications'").get() as { sql: string };
        db.exec(sql.replace(/CREATE TABLE(?: IF NOT EXISTS)? ["`]?research_source_classifications["`]?/, "CREATE TABLE source_classifications_v10")
            .replace("source_tier TEXT NOT NULL", "source_tier TEXT"));
        const names = columns.map(c => `"${c.name}"`).join(",");
        db.exec(`INSERT INTO source_classifications_v10(${names}) SELECT ${names} FROM research_source_classifications;
            DROP TABLE research_source_classifications;
            ALTER TABLE source_classifications_v10 RENAME TO research_source_classifications;`);
    }
    for (const [name, definition] of [
        ["classification_status", "TEXT NOT NULL DEFAULT 'legacy' CHECK(classification_status IN ('legacy','classified','needs_review'))"],
        ["authority_kind", "TEXT NOT NULL DEFAULT 'legacy'"],
        ["classification_rules_version", "TEXT NOT NULL DEFAULT 'legacy'"],
    ]) if (!columns.some(c => c.name === name)) db.exec(`ALTER TABLE research_source_classifications ADD COLUMN ${name} ${definition}`);
    createResearchVerificationSchema(db);
}
