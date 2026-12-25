import {test} from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {createQuotaAdmission} from "../cloud/quota.js";
test("quota persists across admission instances and rejects unknown providers",async()=>{
 const db=new Database(":memory:");
 try {
 const rules=[{provider:"groq",period:"day",limit:2}] as const;
 const clock=()=>new Date("2026-12-25T00:00:00Z");
 const first=createQuotaAdmission(db,rules,clock);
 assert.equal(await first("groq"),true);
 const second=createQuotaAdmission(db,rules,clock);
 assert.equal(await second("groq"),true);
 assert.equal(await second("groq"),false);
 assert.equal(await second("unknown"),false);
 const next=createQuotaAdmission(db,rules,()=>new Date("2026-12-26T00:00:00Z"));
 assert.equal(await next("groq"),true);
 }finally{db.close();}
});
test("monthly quota resets only in a new UTC month",async()=>{
 const db=new Database(":memory:");
 try{
 const rules=[{provider:"tavily",period:"month",limit:1}] as const;
 assert.equal(await createQuotaAdmission(db,rules,()=>new Date("2026-12-01"))("tavily"),true);
 assert.equal(await createQuotaAdmission(db,rules,()=>new Date("2026-12-31"))("tavily"),false);
 assert.equal(await createQuotaAdmission(db,rules,()=>new Date("2027-01-01"))("tavily"),true);
 }finally{db.close();}
});
