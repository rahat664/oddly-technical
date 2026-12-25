import {test} from "node:test";
import assert from "node:assert/strict";
import {runtimeAdmission} from "../cloud/runtime-admission.js";
const id="00000000-0000-4000-8000-000000000001";
test("reject invalid identifiers and token estimates",()=>{
 assert.throws(()=>runtimeAdmission("invalid",id,2048));
 assert.throws(()=>runtimeAdmission(id,id,0));
});
test("deny unknown provider and insecure TLS",async()=>{
 const previous=process.env.PGSSLMODE;
 try {process.env.PGSSLMODE="require";
 const admit=runtimeAdmission(id,id,2048);
 assert.equal(await admit("unknown"),false);
 assert.equal(await admit("groq"),false);
 } finally {if(previous===undefined) delete process.env.PGSSLMODE; else process.env.PGSSLMODE=previous;}
});
