import {test} from "node:test";
import assert from "node:assert/strict";
import {runCheckpointedResearch} from "../cloud/runtime-orchestrator.js";
test("approved evidence executes all draft agents and persists hash-bound draft",async()=>{
 const hash="a".repeat(64);
 const narration="Networks exchange data between connected devices. This example illustrates the basic concept of communication between computers. Consider two devices exchanging information over a network in a simple demonstration. The example focuses on the exchange of data.";
 const responses=[{title:"Computer networks explained",segments:Array.from({length:3},()=>({narration,claimIndices:[0]}))},{reviews:Array.from({length:3},(_,segmentIndex)=>({segmentIndex,verdict:"consistent",reason:"Fixture review"}))},{scenes:Array.from({length:3},(_,segmentIndex)=>({segmentIndex,kind:"diagram",caption:"Network",description:"Connected devices"}))},{title:"Computer networks explained",description:"An introduction to computer networks.",hashtags:["#Networks"],tags:["networks"]}];
 let calls=0,paused=0;const saved:unknown[]=[];
 const p={name:"groq",generate:async()=>responses[calls++]};
 const state={read:async()=>[{stage:"evidence" as const,hash,approved:true,payload:{stage:"human_evidence_review",plan:{topic:"Computer networks",claimsToVerify:["Networks exchange data"]},sources:[{url:"https://www.w3.org/"},{url:"https://www.ietf.org/"}],review:{agreed:true}}}],renew:async()=>{},save:async(s:string,payload:unknown)=>{assert.equal(s,"draft");saved.push(payload);return "b".repeat(64);},pause:async()=>{paused++;}};
 const result=await runCheckpointedResearch(state,{brief:"Technology",primary:p,secondary:{...p,name:"gemini"},admit:async()=>true,transport:async()=>{assert.fail("unexpected network");}});
 assert.equal(calls,4);assert.equal(paused,1);assert.equal(saved.length,1);assert.equal((saved[0] as {evidenceHash:string}).evidenceHash,hash);assert.equal(result.stage,"approval_hold");assert.equal(result.publishAllowed,false);
});

import {qualifyStage} from "../cloud/qualification.js";
test("qualification refuses missing free-only confirmation, publishing and missing secure DB",async t=>{
 const old=process.env;
 t.after(()=>{process.env=old;});
 process.env={ODDLY_JOB:"12345678-1234-4321-8123-123456789012",ODDLY_OWNER:"12345678-1234-4321-8123-123456789013",ODDLY_STAGE:"evidence"};
 await assert.rejects(qualifyStage(),/ODDLY_QUALIFICATION/);
 process.env.ODDLY_QUALIFICATION="free-only";
 process.env.ODDLY_STAGE="publish";
 await assert.rejects(qualifyStage(),/ODDLY_STAGE/);
 process.env.ODDLY_STAGE="evidence";
 await assert.rejects(qualifyStage(),/secure_db_required/);
});

test("failed review and visual requests resume without paying for finished stages again",async()=>{
 const hash="a".repeat(64);
 const narration="Networks exchange data between connected devices. This example illustrates the basic concept of communication between computers. Consider two devices exchanging information over a network in a simple demonstration. The example focuses on the exchange of data.";
 const responses=[{title:"Computer networks explained",segments:Array.from({length:3},()=>({narration,claimIndices:[0]}))},{reviews:Array.from({length:3},(_,segmentIndex)=>({segmentIndex,verdict:"consistent",reason:"Fixture review"}))},{scenes:Array.from({length:3},(_,segmentIndex)=>({segmentIndex,kind:"diagram",caption:"Network",description:"Connected devices"}))},{title:"Computer networks explained",description:"An introduction to computer networks.",hashtags:["#Networks"],tags:["networks"]}];
 let calls=0,paused=0;const saved:unknown[]=[];
 const p={name:"groq",generate:async()=>responses[calls++]};
 const state={read:async()=>[{stage:"evidence" as const,hash,approved:true,payload:{stage:"human_evidence_review",plan:{topic:"Computer networks",claimsToVerify:["Networks exchange data"]},sources:[{url:"https://www.w3.org/"},{url:"https://www.ietf.org/"}],review:{agreed:true}}}],renew:async()=>{},save:async(s:string,payload:unknown)=>{assert.equal(s,"draft");saved.push(payload);return "b".repeat(64);},pause:async()=>{paused++;}};

 const cache=new Map<string,unknown>();
 const persisted={...state,async draftPart<T>(h:string,k:string,produce:()=>Promise<T>){
   assert.equal(h,hash);
   if(!cache.has(k))cache.set(k,await produce());
   return cache.get(k) as T;
 }};
 const attempts=[responses[0],null,responses[1],null,responses[2],responses[3]];
 const run=()=>runCheckpointedResearch(persisted,{brief:"Technology",primary:{name:"groq",generate:async()=>attempts[calls++]},secondary:{name:"cloudflare",generate:async()=>assert.fail()},admit:async()=>true,transport:async()=>assert.fail()});
 await assert.rejects(run(),/cloud_providers_unavailable/);
 assert.deepEqual([...cache.keys()],["script"]);
 await assert.rejects(run(),/cloud_providers_unavailable/);
 assert.deepEqual([...cache.keys()],["script","review"]);
 assert.equal((await run()).stage,"approval_hold");
 assert.equal(calls,6);
 assert.equal(saved.length,1);
});

import {assertSpokenNarration} from "../cloud/script-writer.js";
test("spoken text excludes citation markers and fits the full video budget",()=>{
 assert.throws(()=>assertSpokenNarration([{narration:"DNS [0]"}]),/spoken_citation/);
 assert.throws(()=>assertSpokenNarration([{narration:"Test [1, 2]"}]),/spoken_citation/);
 assert.throws(()=>assertSpokenNarration([{narration:"a".repeat(500)},{narration:"b".repeat(500)}]),/voice_length/);
 assert.doesNotThrow(()=>assertSpokenNarration([{narration:"a".repeat(1000)}]));
});
