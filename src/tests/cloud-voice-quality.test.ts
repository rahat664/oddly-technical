import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {reviewScript} from "../cloud/script-quality.js";
import {generateVoice} from "../cloud/voice-agent.js";
test("unsupported segment holds script and voice remains locked",async()=>{
 const g=new CloudGateway([{name:"groq",generate:async()=>({reviews:[0,1,2].map(segmentIndex=>({segmentIndex,verdict:segmentIndex===1?"unsupported":"consistent",reason:"Review"}))})}],async()=>true);
 const r=await reviewScript(g,Array.from({length:3},()=>({narration:"Example",claimIndices:[0]})),["Example claim"]);
 assert.equal(r.candidatePassed,false);assert.equal(r.voiceAllowed,false);
});
test("unqualified provider or denied quota cannot synthesize",async()=>{
 const p={name:"mock",synthesize:async()=>{assert.fail("unexpected synthesis");}};
 await assert.rejects(generateVoice(p,"Example",async()=>true,{draftApproved:true,freeTierQualified:false}));
 await assert.rejects(generateVoice(p,"Example",async()=>false,{draftApproved:true,freeTierQualified:true}));
});
test("invalid audio is rejected",async()=>{
 await assert.rejects(generateVoice({name:"mock",synthesize:async()=>Buffer.from("bad") },"Example",async()=>true,{draftApproved:true,freeTierQualified:true}));
});
