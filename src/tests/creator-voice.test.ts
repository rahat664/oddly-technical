import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Database from "better-sqlite3";
import { creatorVoiceProfilePath, evaluateCreatorVoiceText, loadCreatorVoiceProfile, parseCreatorVoiceProfile, creatorVoicePromptGuidance } from "../core/creator-voice.js";
import { scriptDiagnostics } from "../operator/api/queries.js";

test("repo-local creator voice profile loads without global skill paths", () => {
  const profile = loadCreatorVoiceProfile();
  assert.equal(profile.version, 1);
  assert.equal(profile.audience.description, "general tech-curious audience");
  assert.equal(profile.format.approximateDurationSeconds, 30);
  assert.ok(!creatorVoiceProfilePath().includes(".claude"));
  assert.match(creatorVoicePromptGuidance(profile), /Do not invent factual claims/);
});

test("creator voice profile is strict and validates required fields", () => {
  assert.throws(() => parseCreatorVoiceProfile({ version: 1 }), /invalid|Required/i);
  assert.throws(() => parseCreatorVoiceProfile({ version: 1, audience: { description: "x" }, style: { speakingStyle: "x", preferredPhrases: [], forbiddenPhrases: [] }, claims: { forbiddenClaims: [] }, format: { preferredFormat: "short", approximateDurationSeconds: 30, introPolicy: "none", ctaPolicy: "one_or_none" }, future: true }), /Unrecognized key|unknown/i);
});

test("creator voice evaluation reports forbidden phrases and CTA policy violations", () => {
  const profile = parseCreatorVoiceProfile({ version: 1, audience: { description: "x" }, style: { speakingStyle: "x", preferredPhrases: [], forbiddenPhrases: ["welcome back"] }, claims: { forbiddenClaims: ["guaranteed"] }, format: { preferredFormat: "short", approximateDurationSeconds: 30, introPolicy: "none", ctaPolicy: "one_or_none" } });
  const violations = evaluateCreatorVoiceText("Welcome back. This is guaranteed. Subscribe, follow, and like.", profile);
  assert.deepEqual(violations.map((x) => x.kind), ["forbidden_phrase", "forbidden_claim", "cta_policy"]);
});

test("normal operator script diagnostics evaluate the persisted narration with the loaded profile as advisory QA", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE stage_runs(id TEXT,attempt INTEGER,status TEXT,started_at TEXT,finished_at TEXT,output_json TEXT,job_id TEXT,stage TEXT)");
    const output = {
      version: 1,
      bindings: { researchValidationStageRunId: "validation", researchStageRunId: "research", researchRunId: "run", verificationRunId: "verification" },
      content: {
        contentType: "short", language: "en", targetDurationSeconds: 30,
        hook: { id: "hook", text: "Welcome back. Why does this work?", purpose: "hook", supportingClaimIds: [] },
        body: [{ id: "body", text: "The sourced fact is stated here.", purpose: "body", supportingClaimIds: [] }],
        closing: { id: "closing", text: "Subscribe, follow, and like.", purpose: "closing", supportingClaimIds: [] },
        fullNarration: "Welcome back. Why does this work? The sourced fact is stated here. Subscribe, follow, and like.", wordCount: 17,
      },
      grounding: { allowedClaimIds: [], usedClaimIds: [], unsupportedClaimIds: [], factualValidationPassed: true },
      generation: { provider: "fixture", model: "fixture", generationTokensPerSecond: null, attempt: 1 },
      generatedAt: new Date().toISOString(),
    };
    db.prepare("INSERT INTO stage_runs VALUES(?,?,?,?,?,?,?,?)").run("script-run", 1, "completed", "now", "now", JSON.stringify(output), "job", "script_generation");

    const result = scriptDiagnostics(db, "job") as any;
    assert.deepEqual(result.creatorVoiceProfile, { status: "loaded", version: 1 });
    assert.equal(result.attempts[0].diagnostics.creatorVoice.status, "evaluated");
    assert.equal(result.attempts[0].diagnostics.creatorVoice.disposition, "advisory_only_no_candidate_or_stage_rejection");
    assert.ok(result.attempts[0].diagnostics.creatorVoice.violations.some((x: any) => x.kind === "forbidden_phrase"));
    assert.ok(result.attempts[0].diagnostics.creatorVoice.violations.some((x: any) => x.kind === "cta_policy"));
  } finally {
    db.close();
  }
});

test("creative editorial and grounded-restatement request paths append the same bounded voice guidance", () => {
  const source = fs.readFileSync(new URL("../core/run-script-generation-stage.ts", import.meta.url), "utf8");
  const editorialStart = source.search(/const defaultGenerateEditorial\s*=/);
  const restatementStart = source.search(/const defaultGenerateRestatement\s*=/);
  const reviewStart = source.search(/const defaultReview\s*=/);
  assert.ok(editorialStart >= 0 && restatementStart > editorialStart && reviewStart > restatementStart);
  assert.match(source.slice(editorialStart, restatementStart), /creatorVoicePromptGuidance\(\)/);
  assert.match(source.slice(restatementStart, reviewStart), /creatorVoicePromptGuidance\(\)/);
  assert.doesNotMatch(source.slice(reviewStart, reviewStart + 1200), /creatorVoicePromptGuidance\(\)/);
});
