import {execFileSync} from "node:child_process";
import {mkdtempSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {renderScene} from "./svg-renderer.js";
import {videoRenderArgs} from "./video-editor.js";
import {inspectVideo} from "./video-qa.js";
const dir=mkdtempSync(join(tmpdir(),"oddly-media-"));
const run=(cmd:string,args:string[])=>execFileSync(cmd,args,{cwd:dir,timeout:240000,maxBuffer:4_000_000});
for(let i=0;i<3;i++){
 const kind=(["diagram","kinetic_text","abstract_geometry"] as const)[i]!;
 writeFileSync(join(dir,"scene-"+i+".svg"),renderScene({kind,caption:"Synthetic test scene "+(i+1)}));
 run("rsvg-convert",["-o","scene-"+i+".png","scene-"+i+".svg"]);
}
run("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=24000:duration=45","-c:a","pcm_s16le","narration.wav"]);
run("ffmpeg",["-v","error",...videoRenderArgs(3,[15,15,15])]);
const probe=JSON.parse(run("ffprobe",["-v","error","-show_streams","-show_format","-of","json","short.mp4"]).toString());
const result=inspectVideo(probe);if(!result.passed)throw new Error("media_qa_failed");
run("ffmpeg",["-nostdin","-v","error","-xerror","-i","short.mp4","-f","null","-"]);
console.log(JSON.stringify(result));console.log("Synthetic media path: "+join(dir,"short.mp4"));
