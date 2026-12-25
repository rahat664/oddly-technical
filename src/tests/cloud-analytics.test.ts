import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {summarizeAnalytics,directorFeedback} from "../cloud/analytics-agent.js";
const rows=Array.from({length:5},(_,i)=>({videoId:"abcdefghij"+i,topic:"Topic "+i,views:100,watchMinutes:50,averageViewPercentage:80,subscribersGained:2,subscribersLost:1}));
test("aggregate metrics and reject duplicates",()=>{const r=summarizeAnalytics(rows);assert.equal(r.views,500);assert.equal(r.netSubscribers,5);assert.equal(r.sufficientSample,true);assert.throws(()=>summarizeAnalytics([rows[0],rows[0]]));});
test("small sample never calls provider",async()=>{const g=new CloudGateway([{name:"groq",generate:async()=>{assert.fail("unexpected request");}}],async()=>true);assert.equal((await directorFeedback(g,rows.slice(0,2))).status,"insufficient_sample");});
test("feedback references must exist and cannot schedule",async()=>{const g=(i:number)=>new CloudGateway([{name:"groq",generate:async()=>({recommendations:[{topic:"Explain technology",reason:"Historical sample",evidenceIndices:[i]}]})}],async()=>true);assert.equal((await directorFeedback(g(0),rows)).automaticScheduleAllowed,false);await assert.rejects(directorFeedback(g(9),rows));});
