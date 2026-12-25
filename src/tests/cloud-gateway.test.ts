import { test } from "node:test";
import assert from "node:assert/strict";
import { CloudGateway } from "../cloud/gateway.js";

test("denied admission prevents provider transport", async () => {
  let calls=0;
  const gateway=new CloudGateway([{name:"groq",async generate(){calls++;return {};}}],async()=>false);
  await assert.rejects(gateway.generate("test",x=>x),/cloud_providers_unavailable/);
  assert.equal(calls,0);
});
test("fallback reserves admission and validates output", async () => {
  const admissions:string[]=[];
  const gateway=new CloudGateway([
    {name:"groq",async generate(){return null;}},
    {name:"gemini",async generate(){return {ok:true};}}
  ],async name=>{admissions.push(name);return true;});
  const result=await gateway.generate("test",value=>{
    if (!value || typeof value!=="object" || !("ok" in value)) throw new Error("invalid");
    return value;
  });
  assert.deepEqual(result,{ok:true});
  assert.deepEqual(admissions,["groq","gemini"]);
});
test("provider errors are not exposed",async()=>{
  const gateway=new CloudGateway([{name:"groq",async generate(){throw new Error("private response");}}],async()=>true);
  await assert.rejects(gateway.generate("test",x=>x),{message:"cloud_providers_unavailable"});
});
