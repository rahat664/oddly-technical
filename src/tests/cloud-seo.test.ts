import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {draftMetadata} from "../cloud/seo-agent.js";
function gateway(description="An educational explanation of technology."){return new CloudGateway([{name:"groq",generate:async()=>({title:"How technology works",description,hashtags:["#Tech","#tech"],tags:["Technology","technology"]})}],async()=>true);}
test("metadata deduplicates tags and appends supplied sources",async()=>{const r=await draftMetadata(gateway(),"Technology","Example narration",["https://www.w3.org/"]);assert.deepEqual(r.metadata.tags,["technology"]);assert.ok(r.metadata.description.includes("https://www.w3.org/"));assert.equal(r.publishAllowed,false);});
test("reject model supplied links and insecure sources",async()=>{await assert.rejects(draftMetadata(gateway("See https://example.com for more"),"Technology","Example narration",["https://www.w3.org/"]));await assert.rejects(draftMetadata(gateway(),"Technology","Example narration",["http://example.com"]));});
