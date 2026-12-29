import {test} from "node:test";
import assert from "node:assert/strict";
import {approvedRegistry} from "../cloud/trusted-publishers.js";
import {adjudicateEvidence} from "../cloud/evidence-adjudication.js";
import {CloudGateway} from "../cloud/gateway.js";
import type {SourceCapture} from "../cloud/source-verification.js";
const registry=approvedRegistry(["https://www.nist.gov","https://www.w3.org","https://csrc.nist.gov"]);
const quote="Example source quotation for testing.";
const sources:SourceCapture[]=registry.map(p=>({url:p.origin+"/example",publisher:p.publisher,sha256:"a".repeat(64),text:quote,capturedAt:"2026-01-01T00:00:00Z",status:"captured_not_verified"}));
function gateway(indices:number[],q=quote){return new CloudGateway([{name:"groq",generate:async()=>({reviews:[{claimIndex:0,verdict:"candidate_supported",citations:indices.map(sourceIndex=>({sourceIndex,quote:q}))}]})}],async()=>true);}
test("registry defaults to no approved sources and rejects unknown origins",()=>{
 assert.deepEqual(approvedRegistry([]),[]);assert.throws(()=>approvedRegistry(["https://unknown.example"]));
});
test("exact quotes from distinct publishers remain candidate only",async()=>{
 const r=await adjudicateEvidence(gateway([0,2]),["Example claim"],sources,registry);
 assert.equal(r.scriptAllowed,false);
});
test("reject fabricated quotes and same publisher citations",async()=>{
 await assert.rejects(adjudicateEvidence(gateway([0,1],"Fabricated quotation not in source."),["Example claim"],sources,registry));
 await assert.rejects(adjudicateEvidence(gateway([0,1]),["Example claim"],sources,registry));
});

import {independentReview} from "../cloud/independent-review.js";
import {cloudflareReviewer} from "../cloud/providers.js";
import {approvedVoice} from "../cloud/unreal-voice.js";
test("Cloudflare independently reviews two publishers and fails closed",async t=>{
 const old=process.env;
 t.after(()=>{process.env=old;});
 process.env={...old,ODDLY_CF_REVIEW:"enabled",CLOUDFLARE_ACCOUNT_ID:"a".repeat(32),CLOUDFLARE_API_TOKEN:"fixture"};
 const value={reviews:[{claimIndex:0,verdict:"candidate_supported",citations:[0,2].map(sourceIndex=>({sourceIndex,quote}))}]};
 const primary={name:"groq",generate:async()=>value};
 const admitted:string[]=[];
 const review=(response:string)=>independentReview(primary,cloudflareReviewer(async()=>Response.json({success:true,result:{response}})),async p=>{admitted.push(p);return true;},["Example"],sources,registry);
 assert.equal((await review(JSON.stringify(value))).agreed,true);
 assert.deepEqual(admitted,["groq","cloudflare"]);
 await assert.rejects(review("invalid"));
});
test("Michael requests require approval, free tier and quota before transport",async t=>{
 const old=process.env;
 t.after(()=>{process.env=old;});
 process.env={...old,UNREAL_SPEECH_API_KEY:"fixture",ODDLY_UNREAL_VOICE:"",ODDLY_UNREAL_FREE:"qualified"};
 let calls=0;
 const voice=(approved=true,allow=true,narration="Test",response=new Response(null,{status:503}))=>approvedVoice({reserveVoice:async()=>allow},
 {approved,hash:"a".repeat(64),payload:{script:{draft:{segments:Array(3).fill({narration})}}}},async()=>{calls++;return response;});
 await assert.rejects(voice(),/disabled/);
 process.env.ODDLY_UNREAL_VOICE="enabled";
 await assert.rejects(voice(false),/disabled/);
 await assert.rejects(voice(true,false),/quota/);
 await assert.rejects(voice(true,true,"x".repeat(334)),/length/);
 delete process.env.ODDLY_UNREAL_FREE;
 await assert.rejects(voice(),/authorized/);
 assert.equal(calls,0);
 process.env.ODDLY_UNREAL_FREE="qualified";
 await assert.rejects(voice(),/request_failed/);
 await assert.rejects(voice(true,true,"Test",new Response(new Uint8Array(2000001))),/response_limit/);
 assert.equal(calls,2);
});

test("review parses a single JSON fence and redacts transport and response failures",async t=>{
 const old=process.env;
 process.env={...old,ODDLY_CF_REVIEW:"enabled",CLOUDFLARE_ACCOUNT_ID:"f".repeat(32),CLOUDFLARE_API_TOKEN:"fixture"};
 const lines:string[]=[];
 const warn=console.warn;
 t.after(()=>{process.env=old;console.warn=warn;});
 console.warn=(...args)=>{lines.push(args.join(" "));};
 const run=(transport:typeof fetch)=>new CloudGateway([cloudflareReviewer(transport)],async()=>true).generate("private",x=>x);
 const reply=(response:string)=>run(async()=>Response.json({success:true,result:{response}}));
 assert.deepEqual(await reply("\x60\x60\x60json\n{\"reviews\":[]}\n\x60\x60\x60"),{reviews:[]});
 await assert.rejects(reply("private {}"));
 await assert.rejects(run(async()=>new Response("private",{status:429})));
 await assert.rejects(run(async()=>{throw Error("private");}));
 assert.deepEqual(lines,["review_diagnostic cloudflare review_json_invalid","review_diagnostic cloudflare cloud_http_429","review_diagnostic cloudflare request_failed"]);
});
