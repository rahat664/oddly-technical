import { test } from "node:test";
import assert from "node:assert/strict";
import { ExecutionBudget } from "../cloud/execution-budget.js";
test("shared LLM cap includes fallback and concurrent attempts", async () => {
  const b = new ExecutionBudget(async () => true);
  const results = await Promise.all(Array.from({length:40}, (_,i)=>b.admit(i%2?"groq":"gemini")));
  assert.equal(results.filter(Boolean).length,25);
  assert.equal(b.snapshot().llm,25);
});
test("search cap independent and unknown provider denied", async () => {
  const b = new ExecutionBudget(async () => true);
  const results = await Promise.all(Array.from({length:20},()=>b.admit("tavily")));
  assert.equal(results.filter(Boolean).length,15);
  assert.equal(await b.admit("unknown"),false);
  assert.equal(await b.admit("groq"),true);
});
test("reservation failure denies transport and consumes attempt", async () => {
  const b = new ExecutionBudget(async () => {throw new Error("offline");});
  assert.equal(await b.admit("groq"),false);
  assert.equal(b.snapshot().llm,1);
});
