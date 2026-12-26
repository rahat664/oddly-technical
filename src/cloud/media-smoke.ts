import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
import {renderApproved} from "./approved-media.js";

async function smoke(){
 Object.assign(process.env,{ODDLY_UNREAL_VOICE:"enabled",ODDLY_UNREAL_FREE:"qualified",UNREAL_SPEECH_API_KEY:"fixture"});
 const mp3=execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=24000:duration=46","-f","mp3","pipe:1"],{maxBuffer:2000000});
 const scenes=(["diagram","kinetic_text","abstract_geometry"] as const).map((kind,segmentIndex)=>({kind,segmentIndex,caption:"Synthetic scene "+segmentIndex}));
 const segments=scenes.map(s=>({narration:s.caption}));
 let reservations=0;
 const result=await renderApproved({reserveVoice:async()=>++reservations===1},{approved:true,hash:"a".repeat(64),payload:{visuals:{scenes},script:{draft:{segments}}}},async(_,init)=>{
   assert.equal(reservations,1);
   assert.equal(JSON.parse(String(init?.body)).VoiceId,"am_michael");
   return new Response(new Uint8Array(mp3));
 });
 assert.equal(result.report.publishAllowed,false);
 console.log(result);
}
void smoke();
