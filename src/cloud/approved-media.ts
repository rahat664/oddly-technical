import {execFileSync} from "node:child_process";
import {mkdtempSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {renderScene} from "./svg-renderer.js";
import {videoRenderArgs} from "./video-editor.js";
import {inspectVideo} from "./video-qa.js";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {z} from "zod";
import {approvedVoice} from "./unreal-voice.js";
import type {RuntimeState} from "./runtime-state.js";

export async function renderApproved(state:Pick<RuntimeState,"reserveVoice">,row:Parameters<typeof approvedVoice>[1],transport:typeof fetch=fetch){
 const {visuals:{scenes},script:{draft:{segments}}}=z.object({
   visuals:z.object({scenes:z.array(z.object({segmentIndex:z.number(),kind:z.enum(["diagram","kinetic_text","abstract_geometry"]),caption:z.string()})).min(3).max(8)}),
   script:z.object({draft:z.object({segments:z.array(z.object({narration:z.string()}))})})
 }).parse(row.payload);
 if(scenes.length!==segments.length||scenes.some((s,i)=>s.segmentIndex!==i))throw Error("scene_mapping");
 const dir=mkdtempSync(join(tmpdir(),"oddly-media-"));
 const run=(cmd:string,args:string[])=>execFileSync(cmd,args,{cwd:dir,timeout:240000,maxBuffer:4_000_000,env:{PATH:process.env.PATH}});
 scenes.forEach((scene,i)=>{
   writeFileSync(join(dir,"scene-"+i+".svg"),renderScene(scene));
   run("rsvg-convert",["-o","scene-"+i+".png","scene-"+i+".svg"]);
 });
 const {bytes}=await approvedVoice(state,row,transport);
 const duration=(bytes.length-44)/48000;
 writeFileSync(join(dir,"narration.wav"),bytes);
 run("ffmpeg",["-v","error",...videoRenderArgs(scenes.length,scenes.map(()=>duration/scenes.length))]);
 const probe=JSON.parse(run("ffprobe",["-v","error","-show_streams","-show_format","-of","json","short.mp4"]).toString());
const result=inspectVideo(probe);if(!result.passed)throw new Error("media_qa_failed");
run("ffmpeg",["-nostdin","-v","error","-xerror","-i","short.mp4","-f","null","-"]);

 const path=join(dir,"short.mp4");
 return {path,report:{...result,draftHash:row.hash,sha256:createHash("sha256").update(readFileSync(path)).digest("hex")}};
}
