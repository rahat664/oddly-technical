import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { initializePublishingSchema } from "../db/publishing-schema.js";
import { bootstrapLocalAdministrator, createOperatorSession, initializeOperatorAuthSchema } from "../operator/api/auth.js";
import { createOperatorServer } from "../operator/api/server.js";
import { CreateJobPanel } from "../operator/web/CreateJobPanel.js";

const PASSWORD = "Disposable-Create-Job-Password-2026!";
const validRequest = (requestId: string) => ({ requestId, topic: "Why airplane windows have a tiny hole", contentMode: "standalone_short", language: "en", targetDurationSeconds: 35, aspectRatio: "9:16", width: 1080, height: 1920, creativeInstructions: "Use original animated cross-section diagrams." });

async function fixture(actionsEnabled = true) {
  const db = new Database(":memory:"); initializeSchema(db); initializeOperatorAuthSchema(db); initializePublishingSchema(db);
  const admin = await bootstrapLocalAdministrator(db, "create-job-admin", PASSWORD);
  const session = await createOperatorSession(db, "create-job-admin", PASSWORD, "127.0.0.1"); assert.ok(session);
  const server = createOperatorServer(db, { actionsEnabled, writableDb: db, authDb: db, expectedOrigin: "http://127.0.0.1:5173" });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const cookie = `ot_operator_session=${session!.token}`;
  const post = (body: unknown, csrf: string | null = session!.csrfToken, cookieValue: string | null = cookie) => fetch(`${base}/api/actions/jobs/create`, { method: "POST", headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json", ...(cookieValue ? { Cookie: cookieValue } : {}), ...(csrf ? { "X-CSRF-Token": csrf } : {}) }, body: JSON.stringify(body) });
  return { db, server, base, cookie, session: session!, admin, post, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); } };
}

test("authenticated job creation starts the existing topic-review pipeline and stores the brief without approvals or publishing", async () => {
  const f = await fixture();
  try {
    const response = await f.post(validRequest(crypto.randomUUID())); assert.equal(response.status, 201);
    const result = await response.json() as any;
    assert.equal(result.created, true); assert.equal(result.job.topic, "Why airplane windows have a tiny hole");
    assert.equal(result.job.status, "running"); assert.equal(result.job.currentStage, "topic_evaluation"); assert.equal(result.productionSideEffects.approvalsCreated, 0);
  } finally { await f.close(); }
});

test("job creation response, dashboard listing, and job detail expose actual state and persisted production brief", async () => {
  const f = await fixture();
  try {
    const request = validRequest(crypto.randomUUID());
    const response = await f.post(request); assert.equal(response.status, 201);
    const result = await response.json() as any; const jobId = result.job.id;
    assert.equal(result.job.currentStage, "topic_evaluation"); assert.equal(result.productionSideEffects.approvalsCreated, 0);
    assert.equal(result.productionSideEffects.publishingRecordsCreated, 0); assert.equal(result.productionSideEffects.providerCalls, 0);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM approvals WHERE job_id=?").get(jobId) as any).n, 0);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM publishing_deliveries WHERE job_id=?").get(jobId) as any).n, 0);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='topic_evaluation' AND status='running'").get(jobId) as any).n, 1);
    const list = await (await fetch(`${f.base}/api/jobs`)).json() as any[]; assert.ok(list.some(job => job.id === jobId));
    const detail = await (await fetch(`${f.base}/api/jobs/${jobId}`)).json() as any;
    assert.equal(detail.productionSpec.targetDurationSeconds, 35); assert.equal(detail.productionSpec.width, 1080); assert.equal(detail.productionSpec.height, 1920);
    assert.equal(detail.productionSpec.creativeInstructions, request.creativeInstructions);
  } finally { await f.close(); }
});

test("job creation rejects unauthenticated, missing-CSRF, and disabled-action requests", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.post(validRequest(crypto.randomUUID()), null, null)).status, 401);
    assert.equal((await f.post(validRequest(crypto.randomUUID()), null)).status, 403);
    const disabled = await fixture(false);
    try { assert.equal((await disabled.post(validRequest(crypto.randomUUID()))).status, 403); }
    finally { await disabled.close(); }
  } finally { await f.close(); }
});

test("job creation idempotency returns the original job and rejects key reuse with changed content", async () => {
  const f = await fixture();
  try {
    const request = validRequest(crypto.randomUUID());
    const first = await f.post(request); assert.equal(first.status, 201); const firstBody = await first.json() as any;
    const duplicate = await f.post(request); assert.equal(duplicate.status, 200); const duplicateBody = await duplicate.json() as any;
    assert.equal(duplicateBody.created, false); assert.equal(duplicateBody.job.id, firstBody.job.id);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, 1);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=?").get(firstBody.job.id) as any).n, 1);
    const conflict = await f.post({ ...request, topic: "Different topic" }); assert.equal(conflict.status, 409);
  } finally { await f.close(); }
});

test("job creation rejects invalid mode parameters and blocks unsupported long-form and repurposed workflows", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.post({ ...validRequest(crypto.randomUUID()), width: 1920 })).status, 400);
    const longForm = await f.post({ ...validRequest(crypto.randomUUID()), contentMode: "long_form_documentary", targetDurationSeconds: 450, aspectRatio: "16:9", width: 1920, height: 1080 });
    assert.equal(longForm.status, 409); assert.match((await longForm.json() as any).error.code, /long_form_pipeline_unavailable/);
    const noParent = await f.post({ ...validRequest(crypto.randomUUID()), contentMode: "repurposed_short" });
    assert.equal(noParent.status, 400); assert.match((await noParent.json() as any).error.code, /parent_video_required/);
    const wrongParent = await f.post({ ...validRequest(crypto.randomUUID()), contentMode: "repurposed_short", parentVideoReference: "unverified-parent" });
    assert.equal(wrongParent.status, 409); assert.match((await wrongParent.json() as any).error.code, /parent_video_not_verified/);
    assert.equal((f.db.prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, 0);
  } finally { await f.close(); }
});

test("Create New Job panel is visible, accessible, defaults to Short settings, and preserves editorial gates", () => {
  const collapsed = renderToStaticMarkup(React.createElement(CreateJobPanel, { actionsEnabled: true }));
  assert.match(collapsed, /Create New Job/); assert.match(collapsed, /aria-expanded="false"/);
  const open = renderToStaticMarkup(React.createElement(CreateJobPanel, { actionsEnabled: true, initialOpen: true }));
  for (const text of ["Topic or research question", "Content mode", "Standalone Short", "long-form documentary", "repurposed from long-form", "Language", "English", "Target duration", "Aspect ratio", "Resolution", "Creative instructions", "Starts at topic evaluation", "No topic/script approval"]) assert.ok(open.includes(text), `create-job form does not expose ${text}`);
  assert.match(open, /value="35"/); assert.match(open, /1080 × 1920/);
});


