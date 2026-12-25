// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import {
  buildEvidenceConstrainedHookProposals,
} from "../core/evidence-constrained-hook-proposals.js";
import {
  buildHookGenerationRequest,
  calculateHookScore,
  requestHookCandidate,
  runScriptGenerationStage,
  validateHookCandidate,
  validateScriptDraft,
} from "../core/run-script-generation-stage.js";
import { SCRIPT_GENERATION_CONFIG } from "../core/script-generation-config.js";
import { hasUnsupportedTechnicalPercentageScope } from "../core/research-quantities.js";

const claims = [
  { id: "claim-1", groupId: "group-1", text: "QR Code has error correction capability to restore data if the code is dirty or damaged.", importance: 5 },
  { id: "claim-2", groupId: "group-2", text: "The error correction capability depends on the amount of data to be corrected.", importance: 3 },
  { id: "claim-3", groupId: "group-3", text: "Four error correction levels are available for users to choose according to the operating environment.", importance: 5 },
  { id: "claim-4", groupId: "group-4", text: "The QR Code error correction feature is implemented by adding a Reed-Solomon Code to the original data.", importance: 5 },
  { id: "claim-5", groupId: "group-5", text: "In the example above, the error correction rate for QR Code codewords can be considered as 50%.", importance: 5 },
];

async function fiveClaimDb() {
  const [first, ...rest] = claims;
  const db = researchValidationFixture(
    new Database(":memory:"),
    "hook-proposal-job",
    true,
    first.text,
    first.text,
    "https://www.qrcode.com/en/about/error_correction.html",
    rest.map((claim) => ({ id: claim.id, groupId: claim.groupId, text: claim.text, importance: claim.importance })),
    { claimId: first.id, groupId: first.groupId, sourceId: "denso-source" },
  );
  await runResearchValidationStage(db, "hook-proposal-job");
  return db;
}

test("evidence-constrained proposals rank simpler validated evidence without changing claim identity", () => {
  const input = claims.map((claim) => ({ claimId: claim.id, groupId: claim.groupId, evidence: { text: claim.text } }));
  const proposals = buildEvidenceConstrainedHookProposals(input);
  assert.equal(proposals.length, 5);
  assert.ok(proposals[0]!.complexity < proposals.at(-1)!.complexity);
  for (const proposal of proposals) {
    assert.equal(proposal.text, input.find((claim) => claim.claimId === proposal.claimId)!.evidence.text);
    assert.ok(proposal.proposalId.includes(proposal.claimId));
  }
  assert.equal(buildEvidenceConstrainedHookProposals(input, { attemptedClaimIds: new Set([proposals[0]!.claimId]) }).length, 4);
});

test("five-claim production orchestration forms a two-hook shortlist from proposals through real gates", async () => {
  const db = await fiveClaimDb();
  try {
    const modelHookCalls: any[] = [];
    const requestPayloads: any[] = [];
    const scriptInputs: any[] = [];
    const result = await runScriptGenerationStage(db, "hook-proposal-job", {
      optimize: true,
      editorialQualityGate: false,
      generateHook: async (input) => {
        modelHookCalls.push(input);
        const text = input.hookSlot === "directly_grounded_fact"
          ? "QR Codes always scan perfectly after damage."
          : "Why does a damaged QR Code still scan?";
        const ids = input.hookSlot === "directly_grounded_fact" ? [input.authorizedHookClaimId] : [];
        return requestHookCandidate(input, async (payload) => {
          requestPayloads.push(payload);
          return { data: { modelId: `unsafe-${modelHookCalls.length}`, slot: input.hookSlot, text, supportingClaimIds: ids }, timings: null };
        }, "mocked-offline");
      },
      review: async (text, evidence) => ({ classification: "supported", reasoning: "Mocked grounding transport for orchestration only; not live entailment." }),
      generateScript: async (input) => {
        scriptInputs.push(input);
        const selectedClaims = input.claims.filter((claim:any)=>!input.hookClaimIds.includes(claim.claimId));
        return {
          provider: "mock", model: "offline", generationTokensPerSecond: null,
          draft: {
            hook: { id: "selected-hook", text: input.hook.text, purpose: "hook", supportingClaimIds: input.hook.supportingClaimIds },
            body: selectedClaims.slice(0,-1).map((claim:any,index:number)=>({id:`explanation-${index+1}`,text:claim.evidence.text,purpose:index===0?"explanation":"qualification",supportingClaimIds:[claim.claimId]})),
            closing: { id: "qualification", text: selectedClaims.at(-1).evidence.text, purpose: "qualification", supportingClaimIds: [selectedClaims.at(-1).claimId] },
          },
        };
      },
      generateEditorial: async () => ({ provider: "mock", model: "offline", generationTokensPerSecond: null, transition: "", closing: "" }),
      generateRestatement: async ({ claim }: any) => ({ text: claim.evidence.text }),
    });
    assert.ok(modelHookCalls.length >= 4, "the initial model candidate budget is exercised before proposal replenishment");
    assert.deepEqual(modelHookCalls.slice(0, 4).map((input) => input.hookSlot), ["open_question", "hypothetical_scenario", "visual_scenario", "directly_grounded_fact"]);
    assert.equal(requestPayloads.length, modelHookCalls.length, "all model requests use mocked transport");
    for (const payload of requestPayloads.slice(0, 3)) assert.doesNotMatch(payload.user, /CLAIM ID:/, "rhetorical slots receive no factual evidence inventory");
    const directPayload = requestPayloads[3];
    assert.match(directPayload.user, /GLOBAL EDITORIAL CONTEXT \(single authorized proposition; broad topic title omitted\)/);
    assert.doesNotMatch(directPayload.user, /Why QR codes can still work when part of the code is damaged/);
    assert.match(directPayload.user, /FACTUAL HOOK SCOPE: This is a single-claim slot/);
    assert.equal((directPayload.user.match(/CLAIM ID:/gu) ?? []).length, 1);
    assert.ok(scriptInputs.length >= SCRIPT_GENERATION_CONFIG.hookShortlistCount, "the pipeline may make bounded repair attempts for each shortlisted hook");
    assert.ok(scriptInputs.every((input) => input.claims.length >= 1 && input.claims.length <= 3), "each candidate receives only its bounded audited factual spine");
    assert.ok(scriptInputs.every((input) => input.scriptEvidenceClaimIds.every((id: string) => input.claims.some((claim: any) => claim.claimId === id))));
    const failureDiagnostics = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY rowid DESC LIMIT 1").get("hook-proposal-job") as {payload_json:string}|undefined;
    const failedSummary=failureDiagnostics?JSON.parse(failureDiagnostics.payload_json):null;
    assert.equal(result.status, "completed", result.status === "failed" ? `${result.error} ${JSON.stringify(failedSummary?.scriptDecisions?.map((item:any)=>({id:item.candidateId,disposition:item.terminalDisposition,error:item.errorMessage,reasons:item.editorialFailureReasons,claims:item.generationClaimIds,duration:item.estimatedDurationSeconds,payoff:item.payoffEvaluation})))}` : "");
    const output = result.output;
    assert.equal(output.version, 2);
    assert.equal(output.optimization.selectedHookIds.length, 2);
    const selectedHooks = output.optimization.hookCandidates.filter((hook: any) => output.optimization.selectedHookIds.includes(hook.id));
    assert.equal(selectedHooks.length, 2);
    assert.equal(new Set(selectedHooks.map((hook: any) => hook.text)).size, 2);
    assert.ok(selectedHooks.every((hook: any) => hook.eligible && hook.supportingClaimIds.length === 1));
    assert.ok(selectedHooks.every((hook: any) => hook.finalScore >= SCRIPT_GENERATION_CONFIG.minimumHookEditorialScore));
    assert.notEqual(selectedHooks[0].supportingClaimIds[0], selectedHooks[1].supportingClaimIds[0]);
    assert.ok(selectedHooks.every((hook: any) => ["claim-1", "claim-2", "claim-3", "claim-4", "claim-5"].includes(hook.supportingClaimIds[0])));
    assert.ok(selectedHooks.every((hook: any) => calculateHookScore(hook.text).finalScore === hook.finalScore));
    assert.ok(selectedHooks.every((hook: any) => claims.some((claim) => claim.text === hook.text)), "selected local proposals preserve the validated evidence wording");
  } finally { db.close(); }
});

test("ordinary gates reject duplicate claim coverage before grounding", async () => {
  const db = await fiveClaimDb();
  try {
    const claimById = new Map(claims.map((claim) => [claim.id, claim]));
    const result = await runScriptGenerationStage(db, "hook-proposal-job", {
      optimize: true,
      generateHook: async (input) => requestHookCandidate(input, async () => ({
        data: {
          modelId: `adversarial-${input.attempt}`,
          slot: input.hookSlot,
          text: input.hookSlot === "directly_grounded_fact"
            ? input.claims.find((claim:any)=>claim.claimId===input.authorizedHookClaimId)!.evidence.text
            : "Why does a damaged QR Code still scan?",
          supportingClaimIds: input.hookSlot === "directly_grounded_fact" ? [input.authorizedHookClaimId] : [],
        }, timings: null,
      }), "mocked-offline"),
      review: async () => ({ classification: "supported", reasoning: "Mocked grounding transport; orchestration only." }),
      generateScript: async (input) => {
        const selectedClaims = input.claims.filter((claim:any)=>!input.hookClaimIds.includes(claim.claimId));
        return {
          provider: "mock", model: "offline", generationTokensPerSecond: null,
          draft: {
            hook: { id: "selected-hook", text: input.hook.text, purpose: "hook", supportingClaimIds: input.hook.supportingClaimIds },
            body: selectedClaims.map((claim:any,index:number)=>({id:`fact-${index+1}`,text:claim.evidence.text,purpose:index===0?"explanation":"qualification",supportingClaimIds:[claim.claimId]})),
            closing: { id: "payoff", text: selectedClaims[0].evidence.text, purpose: "payoff", supportingClaimIds: [selectedClaims[0].claimId] },
          },
        };
      },
      generateEditorial: async () => ({ provider: "mock", model: "offline", generationTokensPerSecond: null, transition: "", closing: "" }),
      generateRestatement: async ({ claim }: any) => ({ text: claim.evidence.text }),
    });
    const failureDiagnostics = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY rowid DESC LIMIT 1").get("hook-proposal-job") as {payload_json:string}|undefined;
    assert.equal(result.status, "failed", result.status === "failed" ? "" : "A repetitive one-claim fixture must not be auto-accepted.");
    assert.match(result.error ?? "", /Insufficient grounded script candidates after hook eligibility/);
    const diagnostics = JSON.parse(failureDiagnostics!.payload_json);
    assert.equal(diagnostics.hookEligibilitySummary.eligible, 2);
    assert.ok(diagnostics.scriptDecisions.some((decision: any) => decision.terminalDisposition === "expansion_claim_coverage_failure" && /expansion_claim_coverage_failure.*duplicate=/u.test(decision.errorMessage ?? "")));
    const capturedDraft = diagnostics.failingDraft;
    assert.equal(capturedDraft.diagnosticSource, "parsed_model_output_with_application_bound_hook");
    assert.equal(capturedDraft.firstFailingGate, "expansion_claim_coverage_failure");
    const capturedDecision = diagnostics.scriptDecisions.find((decision: any) => decision.candidateId === capturedDraft.candidateId);
    const duplicateClaimIds = /duplicate=([^ ]+)/u.exec(capturedDecision?.errorMessage ?? "")?.[1]?.split(",").map((value:string)=>value.split("@")[0]) ?? [];
    assert.ok(duplicateClaimIds.length > 0, "the exact duplicated claim IDs must remain in the rejection diagnostic");
    const occurrences = capturedDraft.claimOccurrences.filter((item: any) => duplicateClaimIds.includes(item.claimId));
    assert.ok(occurrences.length > 0 && occurrences.every((item: any) => item.count > 1 && item.sectionIds.length === item.count), "failure diagnostics must map duplicate claims to their parsed model sections");
    assert.ok(diagnostics.sectionValidation.every((section: any) => section.source === "parsed_model_output_with_application_bound_hook"));
    assert.ok(capturedDraft.parsedModelSections.length > 0, "diagnostics retain the schema-parsed model sections separately from the authoritative-hook draft");
    assert.ok(capturedDraft.sections.filter((section: any) => section.supportingClaimIds.some((id: string) => duplicateClaimIds.includes(id))).every((section: any) => typeof section.text === "string" && section.text.length > 0));
    const rejectedCoverageDrafts = diagnostics.scriptDecisions.filter((decision: any) => decision.terminalDisposition === "expansion_claim_coverage_failure");
    assert.ok(rejectedCoverageDrafts.length > 0);
    assert.ok(rejectedCoverageDrafts.every((decision: any) => decision.diagnosticSource === "parsed_model_output_with_application_bound_hook" && /^[a-f0-9]{64}$/u.test(decision.diagnosticDraftSha256 ?? "") && decision.finalSections.length > 0 && decision.parsedModelSections.length > 0));
    assert.ok(rejectedCoverageDrafts.every((decision: any) => decision.claimOccurrences.some((item: any) => item.count > 1 && item.sectionIds.length > 1)));
    assert.ok(diagnostics.scriptDecisions.every((decision: any) => decision.groundingPassed !== true),"duplicate claim coverage does not count as a grounded script path");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE stage='script_approval'").get().n, 0);
  } finally { db.close(); }
});

test("fallback stylistic generation receives one claim and its evidence proposal, never the other four", async () => {
  const db = await fiveClaimDb();
  try {
    const modelRequests: any[] = [];
    let hookModelCalls = 0;
    const result = await runScriptGenerationStage(db, "hook-proposal-job", {
      optimize: true,
      editorialQualityGate: false,
      review: async () => ({ classification: "unsupported", reasoning: "Adversarial mocked verdict; reject all exact proposals." }),
      generateHook: async (input) => {
        hookModelCalls++;
        const value = await requestHookCandidate(input, async (payload) => {
          modelRequests.push(payload);
          const text = input.hookSlot === "directly_grounded_fact" ? "QR Codes always scan perfectly after damage." : "Why does a damaged QR Code still scan?";
          return { data: { modelId: `unsafe-${hookModelCalls}`, slot: input.hookSlot, text, supportingClaimIds: input.hookSlot === "directly_grounded_fact" ? [input.authorizedHookClaimId] : [] }, timings: null };
        }, "mocked-offline");
        return value;
      },
      generateScript: async () => { throw new Error("scripts must not start without two eligible hooks"); },
    });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /Insufficient eligible hooks/);
    assert.equal(modelRequests.length, 4);
    const payload = modelRequests.find((item) => item.user.includes("FACTUAL HOOK SCOPE"));
    assert.ok(payload);
    const claimIds = [...payload.user.matchAll(/CLAIM ID: ([^\n]+)/gu)].map((match: any) => match[1]);
    assert.equal(claimIds.length, 1);
    assert.match(payload.user, /FACTUAL HOOK SCOPE: This is a single-claim slot/s);
    assert.match(payload.user, /EVIDENCE-CONSTRAINED WORDING REFERENCE/s);
    const row = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY id DESC LIMIT 1").get("hook-proposal-job") as any;
    const diagnostic = JSON.parse(row.payload_json);
    assert.ok(diagnostic.hookCandidateDiagnostics.some((candidate: any) => candidate.disposition === "grounding_review_failed" || candidate.disposition === "embedded_outcome_without_support"));
    assert.equal(diagnostic.hookEligibilitySummary.eligible, 0);
    assert.equal(diagnostic.hookDecisionLedgerSummary.allCandidatesAccounted, true);
    assert.equal(diagnostic.hookDecisionLedgerSummary.structuralPartitionPassed, true);
    assert.equal(diagnostic.hookDecisionLedgerAccounting, null, "the legacy field remains reserved for invariant failures");
  } finally { db.close(); }
});

test("claim-faithful proposal can be rejected by a genuine negative grounding verdict", async () => {
  const db = await fiveClaimDb();
  try {
    let scriptCalls = 0;
    const result = await runScriptGenerationStage(db, "hook-proposal-job", {
      optimize: true,
      review: async () => ({ classification: "unsupported", reasoning: "Negative mocked grounding verdict." }),
      generateHook: async () => { throw new Error("proposal exhaustion should fail closed before adding unsupported output"); },
      generateScript: async () => { scriptCalls++; throw new Error("must not draft"); },
    });
    assert.equal(result.status, "failed");
    assert.equal(scriptCalls, 0);
    const row = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY id DESC LIMIT 1").get("hook-proposal-job") as any;
    const diagnostic = JSON.parse(row.payload_json);
    assert.equal(diagnostic.hookEligibilitySummary.eligible, 0);
    assert.ok(diagnostic.hookCandidateDiagnostics.slice(-2).every((candidate: any) => candidate.candidateSource === "evidence_constrained_proposal"));
    assert.ok(diagnostic.hookCandidateDiagnostics.every((candidate: any) => candidate.score === null));
    assert.equal(diagnostic.hookDecisionLedgerSummary.allCandidatesAccounted, true);
  } finally { db.close(); }
});

test("rhetorical and factual validation continue rejecting presuppositions and claim mixing", () => {
  const allowed = claims.map((claim) => ({ claimId: claim.id, evidence: { text: claim.text } }));
  const unsupported = [
    ["claim-1", "Why can QR Codes still work when damaged?"],
    ["claim-1", "A damaged QR Code still scans perfectly."],
    ["claim-1", "QR Codes always remain readable after damage."],
    ["claim-4", "QR Code error correction uses Reed-Solomon to guarantee recovery."],
    ["claim-5", "This 50% example means half the physical code can be damaged."],
    ["claim-5", "Every QR Code corrects 50% of its data."],
  ];
  for (const [claimId, text] of unsupported) {
    const review = new Map([[`bad:${claimId}`, { classification: "supported", reasoning: "adversarial mocked review" }]]);
    assert.throws(() => validateHookCandidate({ id: "bad", text, supportingClaimIds: [claimId] }, allowed, review, "directly_grounded_fact"), text);
  }
  assert.equal(hasUnsupportedTechnicalPercentageScope("In this example, the error correction rate for QR Code codewords can be considered as 50%.", [claims[4]!.text]), false);
  assert.equal(hasUnsupportedTechnicalPercentageScope("Every QR Code corrects 50% of its data.", [claims[4]!.text]), true);
  assert.equal(hasUnsupportedTechnicalPercentageScope("In this example, 50% of the physical symbol can be damaged.", [claims[4]!.text]), true);
  const numericDraft = {
    hook: { id: "hook", text: "A technical example.", purpose: "hook", supportingClaimIds: [] },
    body: [{ id: "body", text: "Every QR Code corrects 50% of its data.", purpose: "explanation", supportingClaimIds: ["claim-5"] }],
    closing: { id: "closing", text: "That is the point.", purpose: "closing", supportingClaimIds: [] },
  };
  assert.throws(() => validateScriptDraft(numericDraft, allowed, new Map()), /unsupported numeric scope/);
  assert.throws(() => validateHookCandidate({ id: "bad", text: "A damaged QR Code always scans.", supportingClaimIds: ["claim-1"] }, allowed, new Map([["bad:claim-1", { classification: "supported", reasoning: "mock" }]]), "directly_grounded_fact"));
  assert.doesNotThrow(() => validateHookCandidate({ id: "neutral", text: "What happens when part of a code changes?", supportingClaimIds: [] }, allowed, new Map(), "open_question"));
  assert.throws(() => validateHookCandidate({ id: "mix", text: "A combined assertion.", supportingClaimIds: ["claim-1", "claim-2"] }, allowed, new Map(), "directly_grounded_fact"), /exactly one supporting claim ID/);
});

test("style-only fallback prompt is single-claim scoped and does not use topic as factual evidence", () => {
  const request = buildHookGenerationRequest({
    topic: "Why QR codes can still work when part of the code is damaged",
    contentType: "short",
    claims: [{ claimId: "claim-3", groupId: "group-3", claimType: "factual", importance: 5, evidence: { text: claims[2]!.text } }],
    authorizedHookClaimId: "claim-3",
    hookLane: "grounded",
    hookSlot: "directly_grounded_fact",
    hookProposal: claims[2]!.text,
  });
  assert.match(request.user, /GLOBAL EDITORIAL CONTEXT \(single authorized proposition; broad topic title omitted\)/);
  assert.doesNotMatch(request.user, /Why QR codes can still work when part of the code is damaged/);
  assert.match(request.user, /FACTUAL HOOK SCOPE: This is a single-claim slot/);
  assert.match(request.user, /EVIDENCE-CONSTRAINED WORDING REFERENCE/);
  assert.equal((request.user.match(/CLAIM ID:/gu) ?? []).length, 1);
});
