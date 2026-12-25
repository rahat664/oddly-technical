import test from "node:test";
import assert from "node:assert/strict";
import { serializeScriptGenerationError } from "../core/script-generation-error-diagnostics.js";

test("script exception diagnostics retain actionable stack and cause while redacting credentials", () => {
  const cause = new Error("bad field; api_key=child-secret");
  const error = new TypeError("Cannot read properties of undefined (reading 'toLowerCase'); Bearer parent-secret", { cause });
  const diagnostic = serializeScriptGenerationError(error);

  assert.equal(diagnostic.category, "unexpected_programming_error");
  assert.equal(diagnostic.errorName, "TypeError");
  assert.match(diagnostic.safeMessage, /Bearer \[REDACTED\]/u);
  assert.doesNotMatch(diagnostic.safeMessage, /parent-secret/u);
  assert.equal(diagnostic.causeChain.length, 1);
  assert.match(diagnostic.causeChain[0]!.safeMessage, /api_key=\[REDACTED\]/u);
  assert.doesNotMatch(diagnostic.causeChain[0]!.safeMessage, /child-secret/u);
  assert.ok(diagnostic.stackFrames.length > 0);
  assert.ok(diagnostic.callSite);
});

test("budget exhaustion is classified distinctly without exposing provider response bodies", () => {
  const error = new Error("script_generation_http_attempt_budget_exhausted access_token=hidden");
  const diagnostic = serializeScriptGenerationError(error);
  assert.equal(diagnostic.category, "provider_budget_exhausted");
  assert.doesNotMatch(diagnostic.safeMessage, /hidden/u);
});

test("diagnostic serialization is fail-safe for hostile error objects and circular causes", () => {
  const hostile = new Proxy({}, {
    getPrototypeOf() { throw new Error("prototype must not escape"); },
    get() { throw new Error("getter must not escape"); },
    has() { throw new Error("has trap must not escape"); },
  });
  assert.doesNotThrow(() => serializeScriptGenerationError(hostile));
  const fallback = serializeScriptGenerationError(hostile);
  assert.equal(fallback.serializationFallback, true);
  assert.equal(fallback.errorName, "DiagnosticSerializationError");

  const first = new Error("first");
  const second = new Error("second");
  Object.defineProperty(first, "cause", { value: second });
  Object.defineProperty(second, "cause", { value: first });
  const cyclic = serializeScriptGenerationError(first);
  assert.equal(cyclic.serializationFallback, false);
  assert.equal(cyclic.causeChain.length, 2);
});

test("diagnostic redacts authorization and private-key material and bounds messages", () => {
  const error = new Error(`authorization=top-secret private_key=private-secret ${"x".repeat(900)}`);
  const diagnostic = serializeScriptGenerationError(error);
  assert.doesNotMatch(diagnostic.safeMessage, /top-secret|private-secret/u);
  assert.ok(diagnostic.safeMessage.length <= 700);
  const pem = new Error("-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----");
  assert.doesNotMatch(serializeScriptGenerationError(pem).safeMessage, /private-material/u);
});
