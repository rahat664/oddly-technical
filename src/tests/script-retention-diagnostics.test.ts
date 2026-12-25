import test from "node:test";
import assert from "node:assert/strict";
import { analyzeScriptRetention } from "../core/script-retention-diagnostics.js";
import { loadCreatorVoiceProfile } from "../core/creator-voice.js";

const script = (hook: string, body: string[] = ["The evidence gives us the key detail."], closing = "That means the promised answer is now clear.") => ({ hook: { text: hook }, body: body.map((text) => ({ text })), closing: { text: closing } });

test("retention diagnostics warn on generic intros and missing payoff", () => {
  const result = analyzeScriptRetention(script("Welcome back, today we explore this topic.", ["A detail appears."] , ""), loadCreatorVoiceProfile());
  assert.equal(result.genericIntroDetected, true);
  assert.equal(result.payoffEvidencePresent, false);
  assert.ok(result.warnings.some((x) => /generic intro/i.test(x)));
});

test("direct hook, CTA count, and empty closing remain non-blocking", () => {
  const result = analyzeScriptRetention(script("Why does this QR code still work?", ["Here is the evidence. Subscribe and follow."], ""), loadCreatorVoiceProfile());
  assert.equal(result.genericIntroDetected, false);
  assert.equal(result.ctaCount, 2);
  assert.equal(result.promiseConfirmed, true);
  assert.ok(result.warnings.length >= 1);
});

test("current QR-style canonical script produces diagnostics without rejection", () => {
  const result = analyzeScriptRetention(script("A QR code can look damaged. Why does it still work?", ["The visible pattern changes, but the approved evidence remains the source of truth."], "That means the question has a clear payoff."), loadCreatorVoiceProfile());
  assert.equal(result.version, 1);
  assert.equal(result.beatCount, 3);
  assert.ok(result.estimatedWordCount > 0);
  assert.equal(typeof result.promiseConfirmed, "boolean");
});
