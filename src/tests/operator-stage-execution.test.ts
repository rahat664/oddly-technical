import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";
import { createOperatorServer } from "../operator/api/server.js";
import { StageExecutionManager, listExecutions, recoverInterruptedExecutions } from "../operator/api/stage-execution.js";
import { hasOperatorExecutionSchema, initializeOperatorExecutionSchema } from "../db/operator-execution-schema.js";
import { runWithoutPipelineAdvance, shouldSuppressPipelineAdvance } from "../core/stage-execution-context.js";
import { createTestOperatorSession } from "./helpers/operator-auth.js";

async function fixture(options: { actions?: boolean; execution?: boolean; adapter?: any } = {}) {
  const db = new Database(":memory:");
  initializeSchema(db);
  const auth = await createTestOperatorSession(db);
  initializeOperatorExecutionSchema(db);
  const job = createJob(db, { brandId: "oddly-technical", contentType: "short", topic: "Execution fixture" });
  db.prepare("UPDATE jobs SET status='running',current_stage='render_qa' WHERE id=?").run(job.id);
  db.prepare("INSERT INTO stage_runs (id,job_id,stage,status,attempt,started_at) VALUES (?,?,?,?,?,CURRENT_TIMESTAMP)").run("qa-run", job.id, "render_qa", "running", 1);
  const injected = options.adapter ? { render_qa: { stage:"render_qa", operation:"test adapter", provider:null, costWarning:null, preflight:async()=>({ready:true,diagnostics:[],provider:null,costWarning:null,operation:"test adapter"}), execute:options.adapter } } as any : undefined;
  const manager = new StageExecutionManager(db, injected);
  const server = createOperatorServer(db, { actionsEnabled: options.actions ?? true, executionEnabled: options.execution ?? true, writableDb: db, executionManager: manager, expectedOrigin: "http://127.0.0.1:5173" });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { db, job, server, base: `http://127.0.0.1:${port}`, auth };
}

async function close(f: Awaited<ReturnType<typeof fixture>>) { await new Promise<void>(resolve => f.server.close(() => resolve())); f.db.close(); }
async function post(base: string, url: string, body: unknown, auth: Record<string,string>) { const r = await fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:5173", ...auth }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; }
async function waitFor(db: Database.Database, id: string, expected: string) { for (let i = 0; i < 50; i++) { const row = db.prepare("SELECT status FROM operator_executions WHERE id=?").get(id) as any; if (row?.status === expected) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error(`Execution did not reach ${expected}`); }

test("stage execution is independently disabled and approval stages are never executable", async () => {
  const disabled = await fixture({ execution: false });
  try { const response = await post(disabled.base, `/api/actions/jobs/${disabled.job.id}/run-stage`, { stage: "render_qa", stageRunId: "qa-run", confirmed: true }, disabled.auth); assert.equal(response.status, 403); } finally { await close(disabled); }
  const unsupported = await fixture();
  try { const response = await post(unsupported.base, `/api/actions/jobs/${unsupported.job.id}/run-stage`, { stage: "final_approval", stageRunId: "qa-run", confirmed: true }, unsupported.auth); assert.equal(response.status, 409); } finally { await close(unsupported); }
});

test("valid run-stage request is durable, asynchronous, one-shot, and does not advance", async () => {
  let calls = 0;
  const f = await fixture({ adapter: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 20)); return { status: "completed" }; } });
  try {
    const responses = await Promise.all([1, 2].map(() => post(f.base, `/api/actions/jobs/${f.job.id}/run-stage`, { stage: "render_qa", stageRunId: "qa-run", confirmed: true }, f.auth)));
    assert.deepEqual(responses.map(response => response.status).sort(), [202, 409]);
    const accepted = responses.find(response => response.status === 202)!;
    await waitFor(f.db, accepted.body.execution.id, "succeeded");
    assert.equal(calls, 1);
    assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage, "render_qa");
    assert.equal(listExecutions(f.db, f.job.id).length, 1);
    assert.equal((await fetch(f.base + `/api/jobs/${f.job.id}/executions`)).status, 200);
  } finally { await close(f); }
});

test("stage execution failures persist safely and restart recovery fails closed", async () => {
  const f = await fixture({ adapter: async () => { throw new Error("provider unavailable"); } });
  try {
    const response = await post(f.base, `/api/actions/jobs/${f.job.id}/run-stage`, { stage: "render_qa", stageRunId: "qa-run", confirmed: true }, f.auth);
    await waitFor(f.db, response.body.execution.id, "failed");
    assert.equal((listExecutions(f.db, f.job.id)[0] as any).error, "provider unavailable");
    assert.equal((f.db.prepare("SELECT status FROM jobs WHERE id=?").get(f.job.id) as any).status, "failed");
    assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id='qa-run'").get() as any).status, "failed");
    f.db.prepare("INSERT INTO operator_executions (id,job_id,stage_run_id,stage,status) VALUES (?,?,?,?,?)").run("stale", f.job.id, "qa-run", "render_qa", "executing");
    recoverInterruptedExecutions(f.db);
    assert.equal((f.db.prepare("SELECT status FROM operator_executions WHERE id='stale'").get() as any).status, "interrupted");
  } finally { await close(f); }
});

test("a persisted deterministic Render QA FAIL remains active for explicit rework", async () => {
  const f = await fixture({ adapter: async () => ({ status: "failed", output: { verdict: "fail", blockers: ["frame fidelity failed"] } }) });
  try {
    const response = await post(f.base, `/api/actions/jobs/${f.job.id}/run-stage`, { stage: "render_qa", stageRunId: "qa-run", confirmed: true }, f.auth);
    await waitFor(f.db, response.body.execution.id, "failed");
    assert.equal((f.db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(f.job.id) as any).status, "running");
    assert.equal((f.db.prepare("SELECT current_stage FROM jobs WHERE id=?").get(f.job.id) as any).current_stage, "render_qa");
    assert.equal((f.db.prepare("SELECT status FROM stage_runs WHERE id='qa-run'").get() as any).status, "running");
  } finally { await close(f); }
});

test("pipeline advancement suppression is isolated to its asynchronous execution context", async () => {
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const executing=runWithoutPipelineAdvance(async()=>{assert.equal(shouldSuppressPipelineAdvance(),true);await gate;assert.equal(shouldSuppressPipelineAdvance(),true);});
  await Promise.resolve();
  assert.equal(shouldSuppressPipelineAdvance(),false);
  await Promise.all([Promise.resolve().then(()=>assert.equal(shouldSuppressPipelineAdvance(),false)),Promise.resolve().then(release)]);
  await executing;
  assert.equal(shouldSuppressPipelineAdvance(),false);
});

test("operator execution schema setup is explicit and leaves the harness schema version unchanged", () => {
  const db=new Database(":memory:");
  try { initializeSchema(db); assert.equal((db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get() as any),undefined); const version=db.pragma("user_version",{simple:true}); initializeOperatorExecutionSchema(db); assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get()); assert.equal(db.pragma("user_version",{simple:true}),version); } finally { db.close(); }
});

test("execution-enabled startup readiness rejects a partial operator execution table", () => {
  const db = new Database(":memory:");
  try {
    initializeSchema(db);
    db.exec("CREATE TABLE operator_executions (id TEXT PRIMARY KEY, job_id TEXT, stage_run_id TEXT, stage TEXT, status TEXT, started_at TEXT, finished_at TEXT, error TEXT, result_json TEXT, created_at TEXT)");
    assert.equal(hasOperatorExecutionSchema(db), false);
    initializeOperatorExecutionSchema(db);
    assert.equal(hasOperatorExecutionSchema(db), true);
  } finally { db.close(); }
});
