import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {runResearchPipeline,runDraftFixture} from "../cloud/orchestrator.js";
test("same provider rejected before any requests",async()=>{
 const p={name:"groq",generate:async()=>{assert.fail("unexpected request");}};
 await assert.rejects(runResearchPipeline({brief:"Technology",primary:p,secondary:p,admit:async()=>true,transport:async()=>{assert.fail("unexpected network");}}),/independent_provider_required/);
});
test("research with no evidence holds before independent review",async()=>{
 const old=process.env.TAVILY_API_KEY;process.env.TAVILY_API_KEY="fixture";
 try{
 const p={name:"groq",generate:async()=>({topic:"Computer networks",angle:"Explain how networks work",researchQueries:["network protocols","network architecture"],claimsToVerify:["Networks exchange data"],audience:"Beginners"})};
 const r=await runResearchPipeline({brief:"Technology",primary:p,secondary:{...p,name:"gemini"},admit:async()=>true,transport:async()=>new Response(JSON.stringify({results:[]}),{status:200})});
 assert.equal(r.stage,"evidence_hold");assert.equal(r.publishAllowed,false);
 }finally{if(old===undefined)delete process.env.TAVILY_API_KEY;else process.env.TAVILY_API_KEY=old;}
});
test("draft fixture disabled by default",async()=>{
 const old=process.env.ODDLY_SYNTHETIC_FIXTURE;delete process.env.ODDLY_SYNTHETIC_FIXTURE;
 try{await assert.rejects(runDraftFixture(new CloudGateway([],async()=>false),"Topic",["Claim"],["https://www.w3.org/"],{approved:true,mode:"draft_only"}),/fixture_only/);}
 finally{if(old!==undefined)process.env.ODDLY_SYNTHETIC_FIXTURE=old;}
});
