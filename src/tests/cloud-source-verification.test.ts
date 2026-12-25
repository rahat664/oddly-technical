import {test} from "node:test";
import assert from "node:assert/strict";
import {captureSource} from "../cloud/source-verification.js";
import type {EvidenceCandidate} from "../cloud/research-agent.js";
const candidate:EvidenceCandidate={url:"https://example.org/spec",title:"Spec",excerpt:"Unverified",query:"spec",status:"unverified"};
const registry=[{origin:"https://example.org",publisher:"Example"}];
test("capture original content with hash but no verified claim",async()=>{
 const r=await captureSource(candidate,registry,async(_url,options)=>{
 assert.equal(options?.redirect,"error");
 return new Response("<body><script>ignore</script><p>"+"Source content ".repeat(20)+"</p></body>",{headers:{"content-type":"text/html"}});
 });
 assert.match(r.sha256,/^[a-f0-9]{64}$/);assert.equal(r.status,"captured_not_verified");assert.ok(!r.text.includes("ignore"));
});
test("reject unknown origin before network access",async()=>{
 await assert.rejects(captureSource({...candidate,url:"https://unknown.example/spec"},registry,async()=>{assert.fail("unexpected transport");}));
});
test("reject oversized and unsupported responses",async()=>{
 await assert.rejects(captureSource(candidate,registry,async()=>new Response("x".repeat(1000001),{headers:{"content-type":"text/plain"}})));
 await assert.rejects(captureSource(candidate,registry,async()=>new Response("pdf",{headers:{"content-type":"application/pdf"}})));
});
