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

import {groqProvider} from "../cloud/providers.js";
test("Groq draft stages use closed schemas and redact 400 details",async t=>{
 const old=process.env.GROQ_API_KEY;
 t.after(()=>{if(old===undefined)delete process.env.GROQ_API_KEY;else process.env.GROQ_API_KEY=old;});
 process.env.GROQ_API_KEY="fixture";
 for(const kind of ["script","quality","visuals","metadata"] as const){
   const provider=groqProvider(async(_,init)=>{
     const body=JSON.parse(String(init?.body));
     assert.equal(body.reasoning_effort,"low");
     assert.equal(body.temperature,0);
     const fmt=body.response_format;
     assert.equal(fmt.type,"json_schema");
     assert.equal(fmt.json_schema.name,kind);
     assert.equal(fmt.json_schema.strict,true);
     assert.equal(fmt.json_schema.schema.additionalProperties,false);
     return Response.json({choices:[{message:{content:"{}"}}]});
   });
   await new CloudGateway([provider],async()=>true).generate("fixture",v=>v,kind);
 }
 for(const code of ["json_validate_failed","sensitive"]){
   const p=groqProvider(async()=>Response.json({error:{code,message:"private",failed_generation:"private"}},{status:400}));
   await assert.rejects(p.generate("fixture",AbortSignal.timeout(1000)),{message:"groq_400_"+(code==="sensitive"?"other":code)});
 }
});
