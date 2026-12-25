import test from "node:test";
import assert from "node:assert/strict";
import { AnyScriptGenerationOutputSchema } from "../core/script-generation-output.js";

test("historical script generation output remains valid without additive diagnostics", () => {
  const value = { version: 1, bindings: { researchValidationStageRunId: "rv", researchStageRunId: "r", researchRunId: "rr", verificationRunId: "v" }, content: { contentType: "short", language: "en", targetDurationSeconds: 30, hook: { id: "h", text: "Why?", purpose: "hook", supportingClaimIds: [] }, body: [{ id: "b", text: "Evidence.", purpose: "body", supportingClaimIds: ["c"] }], closing: { id: "c", text: "The answer.", purpose: "closing", supportingClaimIds: [] }, fullNarration: "Why? Evidence. The answer.", wordCount: 5 }, grounding: { allowedClaimIds: ["c"], usedClaimIds: ["c"], unsupportedClaimIds: [], factualValidationPassed: true }, generation: { provider: "test", model: "test", generationTokensPerSecond: null, attempt: 1 }, generatedAt: "2026-01-01T00:00:00.000Z" };
  const parsed = AnyScriptGenerationOutputSchema.parse(value);
  assert.equal(parsed.version, 1);
});
