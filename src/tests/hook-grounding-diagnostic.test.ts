import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { HookDiagnosticBudgetExceeded, HookDiagnosticLedger, withHookDiagnosticLedger } from "../core/hook-diagnostic-ledger.js";
import { runHookGroundingDiagnostic } from "../core/run-hook-grounding-diagnostic.js";
import { requestStructuredJson } from "../providers/llm/client.js";
import { z } from "zod";

const c2 = "1d4b2f90-b1b8-4c75-87fb-c91e6657a417";
const c3 = "715d3df8-19c0-4aa1-8350-8fd0b6d8df06";
function output() {
  const defs = [
    ["68fec69a-c1cb-4e42-b62b-82eee35461c7", "g1", "QR Code error correction can restore encoded data when the code is dirty or damaged."],
    [c2, "g2", "The error correction capability depends on the amount of data to be corrected."],
    [c3, "g3", "Four error correction levels are available for users to choose according to the operating environment."],
    ["fd21cec5-44a1-4fa3-90a1-d3b7139a2307", "g4", "QR Code error correction is implemented by adding Reed-Solomon code to the original data."],
    ["c7fcb030-ee88-48a8-b3d0-21def2cd79b3", "g5", "In this example, the error correction rate for QR Code codewords can be considered as 50%."],
  ];
  return { version: 1, researchStageRunId: "research-run", researchRunId: "research", verificationRunId: "verification", validation: { passed: true, enoughEvidenceForScript: true, blockers: [] }, scriptEvidence: { verifiedGroupIds: defs.map((x) => x[1]), excludedGroupIds: [], claims: defs.map((x) => ({ claimId: x[0], groupId: x[1], sourceId: "denso", claimType: "factual", importance: 5, verificationStatus: "verified", evidence: { text: x[2], start: 0, end: x[2]!.length } })) }, provenance: { researchPolicyVersion: "p", verificationRulesVersion: "v" }, validatedAt: new Date().toISOString() } as any;
}
function ledger() {
  const db = new Database(":memory:");
  const id = randomUUID();
  const value = new HookDiagnosticLedger(db, { diagnosticId: id, phaseAttemptId: "phase", jobId: "job", validationStageRunId: "validation", validationOutputSha256: "a".repeat(64) });
  return { db, value };
}

test("real production hook-grounding path evaluates exactly the two validated Claim 2 and Claim 3 proposals", async () => {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input); requests.push(new URL(url).pathname);
    if (url.endsWith("/v1/models")) return Response.json({ data: [{ id: "oddly-qwen3-4b" }] });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ classification: "supported", reasoning: "Mock transport verdict: exact supplied excerpt entails the candidate." }) } }] });
  }) as typeof fetch;
  const f = ledger();
  try {
    const result = await withHookDiagnosticLedger(f.value, () => runHookGroundingDiagnostic(output(), "validation"));
    assert.deepEqual(result.proposals.map((p: any) => p.claimId).sort(), [c2, c3].sort());
    assert.equal(result.proposals.length, 2);
    assert.equal(result.validation.researchStageRunId, "research-run");
    assert.equal(result.validation.validationStageRunId, "validation");
    assert.equal(result.eligibleCount, 2);
    assert.equal(result.shortlist.length, 2);
    assert.ok(result.proposals.every((p: any) => p.eligible && p.score.finalScore >= 60));
    assert.ok(result.proposals.every((p: any) => p.text === p.evidence && p.grounding.classification === "supported"));
    assert.ok(requests.filter((p) => p === "/v1/chat/completions").length === 2);
    const admissions = f.value.summary().admissions as any[];
    assert.equal(admissions.length, requests.length);
    assert.ok(admissions.every((a) => a.outcome === "succeeded"));
  } finally { globalThis.fetch = original; f.db.close(); }
});

test("negative live-path verdict is not overridden by evidence-constrained wording", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => String(input).endsWith("/v1/models")
    ? Response.json({ data: [{ id: "oddly-qwen3-4b" }] })
    : Response.json({ choices: [{ message: { content: JSON.stringify({ classification: "unsupported", reasoning: "Adversarial mocked verdict." }) } }] })) as typeof fetch;
  const f = ledger();
  try {
    const result = await withHookDiagnosticLedger(f.value, () => runHookGroundingDiagnostic(output(), "validation"));
    assert.equal(result.eligibleCount, 0);
    assert.ok(result.proposals.every((p: any) => p.eligible === false && p.rejectionReason?.includes("grounding review unsupported")));
  } finally { globalThis.fetch = original; f.db.close(); }
});

test("diagnostic admission ceiling is durable, concurrency-safe, and denies request thirteen before transport", async () => {
  const f = ledger();
  try {
    await Promise.all(Array.from({ length: 20 }, async () => {
      try { f.value.admit({ method: "POST", endpoint: "/mock", provider: "mock", model: "offline" }); } catch (error) { assert.ok(error instanceof HookDiagnosticBudgetExceeded); }
    }));
    const admissions = f.value.summary().admissions as any[];
    assert.equal(admissions.length, 12);
    assert.deepEqual(admissions.map((row) => row.ordinal), Array.from({ length: 12 }, (_, i) => i + 1));
    assert.throws(() => f.value.admit({ method: "POST", endpoint: "/mock", provider: "mock", model: "offline" }), HookDiagnosticBudgetExceeded);
    const original = globalThis.fetch;
    let transports = 0;
    globalThis.fetch = (async () => { transports++; throw new Error("transport must not run after admission denial"); }) as typeof fetch;
    try {
      await assert.rejects(
        withHookDiagnosticLedger(f.value, () => requestStructuredJson(
          { system: "system", user: "user", schema: { type: "object" }, singleAttempt: true },
          z.object({ ok: z.boolean() }),
        )),
        HookDiagnosticBudgetExceeded,
      );
      assert.equal(transports, 0);
    } finally { globalThis.fetch = original; }
  } finally { f.db.close(); }
});
