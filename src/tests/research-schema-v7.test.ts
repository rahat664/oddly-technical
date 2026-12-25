import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Database from "better-sqlite3";
import { initializeSchema, SCHEMA_VERSION } from "../db/schema.js";

import { dropVerificationTables } from "./helpers/research-fixtures.js";

function legacyDatabase() {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    initializeSchema(db);
    dropVerificationTables(db);
    // Use the exact v6 research DDL, not a version-number-only simulation.
    db.exec("DROP TABLE research_claims; DROP TABLE research_claim_extractions; DROP TABLE research_sources;");
    db.exec(fs.readFileSync(new URL("./fixtures/research-v6.sql", import.meta.url), "utf8"));
    db.exec(`PRAGMA user_version = 6;
        UPDATE harness_meta SET value = '6' WHERE key = 'schema_version';
        INSERT INTO jobs (id, content_type, topic) VALUES ('job', 'short', 'Old topic');
        INSERT INTO research_sources (id, job_id, url, status, content_sha256)
            VALUES ('source', 'job', 'https://en.wikipedia.org/old', 'fetched', 'old-hash'),
                   ('source-two', 'job', 'https://en.wikipedia.org/older', 'fetched', NULL);
        INSERT INTO research_claims (id, job_id, source_id, claim_text, evidence_text, importance, confidence, evidence_verified)
            VALUES ('claim-one', 'job', 'source', 'Original claim one', 'Original excerpt one', 4, 80, 1),
                   ('claim-two', 'job', 'source', 'Original claim two', 'Original excerpt two', 3, 70, 0),
                   ('claim-three', 'job', 'source-two', 'Original claim three', 'Original excerpt three', 2, 60, 1);`);
    return db;
}

test("fresh database creates latest provenance and extraction schema directly", () => {
    const db = new Database(":memory:");
    try {
        db.pragma("foreign_keys = ON");
        initializeSchema(db);
        assert.equal(SCHEMA_VERSION,14);
        assert.equal(db.pragma("user_version", { simple: true }), 14);
        const columns = (db.pragma("table_info(research_sources)") as { name: string }[]).map((c) => c.name);
        for (const name of ["domain", "publisher", "source_tier", "publication_date", "freshness_class", "content_type", "content_bytes", "verified_at"]) {
            assert.ok(columns.includes(name));
        }
        assert.ok(!columns.includes("final_url"));
        assert.deepEqual(db.prepare("SELECT * FROM research_claim_extractions").all(), []);
        const claimColumns = db.pragma("table_info(research_claims)") as { name: string; notnull: number }[];
        assert.equal(claimColumns.find((c) => c.name === "extraction_id")?.notnull, 1);
        assert.deepEqual(db.pragma("foreign_key_check"), []);
    } finally { db.close(); }
});

test("v6 migration preserves every claim and backfills one deterministic extraction per source/job", () => {
    const db = legacyDatabase();
    try {
        const oldClaims = db.prepare("SELECT * FROM research_claims ORDER BY id").all() as Record<string, unknown>[];
        initializeSchema(db);
        assert.equal(db.pragma("user_version", { simple: true }), 14);
        assert.deepEqual(db.prepare("SELECT value FROM harness_meta WHERE key = 'schema_version'").get(), { value: "14" });
        const claims = db.prepare("SELECT * FROM research_claims ORDER BY id").all() as Record<string, unknown>[];
        assert.equal(claims.length, oldClaims.length);
        claims.forEach((claim, index) => {
            for (const [key, value] of Object.entries(oldClaims[index]!)) assert.equal(claim[key], value);
            assert.equal(claim.extraction_id, `legacy:${Buffer.from(String(claim.job_id)).toString("hex").toUpperCase()}:${Buffer.from(String(claim.source_id)).toString("hex").toUpperCase()}`);
            assert.equal(claim.verification_status, "unverified");
            assert.equal(claim.verified_at, null);
            assert.equal(claim.claim_type, null);
        });
        const extractions = db.prepare("SELECT * FROM research_claim_extractions ORDER BY source_id").all() as Record<string, unknown>[];
        assert.equal(extractions.length, 2);
        assert.equal(extractions[0]!.source_sha256, "old-hash");
        assert.equal(extractions[1]!.source_sha256, "legacy:unknown");
        assert.ok(extractions.every((e) => e.status === "completed" && e.prompt_version === "legacy-v6" && e.finished_at));
        assert.deepEqual(db.pragma("foreign_key_check"), []);
        initializeSchema(db);
        assert.deepEqual(db.prepare("SELECT * FROM research_claims ORDER BY id").all(), claims);
        assert.deepEqual(db.prepare("SELECT * FROM research_claim_extractions ORDER BY source_id").all(), extractions);
        for (const assignment of ["source_tier = 'Z'", "freshness_class = 'daily'", "content_bytes = -1"]) {
            assert.throws(() => db.exec(`UPDATE research_sources SET ${assignment}`));
        }
        assert.throws(() => db.exec("UPDATE research_claims SET verification_status = 'trusted'"));
        assert.throws(() => db.exec("UPDATE research_claims SET claim_type = 'invented'"));
    } finally { db.close(); }
});

test("failed v6 migration rolls back schema, version and claims transactionally", () => {
    const db = legacyDatabase();
    try {
        db.pragma("foreign_keys = OFF");
        db.exec("UPDATE research_claims SET source_id = 'missing' WHERE id = 'claim-one'");
        db.pragma("foreign_keys = ON");
        const before = db.prepare("SELECT * FROM research_claims ORDER BY id").all();
        assert.throws(() => initializeSchema(db), /FOREIGN KEY/);
        assert.equal(db.pragma("user_version", { simple: true }), 6);
        assert.deepEqual(db.prepare("SELECT * FROM research_claims ORDER BY id").all(), before);
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'research_claim_extractions'").get(), undefined);
        assert.ok(!(db.pragma("table_info(research_sources)") as { name: string }[]).some((c) => c.name === "domain"));
    } finally { db.close(); }
});

