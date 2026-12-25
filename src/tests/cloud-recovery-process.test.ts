import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {recoveryDecision} from "../cloud/runtime-state.js";
import {runCheckpointedResearch} from "../cloud/runtime-orchestrator.js";
test("SIGKILL preserves durable fixture and exclusive recovery claim",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"oddly-recovery-"));const file=join(dir,"checkpoint.json");
 const child=spawn(process.execPath,["-e","require('node:fs').writeFileSync(process.argv[1],JSON.stringify([{stage:'evidence',payload:{},hash:'a'.repeat(64),approved:false}]));console.log('ready');setInterval(()=>{},1000)",file],{stdio:["ignore","pipe","inherit"]});
 try{await once(child.stdout!,"data");const exited=once(child,"exit");child.kill("SIGKILL");await exited;
 assert.deepEqual(recoveryDecision(JSON.parse(readFileSync(file,"utf8"))),{action:"hold",stage:"evidence"});
 const claim=()=>spawn(process.execPath,["-e","try{require('node:fs').closeSync(require('node:fs').openSync(process.argv[1],'wx'));process.exit(0)}catch{process.exit(1)}",join(dir,"claim")]);
 const a=claim(),b=claim();const results=await Promise.all([once(a,"exit"),once(b,"exit")]);assert.deepEqual(results.map(r=>r[0]).sort(),[0,1]);
 }finally{child.kill();rmSync(dir,{recursive:true,force:true});}
});
test("heartbeat failure during research blocks checkpoint and pause",async()=>{
 let renewals=0;let writes=0;
 const state={renew:async()=>{if(++renewals>=3)throw new Error("lease_denied");},read:async()=>[],save:async()=>{writes++;return "a".repeat(64);},pause:async()=>{writes++;}};
 const p={name:"groq",generate:async()=>{await new Promise(r=>setTimeout(r,350));return {topic:"Computer networks",angle:"Explain how networks work",researchQueries:["network protocols","network architecture"],claimsToVerify:["Networks exchange data"],audience:"Beginners"};}};
 const old=process.env.TAVILY_API_KEY;process.env.TAVILY_API_KEY="fixture";
 try{await assert.rejects(runCheckpointedResearch(state,{brief:"Technology",primary:p,secondary:{...p,name:"gemini"},admit:async()=>true,transport:async()=>{assert.fail("network after lease loss");}},100));assert.equal(writes,0);assert.ok(renewals>=3);}
 finally{if(old===undefined)delete process.env.TAVILY_API_KEY;else process.env.TAVILY_API_KEY=old;}
});
