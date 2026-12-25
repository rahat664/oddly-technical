import test from "node:test";
import assert from "node:assert/strict";
import { runAuthorizedTargetedEvidenceExpansion, TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS, TARGETED_EVIDENCE_EXPANSION_HTTP_LIMIT } from "../core/phase-4c4h-evidence-expansion-runner.js";
import { normalizeResearchExtractionFocus } from "../core/extract-research-claims.js";

test("targeted evidence recovery uses a bounded DENSO-only extraction focus and a 24-attempt ceiling",()=>{
    assert.ok(TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS.length<=300);
    assert.match(TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS,/four correction levels/u);
    assert.match(TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS,/Do not infer physical-damage tolerance/u);
    assert.equal(TARGETED_EVIDENCE_EXPANSION_HTTP_LIMIT,24);
    assert.equal(normalizeResearchExtractionFocus(TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS),TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS);
});

test("shared extraction focus validator accepts exactly 300 JS code units and rejects 301",()=>{
    const valid="x".repeat(300);
    assert.equal(normalizeResearchExtractionFocus(valid),valid);
    assert.throws(()=>normalizeResearchExtractionFocus("x".repeat(301)),/at most 300 characters/u);
});

test("overlong focus is rejected before database, lock, stage-run, or provider boundaries",async()=>{
    let opened=0,locked=0,began=0,transport=0;
    const binding={phaseId:"4C.4H",attemptId:"x",jobId:"x",stageRunId:"x",databasePath:"x",artifactRoot:"x",ledgerPath:"x"};
    await assert.rejects(runAuthorizedTargetedEvidenceExpansion(binding as any,{
        focus:"x".repeat(301),
        openReadOnly:()=>{opened++;throw new Error("must not open DB");},
        openWritable:()=>{opened++;throw new Error("must not open DB");},
        lock:async(_root,action)=>{locked++;return action({pid:1,startedAt:"2026-01-01T00:00:00.000Z"});},
        begin:()=>{began++;throw new Error("must not create stage");},
        withBudget:async(_binding,action)=>{transport++;throw new Error("must not enter provider budget");},
    }),/at most 300 characters/u);
    assert.deepEqual({opened,locked,began,transport},{opened:0,locked:0,began:0,transport:0});
});
