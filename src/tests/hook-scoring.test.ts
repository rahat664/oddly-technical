import test from "node:test";
import assert from "node:assert/strict";
import { analyzeHook } from "../core/hook-scoring.js";

test("hook scoring is deterministic and uses the documented aggregation", () => {
  const text = "You've probably seen a QR code that's partially damaged, yet it still works. Why?";
  const a = analyzeHook(text);
  const b = analyzeHook(text);
  assert.deepEqual(a, b);
  assert.equal(a.version, 1);
  assert.ok(a.formulaId);
  assert.ok(Object.values(a.properties).every((value) => value >= 0 && value <= 100));
  const values = Object.values(a.properties);
  const expected = Math.max(0, Math.min(100, Math.round(0.6 * (values.reduce((x, y) => x + y, 0) / values.length) + 0.4 * Math.min(...values))));
  assert.equal(a.score, expected);
  assert.equal(a.weakestProperty, Object.entries(a.properties).sort((x, y) => x[1] - y[1])[0]![0]);
});

test("hook scoring responds to specificity, audience address, curiosity, stakes, and brevity", () => {
  const concrete = analyzeHook("You lose 7% before you notice: why does this QR code still work?");
  const vague = analyzeHook("Hey guys, this is an amazing and incredible video about something really interesting that you should definitely watch because there is so much to say about it today, basically.");
  assert.ok(concrete.properties.specificity > vague.properties.specificity);
  assert.ok(concrete.properties.audienceAddress > vague.properties.audienceAddress);
  assert.ok(concrete.properties.curiosity > vague.properties.curiosity);
  assert.ok(concrete.properties.stakes > vague.properties.stakes);
  assert.ok(concrete.properties.brevity > vague.properties.brevity);
});

test("empty hooks are safe and advisory", () => {
  const result = analyzeHook("   ");
  assert.equal(result.score, 0);
  assert.equal(result.formulaId, null);
  assert.ok(result.warnings.length > 0);
  assert.equal("approved" in result, false);
  assert.equal("rejected" in result, false);
});

test("punctuation and casing do not introduce side effects", () => {
  const result = analyzeHook("WHY DOES THIS WORK?!");
  assert.ok(result.score >= 0 && result.score <= 100);
  assert.ok(result.properties.curiosity > 0);
});
