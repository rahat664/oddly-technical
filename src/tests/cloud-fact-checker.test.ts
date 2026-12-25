import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {reviewClaims} from "../cloud/fact-checker.js";
import type {EvidenceCandidate} from "../cloud/research-agent.js";
const plan={topic:"QR codes",angle:"Explain error correction",researchQueries:["QR specification","QR error correction"],claimsToVerify:["QR codes support error correction"],audience:"Technology viewers"};
const evidence:EvidenceCandidate[]=["https://example.com/a","https://example.org/b"].map(url=>({url,title:"Source",excerpt:"Error correction",query:"QR",status:"unverified"}));
function gateway(indices:number[]){return new CloudGateway([{name:"groq",generate:async()=>({reviews:[{claimIndex:0,verdict:"supported_candidate",sourceIndices:indices,rationale:"Candidate support"}]})}],async()=>true);}
test("candidate support never authorizes script",async()=>{
 const r=await reviewClaims(gateway([0,1]),plan,evidence);assert.equal(r.scriptAllowed,false);
});
test("reject fabricated references and repeated source",async()=>{
 await assert.rejects(reviewClaims(gateway([0,9]),plan,evidence));
 await assert.rejects(reviewClaims(gateway([0,0]),plan,evidence));
});
