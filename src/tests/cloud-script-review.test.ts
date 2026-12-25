import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {independentReview} from "../cloud/independent-review.js";
import {draftScript} from "../cloud/script-writer.js";
test("same provider cannot perform independent review",async()=>{
 const p={name:"groq",generate:async()=>{assert.fail("unexpected request");}};
 await assert.rejects(independentReview(p,p,async()=>true,["claim"],[],[]));
});
test("draft requires explicit approval and never permits publication",async()=>{
 const g=new CloudGateway([{name:"groq",generate:async()=>({title:"Example technology video",segments:Array.from({length:3},()=>({narration:"Example ".repeat(35).trim(),claimIndices:[0]}))})}],async()=>true);
 await assert.rejects(draftScript(g,"Topic",["claim"],{approved:false,mode:"draft_only"}));
 const r=await draftScript(g,"Topic",["claim"],{approved:true,mode:"draft_only"});
 assert.equal(r.publishAllowed,false);
});
