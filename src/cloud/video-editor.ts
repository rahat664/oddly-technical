export function videoRenderArgs(sceneCount:number,durations:readonly number[]):string[]{
 if(!Number.isInteger(sceneCount)||sceneCount<3||sceneCount>8||durations.length!==sceneCount||durations.some(d=>!Number.isFinite(d)||d<1||d>30))throw new Error("invalid_video_timeline");
 const total=durations.reduce((a,b)=>a+b,0);if(total<45||total>60)throw new Error("video_duration_outside_budget");
 const args=["-nostdin","-n"];
 for(let i=0;i<sceneCount;i++)args.push("-loop","1","-framerate","30","-t",String(durations[i]),"-i","scene-"+i+".png");
 args.push("-i","narration.wav");
 const filters=durations.map((_,i)=>"["+i+":v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v"+i+"]").join(";")+";"+durations.map((_,i)=>"[v"+i+"]").join("")+"concat=n="+sceneCount+":v=1:a=0[v]";
 return [...args,"-filter_complex",filters,"-map","[v]","-map",sceneCount+":a:0","-c:v","libx264","-preset","fast","-crf","23","-c:a","aac","-b:a","128k","-movflags","+faststart","-t",String(total),"short.mp4"];
}
