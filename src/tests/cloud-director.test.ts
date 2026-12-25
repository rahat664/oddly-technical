import {test} from "node:test";
import assert from "node:assert/strict";
import {CloudGateway} from "../cloud/gateway.js";
import {planShort} from "../cloud/director.js";
const valid={topic:"How QR codes work",angle:"Explain how error correction helps scanning",researchQueries:["QR code specification","QR error correction"],claimsToVerify:["QR codes support error correction"],audience:"Curious technology viewers"};
test("director accepts structured plan",async()=>{
 const g=new CloudGateway([{name:"groq",generate:async()=>valid}],async()=>true);
 assert.deepEqual(await planShort(g,"QR codes"),valid);
});
test("director rejects invalid plan and empty brief",async()=>{
 const g=new CloudGateway([{name:"groq",generate:async()=>({...valid,researchQueries:[]})}],async()=>true);
 await assert.rejects(planShort(g,"QR codes"));
 await assert.rejects(planShort(g," "));
});
