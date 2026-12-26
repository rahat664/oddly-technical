import {createHash} from "node:crypto";
import {runCheckpointedResearch} from "./runtime-orchestrator.js";
import {cloudflareReviewer} from "./providers.js";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
import {renderApproved} from "./approved-media.js";

async function smoke(){
 Object.assign(process.env,{ODDLY_UNREAL_VOICE:"enabled",ODDLY_UNREAL_FREE:"qualified",UNREAL_SPEECH_API_KEY:"fixture"});
 const mp3=execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=24000:duration=46","-f","mp3","pipe:1"],{maxBuffer:2000000});

 const quote="Networks exchange data between connected devices.";
 const review={reviews:[{claimIndex:0,verdict:"candidate_supported",citations:[0,1].map(sourceIndex=>({sourceIndex,quote}))}]};
 Object.assign(process.env,{TAVILY_API_KEY:"fixture",ODDLY_CF_REVIEW:"enabled",CLOUDFLARE_ACCOUNT_ID:"a".repeat(32),CLOUDFLARE_API_TOKEN:"fixture"});
  const narration="Networks exchange data between connected devices. This example illustrates the basic concept of communication between computers. Consider two devices exchanging information over a network in a simple demonstration. The example focuses on the exchange of data.";
 const responses=[{title:"Computer networks explained",segments:Array.from({length:3},()=>({narration,claimIndices:[0]}))},{reviews:Array.from({length:3},(_,segmentIndex)=>({segmentIndex,verdict:"consistent",reason:"Fixture review"}))},{scenes:Array.from({length:3},(_,segmentIndex)=>({segmentIndex,kind:"diagram",caption:"Network",description:"Connected devices"}))},{title:"Computer networks explained",description:"An introduction to computer networks.",hashtags:["#Networks"],tags:["networks"]}];
 const queue:unknown[]=[{topic:"Computer networks",angle:"Explain how networks work",researchQueries:["network protocols","network architecture"],claimsToVerify:[quote],audience:"Beginners"},review,...responses];
 const input={
   brief:"Technology",primary:{name:"groq",generate:async()=>queue.shift()},
   secondary:cloudflareReviewer(async()=>Response.json({success:true,result:{response:JSON.stringify(review)}})),
   admit:async()=>true,
   transport:async(url:Parameters<typeof fetch>[0])=>String(url).startsWith("https://api.tavily.com/")?
     Response.json({results:["https://www.nist.gov/","https://www.w3.org/"].map(url=>({url,title:"Example",content:quote}))}):new Response(narration)
 };
 const rows:Array<{stage:"draft"|"evidence"|"media";payload:unknown;hash:string;approved:boolean}>=[];
 const state={
   read:async()=>rows,renew:async()=>{},pause:async()=>{},
   save:async(stage:"draft"|"evidence"|"media",payload:unknown)=>{
     const hash=createHash("sha256").update(JSON.stringify(payload)).digest("hex");
     rows.push({stage,payload,hash,approved:false});
     return hash;
   }
 };
 for(const stage of ["evidence","draft"]){
   const step=await runCheckpointedResearch(state,input);
   assert.equal(step.stage,"approval_hold");
   const row=rows.at(-1)!;
   assert.equal(row.stage,stage);
   assert.equal(row.approved,false);
   row.approved=true; // Only synthetic checkpoints in this isolated process.
 }
 assert.equal(queue.length,0);
 let reservations=0;
 const result=await renderApproved({reserveVoice:async(hash,digest)=>{
   assert.equal(hash,rows[1]!.hash);
   assert.equal(digest,createHash("sha256").update(Array(3).fill(narration).join(" ")).digest("hex"));
   return ++reservations===1;
 }},rows[1]!,async(_,init)=>{
   assert.equal(reservations,1);
   assert.equal(JSON.parse(String(init?.body)).VoiceId,"am_michael");
   return new Response(new Uint8Array(mp3));
 });
 assert.equal(result.report.publishAllowed,false);
 console.log(result);
}
void smoke();
