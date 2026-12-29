import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {planVisuals} from "../cloud/visual-agent.js";
import {groqVoiceEvaluation} from "../cloud/groq-voice.js";
test("visual plan maps every segment and remains review-only",async()=>{
 const g=new CloudGateway([{name:"groq",generate:async()=>({scenes:[2,0,1].map(segmentIndex=>({segmentIndex,kind:"diagram",caption:"Example",description:"Original diagram"}))})}],async()=>true);
 const r=await planVisuals(g,["One","Two","Three"]);assert.deepEqual(r.scenes.map(s=>s.segmentIndex),[0,1,2]);assert.equal(r.renderAllowed,false);
});
test("duplicate scene mapping denied",async()=>{
 const g=new CloudGateway([{name:"groq",generate:async()=>({scenes:[0,0,1].map(segmentIndex=>({segmentIndex,kind:"diagram",caption:"Example",description:"Original diagram"}))})}],async()=>true);
 await assert.rejects(planVisuals(g,["One","Two","Three"]));
});
test("TTS disabled by default",async()=>{
 const old=process.env.ODDLY_TTS_EVALUATION;delete process.env.ODDLY_TTS_EVALUATION;
 try{await assert.rejects(groqVoiceEvaluation(async()=>{assert.fail("network called");}).synthesize("Example",AbortSignal.timeout(1000)));}
 finally{if(old!==undefined)process.env.ODDLY_TTS_EVALUATION=old;}
});

test("only complete one-based visual permutations are normalized",async()=>{
 const plan=(indices:number[])=>planVisuals(new CloudGateway([{name:"groq",generate:async()=>({scenes:indices.map(segmentIndex=>({segmentIndex,kind:"diagram",caption:String(segmentIndex),description:"Example scene"}))})}],async()=>true),["a","b","c"]);
 assert.deepEqual((await plan([3,1,2])).scenes.map(s=>[s.segmentIndex,s.caption]),[[0,"1"],[1,"2"],[2,"3"]]);
 await assert.rejects(plan([0,1,3]));
 await assert.rejects(plan([1,1,3]));
});
