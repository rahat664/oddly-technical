import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { z } from "zod";
import { finishPhaseLlmAttempt, spendResearchBudget } from "../core/research-budget.js";
import { runAuthorizedPhaseScript, parsePhaseScriptArguments, parsePhaseScriptLedgerInitArguments, validatePhaseScriptPaths, assertOrdinaryScriptCliTarget, assertScriptCheckpoint, PHASE_SCRIPT_IDENTITY, type PhaseScriptBinding } from "../core/phase-4c4h-script-runner.js";
import { retryCurrentStage } from "../db/stages.js";
import { runScriptGenerationStage } from "../core/run-script-generation-stage.js";
import { withScriptGenerationExecution } from "../core/script-generation-context.js";
import { withScriptProviderAttribution } from "../core/script-generation-attribution.js";
import { initializeScriptGenerationLedger, ScriptGenerationLedger, SCRIPT_GENERATION_LEDGER_LIMIT, SCRIPT_GENERATION_INVOCATION_LIMIT, scriptInvocationLimitForBinding, scriptGenerationLedgerIdForBinding, invocationIdentity, type ScriptLedgerBinding } from "../core/script-generation-ledger.js";
import { requestStructuredJson } from "../providers/llm/client.js";
import { SCRIPT_GENERATION_CONFIG } from "../core/script-generation-config.js";
import { loadLlmRuntimeConfig } from "../providers/llm/runtime-config.js";
import { initializeSchema } from "../db/schema.js";
import { createJob } from "../db/jobs.js";

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-script-ledger-"));
    const isolated = path.join(root, "data", "phase-runs", `phase-4c4h-${PHASE_SCRIPT_IDENTITY.attemptId}`);
    const ledgerDir = path.join(root, "data", "phase-ledgers");
    fs.mkdirSync(path.join(isolated, "artifacts"), { recursive: true });
    fs.mkdirSync(ledgerDir, { recursive: true });
    const databasePath = path.join(isolated, "harness.sqlite");
    new Database(databasePath).close();
    const ledgerPath = path.join(ledgerDir, "phase-4c4h-script.sqlite");
    const binding: PhaseScriptBinding = {
        ...PHASE_SCRIPT_IDENTITY,
        databasePath,
        artifactRoot: path.join(isolated, "artifacts"),
        ledgerPath,
    };
    initializeScriptGenerationLedger(ledgerPath, binding);
    return { root, binding, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function claimed(binding: ScriptLedgerBinding) {
    return ScriptGenerationLedger.openExisting(binding.ledgerPath, binding).claim();
}

function restoreAttempt8CheckpointForDisposableFixture(db: Database.Database) {
    // The checked-in isolated database may contain later real attempts. These
    // mutations are confined to a disposable copy used to exercise Attempt 9.
    db.transaction(() => {
        db.prepare("DELETE FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>=9").run(PHASE_SCRIPT_IDENTITY.jobId);
        db.prepare("DELETE FROM events WHERE job_id=? AND id>=176").run(PHASE_SCRIPT_IDENTITY.jobId);
        db.prepare("UPDATE jobs SET status='failed',current_stage='script_generation' WHERE id=?").run(PHASE_SCRIPT_IDENTITY.jobId);
    })();
}

function prepareRunnerFixture(f: ReturnType<typeof fixture>) {
    const db = new Database(f.binding.databasePath);
    initializeSchema(db);
    const job = createJob(db, { brandId:"oddly-technical", contentType:"short", topic:"Offline runner fixture" });
    db.prepare("UPDATE jobs SET status='running',current_stage='script_generation' WHERE id=?").run(job.id);
    db.prepare("INSERT INTO stage_runs (id,job_id,stage,status,attempt,input_json,started_at) VALUES (?,?,?,'running',1,?,CURRENT_TIMESTAMP)")
        .run(f.binding.stageRunId,job.id,"script_generation",JSON.stringify({parentResearchValidationStageRunId:"0f6bf881-35a9-4320-ae33-decd91e41a1f"}));
    const binding = { ...f.binding, jobId:job.id };
    fs.rmSync(binding.ledgerPath, { force:true });
    initializeScriptGenerationLedger(binding.ledgerPath,binding);
    return { db, binding };
}

test("guarded retry of failed Attempt 8 retains the five-claim validation and passes Attempt 9 checkpoint", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-script-attempt-9-checkpoint-"));
    const source = path.resolve(process.cwd(), "data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
    const copy = path.join(root, "harness.sqlite");
    fs.copyFileSync(source, copy);
    const db = new Database(copy);
    try {
        restoreAttempt8CheckpointForDisposableFixture(db);
        const job = retryCurrentStage(db, PHASE_SCRIPT_IDENTITY.jobId, "script_generation", "270e8dd7-cf46-47b4-a12b-9bee58e7becc");
        const stage = db.prepare("SELECT id,attempt,status,input_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt DESC LIMIT 1")
            .get(PHASE_SCRIPT_IDENTITY.jobId) as any;
        assert.equal(job.status, "running");
        assert.equal(job.current_stage, "script_generation");
        assert.equal(stage.attempt, 9);
        assert.equal(stage.status, "running");
        const input = JSON.parse(stage.input_json);
        assert.equal(input.parentResearchValidationStageRunId, "0f6bf881-35a9-4320-ae33-decd91e41a1f");
        assert.equal(input.parentResearchValidationOutputSha256, "205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d");
        const artifactRoot = path.join(root, "artifacts");
        fs.mkdirSync(artifactRoot);
        const binding: PhaseScriptBinding = { ...PHASE_SCRIPT_IDENTITY, stageRunId: stage.id, databasePath: copy, artifactRoot, ledgerPath: path.join(root, "script-ledger.sqlite") };
        assert.doesNotThrow(() => assertScriptCheckpoint(db, binding));
        const wrongHash = { ...input, parentResearchValidationOutputSha256: "0".repeat(64) };
        db.prepare("UPDATE stage_runs SET input_json=? WHERE id=?").run(JSON.stringify(wrongHash), stage.id);
        assert.throws(() => assertScriptCheckpoint(db, binding), /checkpoint_authorization_event_missing/);
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("isolated Attempt 9 rehearsal uses the persisted five-claim validation through full script gates", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-script-attempt-9-rehearsal-"));
    const source = path.resolve(process.cwd(), "data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
    const isolated = path.join(root, "data", "phase-runs", `phase-4c4h-${PHASE_SCRIPT_IDENTITY.attemptId}`);
    const ledgerDir = path.join(root, "data", "phase-ledgers");
    fs.mkdirSync(path.join(isolated, "artifacts"), { recursive: true });
    fs.mkdirSync(ledgerDir, { recursive: true });
    const databasePath = path.join(isolated, "harness.sqlite");
    fs.copyFileSync(source, databasePath);
    const db = new Database(databasePath);
    let ledger: ScriptGenerationLedger | undefined;
    try {
        restoreAttempt8CheckpointForDisposableFixture(db);
        retryCurrentStage(db, PHASE_SCRIPT_IDENTITY.jobId, "script_generation", "270e8dd7-cf46-47b4-a12b-9bee58e7becc");
        const stage = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt DESC LIMIT 1")
            .get(PHASE_SCRIPT_IDENTITY.jobId) as {id:string};
        const binding: PhaseScriptBinding = { ...PHASE_SCRIPT_IDENTITY, stageRunId: stage.id, databasePath,
            artifactRoot: path.join(isolated, "artifacts"), ledgerPath: path.join(ledgerDir, `phase-4c4h-script-${stage.id}.sqlite`) };
        initializeScriptGenerationLedger(binding.ledgerPath, binding);
        const validation = JSON.parse((db.prepare("SELECT output_json FROM stage_runs WHERE id='0f6bf881-35a9-4320-ae33-decd91e41a1f'").get() as {output_json:string}).output_json);
        const byId = new Map(validation.scriptEvidence.claims.map((claim:any) => [claim.claimId, claim]));
        const result = await runAuthorizedPhaseScript(binding, {
            validatePaths: () => undefined,
            checkReadiness: async () => ({healthVerified:true,expectedModel:"oddly-qwen3-4b",loadedModels:["oddly-qwen3-4b"],inferenceTested:false}),
            runStage: ((target:Database.Database, jobId:string) => runScriptGenerationStage(target, jobId, {
                optimize: true,
                generateHook: async (input:any) => ({provider:"mock",model:"offline",generationTokensPerSecond:null,
                    hook:{modelId:`offline-${input.attempt}`,slot:input.hookSlot,text:input.hookSlot === "directly_grounded_fact" ? input.claims.find((claim:any)=>claim.claimId===input.authorizedHookClaimId)!.evidence.text : "Why does a damaged QR Code still scan?",supportingClaimIds:input.hookSlot === "directly_grounded_fact" ? [input.authorizedHookClaimId] : []}}),
                review: async () => ({classification:"supported",reasoning:"Mocked offline grounding only."}),
                generateScript: async (input:any) => {
                    const selectedClaims = input.claims.filter((claim:any)=>!input.hookClaimIds.includes(claim.claimId));
                    return {provider:"mock",model:"offline",generationTokensPerSecond:null,draft:{
                        hook:{id:"selected-hook",text:input.hook.text,purpose:"hook",supportingClaimIds:input.hook.supportingClaimIds},
                        body:selectedClaims.slice(0,-1).map((claim:any,index:number)=>({id:`fact-${index+1}`,text:claim.evidence.text,purpose:index===0?"explanation":"qualification",supportingClaimIds:[claim.claimId]})),
                        closing:{id:"payoff",text:selectedClaims.at(-1).evidence.text,purpose:"payoff",supportingClaimIds:[selectedClaims.at(-1).claimId]},
                    }};
                },
                generateEditorial: async () => ({provider:"mock",model:"offline",generationTokensPerSecond:null,transition:"",closing:""}),
                generateRestatement: async ({claim}:any) => ({text:claim.evidence.text}),
            })) as any,
        });
        assert.equal(result.result.status, "completed",result.result.status==="failed"?String(result.result.error??""):"");
        assert.ok(result.result.output);
        const completedJob = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(PHASE_SCRIPT_IDENTITY.jobId) as {status:string,current_stage:string};
        assert.equal(completedJob.current_stage, "script_approval");
        assert.equal(completedJob.status, "waiting_approval");
        const completedStage = db.prepare("SELECT status,input_json,output_json FROM stage_runs WHERE id=?").get(stage.id) as {status:string,input_json:string,output_json:string};
        assert.equal(completedStage.status, "completed");
        assert.equal(JSON.parse(completedStage.input_json).parentResearchValidationStageRunId, "0f6bf881-35a9-4320-ae33-decd91e41a1f");
        const persistedOutput=JSON.parse(completedStage.output_json);
        assert.equal(persistedOutput.optimization.scriptCandidates.length,2);
        assert.ok(persistedOutput.optimization.scriptCandidates.every((candidate:any)=>candidate.eligible&&candidate.editoriallyEligible&&candidate.payoffEvaluation?.finalHasPayoff));
        const approval=db.prepare("SELECT status,stage FROM approvals WHERE job_id=? AND stage='script_approval'").get(PHASE_SCRIPT_IDENTITY.jobId) as {status:string,stage:string};
        assert.deepEqual(approval,{status:"pending",stage:"script_approval"});
        const readinessAudit = JSON.parse((db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_provider_readiness_verified' ORDER BY id DESC LIMIT 1").get(PHASE_SCRIPT_IDENTITY.jobId) as {payload_json:string}).payload_json);
        assert.equal(readinessAudit.scriptGenerationStageRunId, stage.id);
        assert.equal(readinessAudit.researchValidationStageRunId, "0f6bf881-35a9-4320-ae33-decd91e41a1f");
        ledger = ScriptGenerationLedger.openExisting(binding.ledgerPath, binding);
        assert.equal(ledger.snapshot().consumed, 0, "mock transports issue no provider HTTP requests");
    } finally {
        ledger?.close();
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("script ledger atomically admits distinct retries, persists failures, and enforces the 128-attempt ceiling", () => {
    const f = fixture();
    const { ledger, ownerId } = claimed(f.binding);
    try {
        const context = { binding: f.binding, ledger, ownerId };
        withScriptGenerationExecution(context, () => {
            for (let i = 0; i < SCRIPT_GENERATION_LEDGER_LIMIT; i++) {
                const id = spendResearchBudget("llm", { provider: "llama.cpp", model: "oddly-qwen3-4b" });
                assert.ok(id);
                finishPhaseLlmAttempt(id, i === 0 ? "failed" : "succeeded", i === 0 ? "transport_failure" : undefined);
            }
            assert.throws(() => spendResearchBudget("llm", { provider: "llama.cpp", model: "oddly-qwen3-4b" }), /budget_exhausted/);
        });
        assert.deepEqual(ledger.snapshot(), { allowance: 128, consumed: 128, remaining: 0, failed: 1, unresolvedAttempts: 0, invocationState: "claimed" });
        const check = new Database(f.binding.ledgerPath, { readonly: true, fileMustExist: true });
        assert.equal((check.prepare("SELECT COUNT(DISTINCT admission_id) AS n FROM script_generation_attempts").get() as {n:number}).n, 128);
        assert.equal((check.prepare("SELECT COUNT(DISTINCT attempt_sequence) AS n FROM script_generation_attempts").get() as {n:number}).n, 128);
        check.close();
        ledger.finishInvocation("failed", "budget_test");
        ledger.close();
        const reopened = ScriptGenerationLedger.openExisting(f.binding.ledgerPath, f.binding);
        assert.equal(reopened.snapshot().consumed, 128);
        assert.equal(reopened.snapshot().invocationState, "failed");
        reopened.close();
    } finally { f.cleanup(); }
});

test("script ledger concurrent claims admit one owner and never steal an unresolved invocation", async () => {
    const f = fixture();
    const one = ScriptGenerationLedger.openExisting(f.binding.ledgerPath, f.binding);
    const two = ScriptGenerationLedger.openExisting(f.binding.ledgerPath, f.binding);
    try {
        const results = await Promise.allSettled([Promise.resolve().then(() => one.claim()), Promise.resolve().then(() => two.claim())]);
        assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
        const rejected = results.find(item => item.status === "rejected") as PromiseRejectedResult;
        assert.match(String(rejected.reason), /not_available|recovery_required/);
        one.close();
        two.close();
        const inspect = new Database(f.binding.ledgerPath, { readonly: true });
        assert.equal((inspect.prepare("SELECT state FROM script_generation_invocations").get() as {state:string}).state, "claimed");
        inspect.close();
    } finally { try { one.close(); } catch {} try { two.close(); } catch {} f.cleanup(); }
});

test("attempt-3 durable invocation ceiling is 80 across mixed operations and concurrent admissions", async () => {
    const f=fixture();
    const stageRunId="11111111-2222-4222-8222-123456789abc";
    const binding={...f.binding,stageRunId,ledgerPath:path.join(path.dirname(f.binding.ledgerPath),`phase-4c4h-script-${stageRunId}.sqlite`)};
    try {
        assert.equal(scriptInvocationLimitForBinding(binding),80);
        assert.throws(()=>initializeScriptGenerationLedger(binding.ledgerPath,binding,128),/invocation_limit_mismatch/);
        initializeScriptGenerationLedger(binding.ledgerPath,binding);
        const opened=ScriptGenerationLedger.openExisting(binding.ledgerPath,binding);
        const {ledger,ownerId}=opened.claim();
        const clients=[ledger,...Array.from({length:3},()=>new ScriptGenerationLedger(new Database(binding.ledgerPath,{fileMustExist:true}),binding,ownerId))];
        assert.equal(ledger.invocationLimit,80);
        const outcomes=await Promise.allSettled(Array.from({length:90},(_,i)=>Promise.resolve().then(()=>{
            const client=clients[i%clients.length]!;
            const id=client.admit({operation:i%2===0?"model_readiness":"llm_inference",provider:"mock",model:"mock-model"});
            if(i===0)client.finish(id,"failed","mock_retry_would_be_separate_admission");
            else if(i!==79)client.finish(id,"succeeded");
            return id;
        })));
        assert.equal(outcomes.filter(x=>x.status==="fulfilled").length,80);
        assert.equal(outcomes.filter(x=>x.status==="rejected").length,10);
        assert.equal(ledger.snapshot().consumed,80);
        assert.equal(ledger.snapshot().remaining,48);
        assert.equal(ledger.snapshot().failed,1);
        assert.equal(ledger.snapshot().unresolvedAttempts,1,"an admitted but unresolved transport outcome still consumes its slot");
        assert.throws(()=>ledger.admit({operation:"other",provider:"mock",model:"mock-model"}),/budget_exhausted/);
        assert.equal(ledger.snapshot().consumed,80,"denied admissions do not reach transport/accounting rows");
        ledger.finishInvocation("failed","offline_cap_test");
        assert.throws(()=>ScriptGenerationLedger.openExisting(binding.ledgerPath,{...binding,stageRunId:"22222222-2222-4222-8222-123456789abc"}),/binding_mismatch|invocation_missing/);
        for(const client of clients)client.close();
    } finally { f.cleanup(); }
});

test("durable attempt-3 ceiling mismatch fails closed and does not create an invocation",()=>{
    const f=fixture();
    const stageRunId="33333333-2222-4222-8222-123456789abc";
    const binding={...f.binding,stageRunId,ledgerPath:path.join(path.dirname(f.binding.ledgerPath),`phase-4c4h-script-${stageRunId}.sqlite`)};
    try {
        assert.throws(()=>initializeScriptGenerationLedger(binding.ledgerPath,binding,81),/invocation_limit_mismatch/);
        assert.equal(fs.existsSync(binding.ledgerPath),false);
        assert.equal(SCRIPT_GENERATION_LEDGER_LIMIT,128);
        assert.equal(SCRIPT_GENERATION_INVOCATION_LIMIT,80);
    } finally { f.cleanup(); }
});

test("separate processes cannot both claim the durable script invocation", async () => {
    const f = fixture();
    const childCode = `import { ScriptGenerationLedger } from './src/core/script-generation-ledger.ts'; const [file, raw] = process.argv.slice(1); const binding = JSON.parse(raw); try { const { ledger } = ScriptGenerationLedger.openExisting(file, binding).claim(); console.log('CLAIMED'); setTimeout(() => { ledger.finishInvocation('failed', 'cross_process_test'); ledger.close(); }, 700); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }`;
    const args = ["--import", "tsx", "--input-type=module", "-e", childCode, f.binding.ledgerPath, JSON.stringify(f.binding)];
    const first = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    try {
        let firstOut = "";
        first.stdout.setEncoding("utf8");
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("first claimant did not acquire lock")), 10_000);
            first.stdout.on("data", (chunk: string) => { firstOut += chunk; if (firstOut.includes("CLAIMED")) { clearTimeout(timer); resolve(); } });
            first.once("error", reject);
        });
        const second = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 });
        assert.equal(second.status, 1);
        assert.match(second.stderr, /script_invocation_recovery_required/);
        const firstExit = await new Promise<number | null>((resolve, reject) => { first.once("error", reject); first.once("close", code => resolve(code)); });
        assert.equal(firstExit, 0);
    } finally {
        if (first.exitCode === null) first.kill();
        f.cleanup();
    }
});

test("shared provider client admits readiness and every structured-output retry before mocked transport", async () => {
    const f = fixture();
    const { ledger, ownerId } = claimed(f.binding);
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    try {
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input); calls.push(`${init?.method ?? "GET"} ${url}`);
            const rows = ledger.snapshot().consumed;
            assert.equal(rows, calls.length, "each transport must observe its pretransport admission");
            if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "oddly-qwen3-4b" }] }), { status: 200 });
            assert.equal(init?.redirect, "error");
            const body = calls.filter(value => value.startsWith("POST")).length === 1 ? "not-json" : JSON.stringify({ ok: true });
            return new Response(JSON.stringify({ choices: [{ message: { content: body } }] }), { status: 200 });
        }) as typeof fetch;
        const result = await withScriptGenerationExecution({ binding: f.binding, ledger, ownerId }, () => requestStructuredJson(
            { system: "test", user: "test", schema: { type: "object" }, maxTokens: 10 },
            z.object({ ok: z.literal(true) }),
        ));
        assert.deepEqual(result.data, { ok: true });
        assert.equal(calls.filter(x => x.startsWith("GET")).length, 1);
        assert.equal(calls.filter(x => x.startsWith("POST")).length, 2);
        assert.equal(ledger.snapshot().consumed, 3);
        const readiness = new Database(f.binding.ledgerPath, { readonly:true });
        try {
            const row = readiness.prepare("SELECT substage FROM script_generation_attempts WHERE operation='model_readiness'").get() as {substage:string}|undefined;
            assert.equal(row?.substage, "model_readiness");
        } finally { readiness.close(); }
        assert.deepEqual(ledger.snapshot().invocationState, "claimed");
    } finally {
        globalThis.fetch = originalFetch;
        ledger.finishInvocation("failed", "test_complete"); ledger.close(); f.cleanup();
    }
});

test("script provider admissions persist isolated substages, retry ordinals, and reconcile after reopen", async () => {
    const f = fixture();
    const { ledger, ownerId } = claimed(f.binding);
    const originalFetch = globalThis.fetch;
    const transported: string[] = [];
    let malformedRepairResponse = true;
    try {
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            transported.push(`${init?.method ?? "GET"} ${url}`);
            if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "oddly-qwen3-4b" }] }), { status: 200 });
            const body = String(init?.body ?? "");
            if (body.includes("fixture-transport-failure")) throw new Error("offline transport fixture failure");
            const isRepair = body.includes("fixture-repair");
            const content = isRepair && malformedRepairResponse ? (malformedRepairResponse = false, "not-json") : JSON.stringify({ ok: true });
            return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
        }) as typeof fetch;

        await withScriptGenerationExecution({ binding: f.binding, ledger, ownerId }, async () => {
            const operations = [
                ["hook_proposal", "fixture-hook-proposal"],
                ["hook_grounding", "fixture-hook-grounding"],
                ["script_draft", "fixture-script-draft"],
                ["script_grounding", "fixture-script-grounding"],
                ["script_editorial", "fixture-script-editorial"],
            ] as const;
            await Promise.all(operations.map(([substage, marker]) =>
                withScriptProviderAttribution({ substage, candidateId: marker }, () =>
                    requestStructuredJson({ system: "offline fixture", user: marker, schema: { type: "object" }, singleAttempt: true }, z.object({ ok: z.literal(true) })))));
            await withScriptProviderAttribution({ substage: "script_repair", candidateId: "fixture-repair" }, () =>
                requestStructuredJson({ system: "offline fixture", user: "fixture-repair", schema: { type: "object" } }, z.object({ ok: z.literal(true) })));
            await assert.rejects(withScriptProviderAttribution({ substage: "script_grounding", draftId: "fixture-failed-draft" }, () =>
                requestStructuredJson({ system: "offline fixture", user: "fixture-transport-failure", schema: { type: "object" }, singleAttempt: true }, z.object({ ok: z.literal(true) }))));
        });

        const inspectDb = new Database(f.binding.ledgerPath, { readonly: true });
        const rows = inspectDb.prepare("SELECT operation,substage,status,attribution_json FROM script_generation_attempts ORDER BY attempt_sequence").all() as any[];
        inspectDb.close();
        assert.ok(rows.filter(row => row.operation === "model_readiness").every(row => row.substage === "model_readiness"), "any uncached readiness HTTP request has an explicit readiness label");
        for (const substage of ["hook_proposal", "hook_grounding", "script_draft", "script_grounding", "script_editorial", "script_repair"])
            assert.ok(rows.some(row => row.operation === "llm_inference" && row.substage === substage), `missing ${substage}`);
        const repairRows = rows.filter(row => row.substage === "script_repair");
        assert.equal(repairRows.length, 2, "structured-output recovery is separately admitted and retains its source substage");
        const repairMetadata = repairRows.map(row => JSON.parse(row.attribution_json));
        assert.deepEqual(repairMetadata.map(row => row.retryOrdinal), [1, 1 + loadLlmRuntimeConfig().transportFailureAttempts]);
        assert.ok(repairMetadata.every(row => row.candidateId === "fixture-repair"));
        assert.ok(rows.some(row => row.substage === "script_grounding" && row.status === "failed"), "failed transports remain attributed and charged");
        assert.equal(transported.length, rows.length, "every mocked HTTP transport has exactly one durable admission");
        const before = ledger.accountingSnapshot();
        assert.equal(before.attributionConsistent, true);
        assert.equal(before.inferenceAdmissions, before.attributedInferenceAdmissions + before.unattributedInferenceAdmissions);
        assert.equal(before.successfulTransports + before.failedTransports + before.unresolvedAdmissions, transported.length);
        assert.ok(before.failedTransports > 0);
        assert.equal(before.unresolvedAdmissions, 0);
        assert.ok(rows.every(row => !/authorization|apiKey|prompt|response|secret/iu.test(row.attribution_json)), "persisted attribution contains only bounded metadata");
        ledger.finishInvocation("completed");
        ledger.close();
        const reopened = ScriptGenerationLedger.openExisting(f.binding.ledgerPath, f.binding);
        try {
            const after = reopened.accountingSnapshot();
            assert.equal(after.admitted, before.admitted);
            assert.deepEqual(after.bySubstage, before.bySubstage);
            assert.equal(after.attributionConsistent, true);
        } finally { reopened.close(); }
    } finally {
        globalThis.fetch = originalFetch;
        try { ledger.close(); } catch { /* The successful path closes before reopening. */ }
        f.cleanup();
    }
});

test("pre-attribution historical ledger rows remain readable and reconcile as unknown", () => {
    const f = fixture();
    const file = path.join(path.dirname(f.binding.ledgerPath), "legacy-script-ledger.sqlite");
    const db = new Database(file);
    try {
        db.exec(`CREATE TABLE script_generation_ledger(ledger_id TEXT PRIMARY KEY,phase_id TEXT NOT NULL,attempt_id TEXT NOT NULL,job_id TEXT NOT NULL,stage_run_id TEXT NOT NULL,allowance INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
            CREATE TABLE script_generation_invocations(invocation_id TEXT PRIMARY KEY,ledger_id TEXT NOT NULL,state TEXT NOT NULL,owner_id TEXT,claimed_at TEXT,finished_at TEXT,failure_code TEXT,attempt_limit INTEGER NOT NULL);
            CREATE TABLE script_generation_attempts(admission_id TEXT PRIMARY KEY,invocation_id TEXT NOT NULL,attempt_sequence INTEGER NOT NULL,operation TEXT NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,status TEXT NOT NULL,failure_code TEXT,admitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,finished_at TEXT,UNIQUE(invocation_id,attempt_sequence));`);
        const ledgerId = scriptGenerationLedgerIdForBinding(f.binding);
        const invocationId = invocationIdentity(f.binding);
        db.prepare("INSERT INTO script_generation_ledger(ledger_id,phase_id,attempt_id,job_id,stage_run_id,allowance) VALUES(?,?,?,?,?,128)")
            .run(ledgerId, f.binding.phaseId, f.binding.attemptId, f.binding.jobId, f.binding.stageRunId);
        db.prepare("INSERT INTO script_generation_invocations(invocation_id,ledger_id,state,attempt_limit) VALUES(?,?,'completed',?)")
            .run(invocationId, ledgerId, scriptInvocationLimitForBinding(f.binding));
        db.prepare("INSERT INTO script_generation_attempts(admission_id,invocation_id,attempt_sequence,operation,provider,model,status) VALUES('legacy-admission',?,1,'llm_inference','mock','mock-model','succeeded')").run(invocationId);
        db.close();
        const historical = ScriptGenerationLedger.openExisting(file, f.binding);
        try {
            const accounting = historical.accountingSnapshot();
            assert.equal(accounting.admitted, 1);
            assert.equal(accounting.attributionSchemaAvailable, false);
            assert.equal(accounting.unattributedInferenceAdmissions, 1);
            assert.equal(accounting.attributionConsistent, true);
            assert.deepEqual(accounting.bySubstage, [{ operation:"llm_inference", substage:"unattributed", status:"succeeded", count:1 }]);
        } finally { historical.close(); }
    } finally { try { db.close(); } catch { /* Closed before the reader opens. */ } f.cleanup(); }
});

test("phase script CLI parser requires exact flags and rejects protected-root substitutions", () => {
    const f = fixture();
    try {
        const args = ["--phase-id", f.binding.phaseId, "--attempt-id", f.binding.attemptId, "--job-id", f.binding.jobId, "--stage-run-id", f.binding.stageRunId,
            "--database-path", f.binding.databasePath, "--artifact-root", f.binding.artifactRoot, "--script-ledger-path", f.binding.ledgerPath, "--confirm-live-script-generation"];
        const parsed = parsePhaseScriptArguments(args, f.root);
        assert.deepEqual(parsed, { phaseId: f.binding.phaseId, attemptId: f.binding.attemptId, jobId: f.binding.jobId, stageRunId: f.binding.stageRunId,
            databasePath: f.binding.databasePath, artifactRoot: f.binding.artifactRoot, ledgerPath: f.binding.ledgerPath });
        assert.throws(() => parsePhaseScriptArguments(args.slice(0, -1), f.root), /confirmation_required/);
        assert.throws(() => parsePhaseScriptArguments(args.map(x => x === f.binding.artifactRoot ? `${x}-sibling` : x), f.root), /path_mismatch/);
        assert.throws(() => parsePhaseScriptLedgerInitArguments(args, f.root), /unknown_argument/);
        const initArgs = args.slice(0, -1).concat("--confirm-create-script-ledger");
        const initParsed = parsePhaseScriptLedgerInitArguments(initArgs, f.root);
        assert.equal(initParsed.ledgerPath, f.binding.ledgerPath);
        assert.throws(() => validatePhaseScriptPaths({ ...f.binding, databasePath: "relative/harness.sqlite" }, f.root), /must_be_absolute/);
        assert.throws(() => validatePhaseScriptPaths({ ...f.binding, jobId: "other-job" }, f.root), /identity_mismatch/);
        assert.throws(() => assertOrdinaryScriptCliTarget(f.binding.jobId), /phase_bound_runner/);
        assert.doesNotThrow(() => assertOrdinaryScriptCliTarget("ordinary-production-job"));
    } finally { f.cleanup(); }
});

test("legacy script CLI rejects the protected job before opening the production-default database", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli/pipeline-script.ts", PHASE_SCRIPT_IDENTITY.jobId], {
        cwd: process.cwd(), encoding: "utf8", timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /phase_script_job_requires_phase_bound_runner/);
});

test("configured hook retries retain their full candidate coverage under the 128-attempt safety budget", () => {
    const runtime = loadLlmRuntimeConfig();
    const hookCalls = Math.min(SCRIPT_GENERATION_CONFIG.hookCandidateCount * SCRIPT_GENERATION_CONFIG.maxHookRounds, SCRIPT_GENERATION_CONFIG.maxScriptDraftAttempts);
    const attemptsPerStructuredCall = runtime.malformedStructuredOutputAttempts * runtime.transportFailureAttempts;
    assert.equal(hookCalls, 6);
    assert.equal(attemptsPerStructuredCall, 4);
    assert.equal(hookCalls * attemptsPerStructuredCall, 24);
    assert.equal(SCRIPT_GENERATION_LEDGER_LIMIT, 128);
});

test("the 129th transport attempt is denied before the mocked HTTP transport", async () => {
    const f = fixture();
    const { ledger, ownerId } = claimed(f.binding);
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    try {
        withScriptGenerationExecution({ binding: f.binding, ledger, ownerId }, () => {
            for (let i = 0; i < 127; i++) {
                const id = spendResearchBudget("llm", { provider: "llama.cpp", model: "oddly-qwen3-4b" });
                assert.ok(id);
                finishPhaseLlmAttempt(id, "succeeded");
            }
        });
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push(`${init?.method ?? "GET"} ${String(input)}`);
            if (String(input).endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "oddly-qwen3-4b" }] }), { status: 200 });
            return new Response(JSON.stringify({ choices: [{ message: { content: "not-json" } }] }), { status: 200 });
        }) as typeof fetch;
        await assert.rejects(withScriptGenerationExecution({ binding: f.binding, ledger, ownerId }, () => requestStructuredJson(
            { system: "test", user: "test", schema: { type: "object" }, maxTokens: 10 },
            z.object({ ok: z.literal(true) }),
        )), /script_generation_http_attempt_budget_exhausted/);
        assert.equal(ledger.snapshot().consumed, 128);
        assert.equal(calls.length, 1, "the denied next attempt must not reach transport");
        assert.equal(ledger.snapshot().remaining, 0);
    } finally {
        globalThis.fetch = originalFetch;
        ledger.finishInvocation("failed", "budget_exhausted_test");
        ledger.close();
        f.cleanup();
    }
});

test("missing or malformed script ledgers fail without creating or migrating them", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-script-ledger-invalid-"));
    const missing = path.join(root, "missing.sqlite");
    assert.throws(() => ScriptGenerationLedger.openExisting(missing, { phaseId: "4C.4H", attemptId: "a", jobId: "j", stageRunId: "s", ledgerPath: missing }));
    assert.equal(fs.existsSync(missing), false);
    const malformed = path.join(root, "malformed.sqlite");
    const broken = new Database(malformed); broken.exec("CREATE TABLE script_generation_ledger(ledger_id TEXT PRIMARY KEY)"); broken.close();
    assert.throws(() => ScriptGenerationLedger.openExisting(malformed, { phaseId: "4C.4H", attemptId: "a", jobId: "j", stageRunId: "s", ledgerPath: malformed }), /schema_invalid/);
    const after = new Database(malformed, { readonly: true });
    assert.deepEqual(after.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row:any)=>row.name), ["script_generation_ledger"]);
    after.close(); fs.rmSync(root, { recursive: true, force: true });
});

test("authorized script runner uses existing service boundary once and marks a crash-safe terminal invocation", async () => {
    const f = fixture(); const prepared=prepareRunnerFixture(f); let calls = 0; let observedDbName = "";
    try {
        const outcome = await runAuthorizedPhaseScript(prepared.binding, {
            validatePaths: () => {},
            checkpoint: () => {},
            checkReadiness: async () => ({healthVerified:true,expectedModel:"oddly-qwen3-4b",loadedModels:["oddly-qwen3-4b"],inferenceTested:false}),
            recordReadiness: () => {},
            runStage: (async (db: Database.Database, jobId: string) => {
                calls++; observedDbName = db.name;
                assert.equal(jobId, prepared.binding.jobId);
                const active = (await import("../core/script-generation-context.js")).currentScriptGenerationExecution();
                assert.ok(active);
                const id = spendResearchBudget("llm", { provider: "llama.cpp", model: "oddly-qwen3-4b" });
                assert.ok(id);
                finishPhaseLlmAttempt(id, "succeeded");
                return { status: "completed", output: {}, job: { current_stage: "script_approval" } } as any;
            }) as any,
        });
        assert.equal(calls, 1);
        assert.equal(path.resolve(observedDbName), path.resolve(prepared.binding.databasePath));
        assert.equal(outcome.ledger.consumed, 1);
        assert.equal(outcome.ledger.invocationState, "completed");
        const finalLedger = ScriptGenerationLedger.openExisting(prepared.binding.ledgerPath, prepared.binding);
        try { assert.throws(() => finalLedger.claim(), /not_available/); } finally { finalLedger.close(); }
    } finally { prepared.db.close(); f.cleanup(); }
});

test("failed stage-bound provider readiness is durably metered and stops before script-stage execution", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-script-attempt-9-readiness-failure-"));
    const source = path.resolve(process.cwd(), "data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
    const isolated = path.join(root, "data", "phase-runs", `phase-4c4h-${PHASE_SCRIPT_IDENTITY.attemptId}`);
    const ledgerDir = path.join(root, "data", "phase-ledgers");
    fs.mkdirSync(path.join(isolated, "artifacts"), { recursive: true });
    fs.mkdirSync(ledgerDir, { recursive: true });
    const databasePath = path.join(isolated, "harness.sqlite");
    fs.copyFileSync(source, databasePath);
    const db = new Database(databasePath);
    let ledger: ScriptGenerationLedger | undefined;
    try {
        restoreAttempt8CheckpointForDisposableFixture(db);
        retryCurrentStage(db, PHASE_SCRIPT_IDENTITY.jobId, "script_generation", "270e8dd7-cf46-47b4-a12b-9bee58e7becc");
        const stage = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt DESC LIMIT 1")
            .get(PHASE_SCRIPT_IDENTITY.jobId) as {id:string};
        const binding: PhaseScriptBinding = { ...PHASE_SCRIPT_IDENTITY, stageRunId: stage.id, databasePath,
            artifactRoot: path.join(isolated, "artifacts"), ledgerPath: path.join(ledgerDir, `phase-4c4h-script-${stage.id}.sqlite`) };
        initializeScriptGenerationLedger(binding.ledgerPath, binding);
        let stageCalls = 0;
        const outcome = await runAuthorizedPhaseScript(binding, {
            validatePaths: () => undefined,
            checkReadiness: async () => { throw new Error("llm_readiness_failed:wrong_model"); },
            runStage: (async () => { stageCalls++; throw new Error("must_not_run"); }) as any,
        });
        assert.equal(outcome.result.status, "failed");
        assert.match(outcome.result.error ?? "", /readiness failed before hook generation/u);
        assert.equal(outcome.readiness, null);
        assert.equal(stageCalls, 0);
        assert.equal((db.prepare("SELECT status FROM jobs WHERE id=?").get(PHASE_SCRIPT_IDENTITY.jobId) as any).status, "failed");
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(stage.id) as any).status, "failed");
        ledger = ScriptGenerationLedger.openExisting(binding.ledgerPath, binding);
        assert.equal(ledger.snapshot().consumed, 0, "a failed readiness transport is recorded by the readiness adapter's admission boundary");
        assert.equal(ledger.snapshot().invocationState, "failed");
    } finally {
        ledger?.close();
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("failed script stage result is finalized through the guarded stage service", async () => {
    const f=fixture(); const prepared=prepareRunnerFixture(f); const {db,binding}=prepared;
    let ledger:ScriptGenerationLedger|undefined;
    try {
        const result=await runAuthorizedPhaseScript(binding,{
            validatePaths:()=>undefined, checkpoint:()=>undefined,
            checkReadiness:async()=>({healthVerified:true,expectedModel:"oddly-qwen3-4b",loadedModels:["oddly-qwen3-4b"],inferenceTested:false}),
            recordReadiness:()=>undefined,
            runStage:(async()=>({status:"failed",error:"fixture failure"})) as any,
        });
        assert.equal(result.result.status,"failed");
        assert.equal((db.prepare("SELECT status FROM jobs WHERE id=?").get(binding.jobId) as any).status,"failed");
        assert.equal((db.prepare("SELECT status,error FROM stage_runs WHERE id=?").get(binding.stageRunId) as any).status,"failed");
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='pipeline_stage_failed'").get() as any).n,1);
        ledger=ScriptGenerationLedger.openExisting(binding.ledgerPath,binding);
        assert.equal(ledger.snapshot().invocationState,"failed");
    } finally { ledger?.close(); db.close(); f.cleanup(); }
});

test("unexpected script-stage TypeError persists a bounded stack diagnostic and finalizes once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-script-exception-diagnostic-"));
    const source = path.resolve(process.cwd(), "data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
    const isolated = path.join(root, "data", "phase-runs", `phase-4c4h-${PHASE_SCRIPT_IDENTITY.attemptId}`);
    const ledgerDir = path.join(root, "data", "phase-ledgers");
    fs.mkdirSync(path.join(isolated, "artifacts"), { recursive: true });
    fs.mkdirSync(ledgerDir, { recursive: true });
    const databasePath = path.join(isolated, "harness.sqlite");
    fs.copyFileSync(source, databasePath);
    const db = new Database(databasePath);
    let ledger: ScriptGenerationLedger | undefined;
    try {
        restoreAttempt8CheckpointForDisposableFixture(db);
        retryCurrentStage(db, PHASE_SCRIPT_IDENTITY.jobId, "script_generation", "270e8dd7-cf46-47b4-a12b-9bee58e7becc");
        const stage = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt DESC LIMIT 1")
            .get(PHASE_SCRIPT_IDENTITY.jobId) as {id:string};
        const binding: PhaseScriptBinding = { ...PHASE_SCRIPT_IDENTITY, stageRunId:stage.id, databasePath,
            artifactRoot:path.join(isolated,"artifacts"), ledgerPath:path.join(ledgerDir,`phase-4c4h-script-${stage.id}.sqlite`) };
        initializeScriptGenerationLedger(binding.ledgerPath,binding);
        const outcome = await runAuthorizedPhaseScript(binding, {
            validatePaths:()=>undefined,
            checkReadiness:async()=>({healthVerified:true,expectedModel:"oddly-qwen3-4b",loadedModels:["oddly-qwen3-4b"],inferenceTested:false}),
            recordReadiness:()=>undefined,
            runStage:(target,jobId)=>runScriptGenerationStage(target,jobId,{
                generateHook:async()=>{ throw new TypeError("Cannot read properties of undefined (reading 'toLowerCase')"); },
                review:async()=>({classification:"supported",reasoning:"Offline deterministic fixture; this branch must throw before any model check."}),
                generateScript:async()=>{ throw new Error("script_drafting_must_not_be_reached"); },
                generateEditorial:async()=>{ throw new Error("editorial_must_not_be_reached"); },
                generateRestatement:async()=>({transition:"",closing:""}),
            }),
        });
        assert.equal(outcome.result.status,"failed");
        assert.equal((db.prepare("SELECT status FROM jobs WHERE id=?").get(binding.jobId) as {status:string}).status,"failed");
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(stage.id) as {status:string}).status,"failed");
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id=? AND type='pipeline_stage_failed' AND json_extract(payload_json,'$.stageRunId')=?").get(binding.jobId,stage.id) as {n:number}).n,1);
        const diagnosticRow=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_exception_diagnostics' ORDER BY id DESC LIMIT 1").get(binding.jobId) as {payload_json:string}|undefined;
        assert.ok(diagnosticRow,"stage exception diagnostics persist independently of the returned result");
        const diagnostic=JSON.parse(diagnosticRow.payload_json);
        assert.equal(diagnostic.errorName,"TypeError");
        assert.equal(diagnostic.failureCategory,"unexpected_programming_error");
        assert.match(diagnostic.safeErrorMessage,/Cannot read properties of undefined/u);
        assert.ok(Array.isArray(diagnostic.stackFrames) && diagnostic.stackFrames.length>0);
        assert.equal(diagnostic.scriptGenerationStageRunId,stage.id);
        assert.equal(diagnostic.researchValidationStageRunId,"0f6bf881-35a9-4320-ae33-decd91e41a1f");
        assert.equal(diagnostic.providerRequestAccounting.admitted,0,"the mocked readiness and hook path issued no HTTP requests");
        db.close();
        const reopened=new Database(databasePath,{readonly:true,fileMustExist:true});
        const afterRestart=reopened.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_exception_diagnostics' ORDER BY id DESC LIMIT 1").get(binding.jobId) as {payload_json:string};
        assert.equal(JSON.parse(afterRestart.payload_json).errorName,"TypeError");
        reopened.close();
        ledger=ScriptGenerationLedger.openExisting(binding.ledgerPath,binding);
        assert.equal(ledger.snapshot().invocationState,"failed");
    } finally {
        ledger?.close();
        if (db.open) db.close();
        fs.rmSync(root,{recursive:true,force:true});
    }
});

test("diagnostic event write failure does not suppress the single guarded stage finalization", async () => {
    const f=fixture();
    const {db,binding}=prepareRunnerFixture(f);
    let ledger:ScriptGenerationLedger|undefined;
    try {
        db.exec(`CREATE TRIGGER reject_runner_diagnostics BEFORE INSERT ON events WHEN NEW.type='script_generation_runner_exception_diagnostics' BEGIN SELECT RAISE(FAIL,'diagnostic storage unavailable'); END;`);
        const outcome=await runAuthorizedPhaseScript(binding,{
            validatePaths:()=>undefined,
            checkpoint:()=>undefined,
            checkReadiness:async()=>({healthVerified:true,expectedModel:"oddly-qwen3-4b",loadedModels:["oddly-qwen3-4b"],inferenceTested:false}),
            recordReadiness:()=>undefined,
            runStage:(async()=>{throw new TypeError("offline runner fixture exception");}) as any,
        });
        assert.equal(outcome.result.status,"failed");
        assert.equal((outcome.result as any).diagnostics?.diagnosticPersistence,"failed");
        assert.equal((outcome.result as any).diagnostics?.failureFinalizationAttempted,true);
        assert.equal((db.prepare("SELECT status FROM jobs WHERE id=?").get(binding.jobId) as {status:string}).status,"failed");
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(binding.stageRunId) as {status:string}).status,"failed");
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id=? AND type='pipeline_stage_failed' AND json_extract(payload_json,'$.stageRunId')=?").get(binding.jobId,binding.stageRunId) as {n:number}).n,1);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='script_generation_runner_exception_diagnostics'").get() as {n:number}).n,0);
        ledger=ScriptGenerationLedger.openExisting(binding.ledgerPath,binding);
        assert.equal(ledger.snapshot().invocationState,"failed");
    } finally { ledger?.close(); db.close(); f.cleanup(); }
});

test("unserializable thrown values still persist fallback diagnostics and finalize the stage", async () => {
    const f=fixture();
    const {db,binding}=prepareRunnerFixture(f);
    let ledger:ScriptGenerationLedger|undefined;
    try {
        const hostile=new Proxy({}, {
            getPrototypeOf(){throw new Error("prototype trap must not escape");},
            get(){throw new Error("getter trap must not escape");},
            has(){throw new Error("has trap must not escape");},
        });
        const outcome=await runAuthorizedPhaseScript(binding,{
            validatePaths:()=>undefined,
            checkpoint:()=>undefined,
            checkReadiness:async()=>({healthVerified:true,expectedModel:"oddly-qwen3-4b",loadedModels:["oddly-qwen3-4b"],inferenceTested:false}),
            recordReadiness:()=>undefined,
            runStage:(async()=>{throw hostile;}) as any,
        });
        assert.equal(outcome.result.status,"failed");
        assert.equal((db.prepare("SELECT status FROM jobs WHERE id=?").get(binding.jobId) as {status:string}).status,"failed");
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE id=?").get(binding.stageRunId) as {status:string}).status,"failed");
        const row=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_runner_exception_diagnostics' ORDER BY id DESC LIMIT 1").get(binding.jobId) as {payload_json:string}|undefined;
        assert.ok(row);
        const diagnostic=JSON.parse(row.payload_json);
        assert.equal(diagnostic.errorName,"DiagnosticSerializationError");
        assert.equal(diagnostic.serializationFallback,true);
        assert.equal(diagnostic.scriptGenerationStageRunId,binding.stageRunId);
        ledger=ScriptGenerationLedger.openExisting(binding.ledgerPath,binding);
        assert.equal(ledger.snapshot().invocationState,"failed");
    } finally { ledger?.close(); db.close(); f.cleanup(); }
});
