import {test} from "node:test";
import assert from "node:assert/strict";
import {discoverEvidence} from "../cloud/research-agent.js";
const plan={topic:"QR codes",angle:"Explain QR code error correction",researchQueries:["QR specification","QR error correction"],claimsToVerify:["QR codes support error correction"],audience:"Technology viewers"};
test("research deduplicates sources and marks all unverified",async()=>{
 const old=process.env.TAVILY_API_KEY;process.env.TAVILY_API_KEY="mock";
 try {
 let calls=0;
 const transport:typeof fetch=async()=>{calls++;return new Response(JSON.stringify({results:[{url:"https://example.com/spec#section",title:"Spec",content:"Excerpt"},{url:"http://example.com/unsafe",title:"Unsafe",content:"Excerpt"}]}));};
 const result=await discoverEvidence(plan,async()=>true,transport);
 assert.equal(calls,2);assert.equal(result.length,1);assert.equal(result[0]?.status,"unverified");
 }finally{if(old===undefined)delete process.env.TAVILY_API_KEY;else process.env.TAVILY_API_KEY=old;}
});
test("research never sends transport when admission denied",async()=>{
 await assert.rejects(discoverEvidence(plan,async()=>false,async()=>{assert.fail("transport called");}));
});
