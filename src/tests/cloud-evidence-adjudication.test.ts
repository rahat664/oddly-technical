import {test} from "node:test";
import assert from "node:assert/strict";
import {approvedRegistry} from "../cloud/trusted-publishers.js";
import {adjudicateEvidence} from "../cloud/evidence-adjudication.js";
import {CloudGateway} from "../cloud/gateway.js";
import type {SourceCapture} from "../cloud/source-verification.js";
const registry=approvedRegistry(["https://www.nist.gov","https://www.w3.org","https://csrc.nist.gov"]);
const quote="Example source quotation for testing.";
const sources:SourceCapture[]=registry.map(p=>({url:p.origin+"/example",publisher:p.publisher,sha256:"a".repeat(64),text:quote,capturedAt:"2026-01-01T00:00:00Z",status:"captured_not_verified"}));
function gateway(indices:number[],q=quote){return new CloudGateway([{name:"groq",generate:async()=>({reviews:[{claimIndex:0,verdict:"candidate_supported",citations:indices.map(sourceIndex=>({sourceIndex,quote:q}))}]})}],async()=>true);}
test("registry defaults to no approved sources and rejects unknown origins",()=>{
 assert.deepEqual(approvedRegistry([]),[]);assert.throws(()=>approvedRegistry(["https://unknown.example"]));
});
test("exact quotes from distinct publishers remain candidate only",async()=>{
 const r=await adjudicateEvidence(gateway([0,1]),["Example claim"],sources,registry);
 assert.equal(r.scriptAllowed,false);
});
test("reject fabricated quotes and same publisher citations",async()=>{
 await assert.rejects(adjudicateEvidence(gateway([0,1],"Fabricated quotation not in source."),["Example claim"],sources,registry));
 await assert.rejects(adjudicateEvidence(gateway([0,2]),["Example claim"],sources,registry));
});
