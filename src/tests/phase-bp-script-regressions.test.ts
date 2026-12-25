// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import { failCurrentStage } from "../db/stages.js";
import {
  buildExpansionRepairFeedback,
  editorialOperationId,
  buildScriptGenerationPrompt,
  runScriptGenerationStage,
  validateScriptDraft,
} from "../core/run-script-generation-stage.js";
import {
  allocateScriptNarrativeClaimOwners,
  buildScriptNarrativeSpine,
  findScriptNarrativeOwnershipViolations,
} from "../core/script-narrative-spine.js";

const historicalPath = path.resolve("data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
const ids = {
  restoration: "68fec69a-c1cb-4e42-b62b-82eee35461c7",
  scope: "1d4b2f90-b1b8-4c75-87fb-c91e6657a417",
  levels: "715d3df8-19c0-4aa1-8350-8fd0b6d8df06",
  reedSolomon: "fd21cec5-44a1-4fa3-90a1-d3b7139a2307",
};

test("Attempt 15 persisted diagnostics identify all six primary failures and the short grounded reserve", () => {
  const historical = new Database(historicalPath, { readonly: true, fileMustExist: true });
  try {
    const row = historical.prepare("SELECT payload_json FROM events WHERE id=207 AND type='script_generation_failure_diagnostics'").get() as any;
    assert.ok(row?.payload_json);
    const payload = JSON.parse(row.payload_json);
    assert.equal(payload.scriptGenerationStageRunId, "35a0ce28-05f6-49c5-86c2-e4c98bb6828c");
    const primary = payload.scriptDecisions.filter((decision: any) => /^script-hook-/.test(decision.candidateId));
    assert.deepEqual(primary.map((decision: any) => [decision.candidateId, decision.firstFailingGate]), [
      ["script-hook-2-attempt-1", "expansion_claim_ownership_failure"],
      ["script-hook-2-attempt-2", "unsupported_relationship"],
      ["script-hook-2-attempt-3", "expansion_claim_ownership_failure"],
      ["script-hook-4-attempt-1", "unsupported_design_intent"],
      ["script-hook-4-attempt-2", "expansion_claim_coverage_failure"],
      ["script-hook-4-attempt-3", "expansion_claim_coverage_failure"],
    ]);
    assert.ok(primary.every((decision: any) => decision.narrativeSpine?.id && decision.parsedModelSections?.length));
    assert.ok([primary[0], primary[2]].every((decision: any) => decision.diagnosticSource === "parsed_model_output_with_validated_fallback_sections"));
    assert.ok([primary[0], primary[2]].every((decision: any) => decision.parsedModelSections.every((section: any) => section.supportingClaimIds.length === 0)));
    assert.ok([primary[0], primary[2]].every((decision: any) => decision.parsedModelSections.some((section: any) => section.purpose === "payoff" && /Reed-Solomon/u.test(section.text))));
    assert.ok([primary[4], primary[5]].every((decision: any) => {
      const occurrences = decision.parsedModelSections.filter((section: any) => section.supportingClaimIds.includes(ids.levels));
      return occurrences.length === 2 && occurrences.some((section: any) => section.purpose === "qualification") && occurrences.some((section: any) => section.purpose === "payoff");
    }));
    const reserves = payload.scriptDecisions.filter((decision: any) => /^reserve-script-/.test(decision.candidateId));
    assert.equal(reserves.length, 2);
    assert.deepEqual(reserves.map((decision: any) => [decision.groundingPassed, decision.editoriallyEligible, decision.estimatedDurationSeconds, decision.durationPassed]), [[true, true, 15, true], [true, false, 11, false]]);
    assert.equal(payload.failureClass, "insufficient_editorial_quality");
  } finally { historical.close(); }
});

function authoritativeResearch() {
  const historical = new Database(historicalPath, { readonly: true, fileMustExist: true });
  try {
    const row = historical.prepare("SELECT output_json FROM stage_runs WHERE id=? AND status='completed'").get("0f6bf881-35a9-4320-ae33-decd91e41a1f") as any;
    assert.ok(row?.output_json);
    assert.equal(crypto.createHash("sha256").update(row.output_json).digest("hex"), "205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d");
    const validation = JSON.parse(row.output_json);
    assert.equal(validation.validation.passed, true);
    assert.equal(validation.validation.enoughEvidenceForScript, true);
    const source = historical.prepare("SELECT id,url,content_text,content_sha256 FROM research_sources WHERE id=?").get("422a2a0b-5167-4217-9d4a-acb157c7d204") as any;
    assert.equal(crypto.createHash("sha256").update(source.content_text).digest("hex"), "51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36");
    return {
      source,
      claims: validation.scriptEvidence.claims.map((claim: any) => ({ id: claim.claimId, groupId: claim.groupId, text: claim.evidence.text, importance: claim.importance })),
    };
  } finally { historical.close(); }
}

async function disposableFiveClaimDb(jobId: string) {
  const { source, claims } = authoritativeResearch();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "harness-bp-script-"));
  const databasePath = path.join(workspace, "fixture.sqlite");
  const main = claims.find((claim: any) => claim.id === ids.scope)!;
  const db = researchValidationFixture(
    new Database(databasePath), jobId, true, source.content_text, main.text,
    source.url, claims.filter((claim: any) => claim.id !== main.id),
    { claimId: main.id, groupId: main.groupId, sourceId: source.id },
  );
  await runResearchValidationStage(db, jobId);
  return { db, workspace, databasePath, claims };
}

test("Attempt 15 missing closing annotation is rejected before deterministic body insertion; duplicate payoff remains rejected", async () => {
  const fixture = await disposableFiveClaimDb("bp-ownership");
  const { db, workspace, claims } = fixture;
  const feedbackInputs: any[] = [];
  try {
    const result = await runScriptGenerationStage(db, "bp-ownership", {
      optimize: true,
      editorialQualityGate: true,
      generateHook: async (input: any) => {
        if (input.failure?.includes("Generate one directly grounded factual hook")) throw new Error("mock reserve hook unavailable");
        const proposal = input.hookSlot === "hypothetical_scenario"
          ? { text: "What if a QR code could still function even if part of it was scratched off?", supportingClaimIds: [] }
          : input.hookSlot === "directly_grounded_fact"
            ? { text: claims.find((claim: any) => claim.id === input.authorizedHookClaimId)!.text, supportingClaimIds: [input.authorizedHookClaimId] }
            : { text: "A QR code is partially scratched, but it still scans correctly.", supportingClaimIds: ["unknown-claim"] };
        return { provider: "mock", model: "offline", generationTokensPerSecond: null, hook: { modelId: `mock-${input.hookSlot}`, slot: input.hookSlot, ...proposal } };
      },
      generateScript: async (input: any) => {
        feedbackInputs.push(input);
        const owner = input.claimOwnership;
        const claimText = (claimId: string) => input.claims.find((claim: any) => claim.claimId === claimId)!.evidence.text;
        const closingId = owner.find((item: any) => item.section === "closing")!.claimId;
        const bodyOwners = owner.filter((item: any) => item.section === "body");
        const rhetorical = input.hookClaimIds.length === 0;
        return { provider: "mock", model: "offline", generationTokensPerSecond: null, draft: {
          hook: { ...input.hook, supportingClaimIds: input.hookClaimIds },
          body: [
            ...bodyOwners.map((item: any, index: number) => ({ id: `body-${index}`, purpose: index ? "qualification" : "explanation", text: claimText(item.claimId), supportingClaimIds: [item.claimId] })),
            ...(!rhetorical ? [{ id: "duplicate-payoff", purpose: "qualification", text: claimText(closingId), supportingClaimIds: [closingId] }] : []),
          ],
          closing: { id: closingId, purpose: "payoff", text: claimText(closingId), supportingClaimIds: rhetorical ? [] : [closingId] },
        } };
      },
      generateEditorial: async () => ({ provider: "mock", model: "offline", transition: "", closing: "" }),
      generateRestatement: async ({ claim }: any) => ({ text: claim.evidence.text }),
      review: async () => ({ classification: "supported", reasoning: "MOCKED grounding verdict for fixture" }),
    });
    assert.equal(result.status, "failed");
    const row = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY id DESC LIMIT 1").get("bp-ownership") as any;
    assert.ok(row?.payload_json);
    const diagnostics = JSON.parse(row.payload_json);
    const primary = diagnostics.scriptDecisions.filter((item: any) => item.candidateId.startsWith("script-"));
    assert.ok(primary.length >= 2);
    const missing = primary.find((item: any) => item.hookCandidateId && item.narrativeSpine?.hookScope === "unresolved_rhetorical");
    const duplicate = primary.find((item: any) => item.narrativeSpine?.hookScope === "claim_bound");
    assert.ok(missing && duplicate, JSON.stringify(primary.map((item: any) => ({ id: item.candidateId, failure: item.firstFailingGate }))));
    assert.equal(missing.firstFailingGate, "expansion_claim_coverage_failure");
    assert.match(missing.errorMessage, /missing=.*@closing/);
    assert.equal(missing.diagnosticSource, "parsed_model_output_with_application_bound_hook");
    assert.equal(missing.parsedModelSections.length, missing.finalSections.length, "the application must not append a factual fallback into body");
    assert.ok(!missing.finalSections.some((section: any) => section.id.startsWith("section-expansion-fact-")));
    assert.match(missing.nextDraftFeedback, /Candidate .*draft 1.*spine /);
    assert.match(missing.nextDraftFeedback, /supportingClaimIds annotation/);
    assert.equal(duplicate.firstFailingGate, "expansion_claim_coverage_failure");
    assert.match(duplicate.errorMessage, /duplicate=.*@qualification\+payoff/);
    assert.match(duplicate.nextDraftFeedback, /Do not merely hide its claim ID/);
    assert.ok(feedbackInputs.some((input: any) => typeof input.failure === "string" && input.failure.includes("selected claim scope")));
    assert.equal(db.prepare("SELECT COUNT(*) n FROM approvals WHERE job_id=? AND stage='script_approval'").get("bp-ownership").n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation' AND output_json IS NOT NULL").get("bp-ownership").n, 0);
  } finally { if (db.open) db.close(); fs.rmSync(workspace, { recursive: true, force: true }); }
});

test("two grounded reserves cannot select a script when only one passes the real duration and editorial gates", async () => {
  const { db, workspace, databasePath, claims } = await disposableFiveClaimDb("bp-short-reserve");
  const claimFor = (id: string) => claims.find((claim: any) => claim.id === id)!;
  try {
    const result = await runScriptGenerationStage(db, "bp-short-reserve", {
      optimize: true,
      editorialQualityGate: true,
      generateHook: async (input: any) => {
        const reserve = input.failure?.includes("Generate one directly grounded factual hook");
        const factual = reserve || input.hookSlot === "directly_grounded_fact";
        const claimId = reserve ? input.authorizedHookClaimId : ids.scope;
        if (reserve && ![ids.restoration, ids.scope].includes(claimId))
          throw new Error("mock reserve hook unavailable for this opportunity");
        const text = factual ? claimFor(claimId).text : input.hookSlot === "open_question"
          ? "What if a QR code could still function when part of it is damaged?"
          : "This damaged QR code always scans successfully.";
        return { provider: "mock", model: "offline", generationTokensPerSecond: null,
          hook: { modelId: `mock-${input.hookSlot}-${input.attempt}`, slot: input.hookSlot,
            text, supportingClaimIds: factual ? [claimId] : [] } };
      },
      generateScript: async (input: any) => ({ provider: "mock", model: "offline", generationTokensPerSecond: null,
        draft: { hook: { ...input.hook, supportingClaimIds: input.hookClaimIds }, body: [],
          closing: { id: "unbound-closing", purpose: "payoff", text: "What does that detail mean?", supportingClaimIds: [] } } }),
      generateEditorial: async (input: any) => ({ provider: "mock", model: "offline", generationTokensPerSecond: null,
        transition: "Notice that detail.", closing: "Keep that limit in mind." }),
      generateRestatement: async ({ claim }: any) => ({ text: claim.claimId === ids.restoration
        ? "A QR code can fix errors if part of it is dirty or damaged."
        : claim.evidence.text }),
      review: async () => ({ classification: "supported", reasoning: "EXPLICIT MOCKED VERDICT" }),
    });
    assert.equal(result.status, "failed");
    const event = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY id DESC LIMIT 1").get("bp-short-reserve") as any;
    const payload = JSON.parse(event.payload_json);
    const reserves = payload.scriptDecisions.filter((decision: any) => /^reserve-script-/.test(decision.candidateId));
    assert.equal(result.diagnostics?.failureClass, "insufficient_editorial_quality", JSON.stringify({ reserves: reserves.map((x: any) => ({id:x.candidateId,grounding:x.groundingPassed,eligible:x.editoriallyEligible,duration:x.estimatedDurationSeconds,reasons:x.editorialFailureReasons})), hooks:payload.hookEligibilitySummary, scriptPaths:payload.scriptPathAccounting }));
    assert.deepEqual(new Set(reserves.filter((decision: any) => decision.groundingPassed).map((decision: any) => decision.candidateId)), new Set([`reserve-script-${ids.restoration}`, `reserve-script-${ids.scope}`]));
    assert.equal(reserves.filter((decision: any) => decision.groundingPassed).length, 2);
    assert.ok(reserves.some((decision: any) => decision.groundingPassed && decision.editoriallyEligible));
    assert.ok(reserves.some((decision: any) => decision.groundingPassed && decision.editoriallyEligible === false && decision.durationPassed === false));
    assert.equal(result.diagnostics?.editoriallyEligibleScriptCount, 1);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM approvals WHERE job_id=? AND stage='script_approval'").get("bp-short-reserve") as any).n, 0);
    failCurrentStage(db, "bp-short-reserve", result.error);
    db.close();
    const reopened = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      assert.equal((reopened.prepare("SELECT COUNT(*) n FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics'").get("bp-short-reserve") as any).n, 1);
      assert.equal((reopened.prepare("SELECT status FROM jobs WHERE id=?").get("bp-short-reserve") as any).status, "failed");
      assert.equal((reopened.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage='script_generation' AND output_json IS NOT NULL").get("bp-short-reserve") as any).n, 0);
      assert.equal((reopened.prepare("SELECT COUNT(*) n FROM approvals WHERE job_id=? AND stage='script_approval'").get("bp-short-reserve") as any).n, 0);
    } finally { reopened.close(); }
  } finally { if (db.open) db.close(); fs.rmSync(workspace, { recursive: true, force: true }); }
});

test("repair feedback names the canonical owner and the rejected scientific proposition", () => {
  const claims = ["fact-a", "fact-b", "fact-c"].map((claimId, index) => ({ claimId, groupId: `g-${index}`, claimType: "factual", verificationStatus: "verified", sourceId: "source", importance: 5-index, evidence: { text: `Evidence ${claimId}.` } }));
  const spine = buildScriptNarrativeSpine({ researchValidationStageRunId: "validation", hookCandidateId: "hook", hookClaimIds: ["fact-a"], claims });
  const draft = { hook: { id: "hook", purpose: "hook", text: "Evidence fact-a.", supportingClaimIds: ["fact-a"] }, body: [{ id: "body", purpose: "qualification", text: "Evidence fact-c.", supportingClaimIds: ["fact-c"] }, { id: "detail", purpose: "explanation", text: "Evidence fact-b.", supportingClaimIds: ["fact-b"] }], closing: { id: "closing", purpose: "payoff", text: "Editorial close.", supportingClaimIds: [] } };
  assert.deepEqual(allocateScriptNarrativeClaimOwners(spine).map((owner: any) => [owner.claimId, owner.section]), [["fact-a", "hook"], ["fact-b", "body"], ["fact-c", "closing"]]);
  assert.deepEqual(findScriptNarrativeOwnershipViolations(draft, spine).map((item: any) => item.claimId), ["fact-c"]);
  const ownerFeedback = buildExpansionRepairFeedback({ candidateId: "candidate", draftOrdinal: 2, spine, draft, reason: "expansion_claim_ownership_failure", message: "claim placement" });
  assert.match(ownerFeedback, /fact-c: expected closing, observed body/);
  assert.match(ownerFeedback, /Move the supported proposition and its annotation together/);
  const scientific = buildExpansionRepairFeedback({ candidateId: "candidate", draftOrdinal: 2, spine, draft, reason: "unsupported_design_intent", message: "unsupported design intent in body" });
  assert.match(scientific, /Rejected qualification \(fact-c\): Evidence fact-c/);
  assert.match(scientific, /selected claim scope: fact-a, fact-b, fact-c/);
  const corrected = { ...draft, body: [draft.body[1]], closing: { ...draft.closing, text: "Evidence fact-c.", supportingClaimIds: ["fact-c"] } };
  assert.deepEqual(findScriptNarrativeOwnershipViolations(corrected, spine), []);
});

test("claim annotation and mocked grounding cannot authorize unsupported design or causal claims", () => {
  const claim = { claimId: "fact", groupId: "group", claimType: "factual", importance: 5, evidence: { text: "QR Code has error correction capability to restore data if the code is dirty or damaged." } };
  const draftFor = (text: string) => ({ hook: { id: "hook", text: "What happens when data is damaged?", purpose: "hook", supportingClaimIds: [] }, body: [{ id: "body", text, purpose: "explanation", supportingClaimIds: [claim.claimId] }], closing: { id: "close", text: "Consider that limit.", purpose: "payoff", supportingClaimIds: [] } });
  const reviews = new Map([["body:fact", { classification: "supported", reasoning: "MOCKED verdict" }]]);
  assert.throws(() => validateScriptDraft(draftFor("QR codes have built-in error correction to restore data."), [claim], reviews, false), /unsupported design intent/);
  assert.throws(() => validateScriptDraft(draftFor("This ability uses Reed-Solomon to make damaged codes work."), [claim], reviews, false), /Unsupported outcome|Unsupported relationship/);
  assert.throws(() => validateScriptDraft(draftFor("The code always scans successfully after damage."), [claim], reviews, false), /Unsupported outcome/);
});

test("expansion prompt states section ownership, exact claim annotations, and independent evidence scope", () => {
  const claims = ["fact-a", "fact-b", "fact-c"].map((claimId, index) => ({ claimId, groupId: `g-${index}`, claimType: "factual", verificationStatus: "verified", sourceId: "source", importance: 5-index, evidence: { text: `Evidence ${claimId}.` } }));
  const spine = buildScriptNarrativeSpine({ researchValidationStageRunId: "validation", hookCandidateId: "hook", hookClaimIds: [], claims });
  const prompt = buildScriptGenerationPrompt({ topic: "a science topic", contentType: "short", phase: "script", claims, hook: { id: "hook", text: "What happens?", supportingClaimIds: [] }, hookClaimIds: [], scriptEvidenceClaimIds: spine.selectedClaimIds, generationClaimIds: spine.selectedClaimIds, narrativeSpine: spine, scriptGenerationMode: "validated_claim_expansion" });
  assert.match(prompt, /closing\.supportingClaimIds/);
  assert.match(prompt, /section\.id does not count/);
  assert.match(prompt, /Claims outside the selected spine are out of scope/);
  assert.doesNotMatch(prompt, /Do not force every available claim into the script/);
  assert.match(prompt, /No causal, explanatory, enabling, quantitative, or guarantee relationship/);
});

test("reserve editorial attribution separates initial wrappers from bounded duration repairs", () => {
  const candidateId = `reserve-script-${ids.restoration}`;
  const initial = editorialOperationId({ candidateId, wrapperAttempt: 1 });
  const duration = editorialOperationId({ candidateId, wrapperAttempt: 1, repairReason: "editorial_duration_failure" });
  assert.notEqual(initial, duration);
  assert.equal(editorialOperationId({ candidateId, wrapperAttempt: 2, repairReason: "editorial_duration_failure" }), `${duration.slice(0, -1)}2`);
  assert.equal(editorialOperationId({}), undefined);
});
