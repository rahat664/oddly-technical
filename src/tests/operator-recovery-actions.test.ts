import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { openDatabase } from "../db/database.js";
import { createOperatorServer } from "../operator/api/server.js";
import { createTestOperatorSession, TEST_OPERATOR } from "./helpers/operator-auth.js";

async function request(base: string, pathName: string, body: unknown, auth: Record<string,string>) {
    const response = await fetch(base + pathName, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:5173", ...auth }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
}

async function retryFixture(status: "failed" | "running" | "completed" = "failed") {
    const db = new Database(":memory:");
    initializeSchema(db);
    const auth = await createTestOperatorSession(db);
    const job = createJob(db, { brandId: "oddly-technical", contentType: "short", topic: "Retry fixture" });
    db.prepare("UPDATE jobs SET status=?,current_stage='research' WHERE id=?").run(status, job.id);
    db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,error) VALUES(?,?,?,?,?,?,?)").run("failed-research", job.id, "research", status === "failed" ? "failed" : status === "running" ? "running" : "completed", 1, "2026-01-01", "fixture failure");
    const server = createOperatorServer(db, { actionsEnabled: true, writableDb: db, expectedOrigin: "http://127.0.0.1:5173" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    return { db, job, server, base: `http://127.0.0.1:${address.port}`, runId: "failed-research", auth };
}

async function closeFixture(f: { db: Database.Database; server: import("node:http").Server }) {
    await new Promise<void>(resolve => f.server.close(() => resolve()));
    f.db.close();
}

test("operator retry opens an exact next attempt and duplicate retry is rejected", async () => {
    const f = await retryFixture();
    try {
        const first = await request(f.base, `/api/actions/jobs/${f.job.id}/retry`, { stage: "research", stageRunId: f.runId, confirmed: true }, f.auth);
        assert.equal(first.status, 200);
        assert.equal(first.body.job.status, "running");
        assert.equal(first.body.job.current_stage, "research");
        const next = f.db.prepare("SELECT id,attempt,status,output_json FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").get(f.job.id) as any;
        assert.equal(next.attempt, 2);
        assert.equal(next.output_json, null);
        assert.equal((f.db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='pipeline_stage_retried'").get(f.job.id) as any).n, 1);
        assert.equal((await request(f.base, `/api/actions/jobs/${f.job.id}/retry`, { stage: "research", stageRunId: f.runId, confirmed: true }, f.auth)).status, 409);
        assert.equal((f.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE job_id=? AND stage='research'").get(f.job.id) as any).n, 2);
    } finally { await closeFixture(f); }
});

test("operator retry rejects running, completed, and stale failed states", async () => {
    for (const status of ["running", "completed"] as const) {
        const f = await retryFixture(status);
        try { assert.equal((await request(f.base, `/api/actions/jobs/${f.job.id}/retry`, { stage: "research", stageRunId: f.runId, confirmed: true }, f.auth)).status, 409); } finally { await closeFixture(f); }
    }
    const f = await retryFixture();
    try { assert.equal((await request(f.base, `/api/actions/jobs/${f.job.id}/retry`, { stage: "research", stageRunId: "stale", confirmed: true }, f.auth)).status, 409); } finally { await closeFixture(f); }
});

test("operator render QA rework uses exact lineage and preserves blocked history", async () => {
    const jobId = "8ab8db20-2f94-48b6-b2f4-cd0a6cf5645a";
    const temp = path.resolve("data/smoke", `operator-rework-${crypto.randomUUID()}`);
    let dbPath: string | undefined;
    let artifactRoot: string | undefined;
    const previousDb = process.env.HARNESS_DATABASE_PATH;
    const previousArtifacts = process.env.HARNESS_ARTIFACT_ROOT;
    let db: Database.Database | undefined;
    let authDb: Database.Database | undefined;
    let server: import("node:http").Server | undefined;
    try {
        await fs.mkdir(temp, { recursive: true });
        const smokeRoot = await fs.realpath(path.resolve("data/smoke"));
        const disposableRoot = await fs.realpath(temp);
        assert.ok(disposableRoot.startsWith(`${smokeRoot}${path.sep}`), "render QA fixture must live under the disposable smoke root");
        dbPath = path.join(disposableRoot, "harness.db");
        artifactRoot = path.join(disposableRoot, "artifacts");
        assert.notEqual(dbPath, await fs.realpath(path.resolve("data/harness.db")), "fixture database must not be the production database");
        await fs.mkdir(artifactRoot, { recursive: true });
        await fs.copyFile(path.resolve("data/harness.db"), dbPath);
        await fs.cp(path.resolve("data/artifacts", jobId), path.join(artifactRoot, jobId), { recursive: true });
        process.env.HARNESS_DATABASE_PATH = dbPath;
        process.env.HARNESS_ARTIFACT_ROOT = artifactRoot;
        db = openDatabase();
        assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);

        // Keep the copied production identities and immutable attributions intact.
        // Authentication for this HTTP fixture lives in a separate disposable DB.
        authDb = new Database(":memory:");
        const auth = await createTestOperatorSession(authDb);
        assert.deepEqual(
            authDb.prepare("SELECT id,username FROM operator_users").get(),
            { id: TEST_OPERATOR.id, username: TEST_OPERATOR.username },
        );
        // Remove attribution rows only for approvals whose stage rows this disposable
        // fixture replaces. Preserve all other immutable copied history.
        db.exec("DROP TRIGGER IF EXISTS operator_approval_attributions_no_delete");
        db.prepare("DELETE FROM operator_approval_attributions WHERE approval_id IN (SELECT id FROM approvals WHERE job_id=? AND stage='final_approval')").run(jobId);
        db.prepare("DELETE FROM approvals WHERE job_id=? AND stage='final_approval'").run(jobId);
        db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='final_approval'").run(jobId);
        const source = db.prepare("SELECT rowid,id,attempt,output_json FROM stage_runs WHERE job_id=? AND stage='render' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(jobId) as any;
        const previousQa = db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='render_qa' AND output_json IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(jobId) as any;
        const output = JSON.parse(previousQa.output_json);
        output.verdict = "fail";
        output.blockers = ["fixture visual fidelity failure"];
        const qaId = crypto.randomUUID();
        const qaAttempt = (db.prepare("SELECT COALESCE(MAX(attempt),0)+1 AS n FROM stage_runs WHERE job_id=? AND stage='render_qa'").get(jobId) as any).n;
        db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,output_json,started_at) VALUES(?,?,?,?,?,?,CURRENT_TIMESTAMP)").run(qaId, jobId, "render_qa", "running", qaAttempt, JSON.stringify(output));
        db.prepare("UPDATE jobs SET status='running',current_stage='render_qa' WHERE id=?").run(jobId);
        server = createOperatorServer(db, { actionsEnabled: true, writableDb: db, authDb, expectedOrigin: "http://127.0.0.1:5173" });
        await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const before = db.prepare("SELECT output_json,status FROM stage_runs WHERE id=?").get(qaId) as any;
        const reworkEventsBefore = (db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='render_qa_reworked_to_render'").get(jobId) as any).n;
        const result = await request(base, `/api/actions/jobs/${jobId}/render-qa/rework`, { stageRunId: qaId, sourceRenderStageRunId: source.id, reason: "visual_fidelity", confirmed: true }, auth);
        assert.equal(result.status, 200);
        assert.equal(result.body.job.current_stage, "render");
        assert.deepEqual(db.prepare("SELECT output_json FROM stage_runs WHERE id=?").get(qaId), { output_json: before.output_json });
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(qaId) as any).status, "blocked");
        const next = db.prepare("SELECT attempt,output_json FROM stage_runs WHERE job_id=? AND stage='render' AND status='running'").get(jobId) as any;
        assert.equal(next.attempt, source.attempt + 1);
        assert.equal(next.output_json, null);
        assert.equal((db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='render_qa_reworked_to_render'").get(jobId) as any).n, reworkEventsBefore + 1);
        assert.equal((await request(base, `/api/actions/jobs/${jobId}/render-qa/rework`, { stageRunId: qaId, sourceRenderStageRunId: source.id, reason: "visual_fidelity", confirmed: true }, auth)).status, 409);
    } finally {
        if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
        db?.close();
        authDb?.close();
        if (previousDb === undefined) delete process.env.HARNESS_DATABASE_PATH; else process.env.HARNESS_DATABASE_PATH = previousDb;
        if (previousArtifacts === undefined) delete process.env.HARNESS_ARTIFACT_ROOT; else process.env.HARNESS_ARTIFACT_ROOT = previousArtifacts;
        await fs.rm(temp, { recursive: true, force: true });
    }
});
