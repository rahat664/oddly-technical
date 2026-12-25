import assert from "node:assert/strict";
import test from "node:test";
import { getRenderDiagnostic, sanitizeRenderDiagnostic } from "../operator/web/render-diagnostics.js";

test("render diagnostics redact credential-shaped message and query values",()=>{
 const raw="Render failed for https://127.0.0.1/path?access_token=secret-value&view=detail Authorization: Bearer abc.def Cookie: sid=private X-CSRF-Token: csrf-secret";
 const safe=sanitizeRenderDiagnostic(raw);
 assert.doesNotMatch(safe,/secret-value|abc\.def|private|csrf-secret/u);
 assert.match(safe,/access_token=\[redacted\]/u);assert.match(safe,/Authorization: \[redacted\]/u);assert.match(safe,/Cookie: \[redacted\]/u);
});

test("render diagnostic captures bounded JS and React stacks with a fallback",()=>{
 const error=new TypeError("Cannot read properties of undefined (reading 'state')");error.stack=`TypeError: ${error.message}\n    at RefreshCard (App.tsx:1:2)`;
 const diagnostic=getRenderDiagnostic(error,"\n    at ResearchSourceRefreshCard\n    at ResearchClaimReviewContent");
 assert.equal(diagnostic.name,"TypeError");assert.match(diagnostic.message,/reading 'state'/u);
 assert.match(diagnostic.javascriptStack,/App\.tsx/u);assert.match(diagnostic.reactComponentStack,/ResearchSourceRefreshCard/u);
 assert.equal(getRenderDiagnostic(error,null).reactComponentStack,"React component stack unavailable.");
 assert.ok(diagnostic.javascriptStack.length<=4000);
});
