/** Local visual refresh for the existing NON-PRODUCTION demo. */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import sharp from "sharp";
import { parseTimedCaptions } from "./demo-first-video.js";

const ROOT = path.resolve("data/demo/first-video");
const OUT = path.resolve("data/demo/first-video-v2");
const W = 1080;
const H = 1920;
const FPS = 30;
const C = { bg: "#0B1220", panel: "#131E31", white: "#F5F7FA", muted: "#9BAAC0", lime: "#C9F36A", aqua: "#51D6D2", coral: "#FF796C", violet: "#A99BFF", ink: "#101827", gold: "#FFD166" };

type Cue = { start: number; end: number; text: string };
type Scene = { id: number; start: number; end: number; label: string; svg: string; motion: string };
const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const text = (x: number, y: number, value: string, size: number, fill = C.white, weight = 700, anchor = "start", extra = "") => `<text x="${x}" y="${y}" fill="${fill}" font-family="Arial,sans-serif" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" ${extra}>${esc(value)}</text>`;
const rect = (x: number, y: number, w: number, h: number, fill: string, rx = 0, extra = "") => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" ${extra}/>`;
const base = (content: string, accent: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#0B1220"/><stop offset="1" stop-color="#14253A"/></linearGradient><linearGradient id="glow" x2="0" y2="1"><stop stop-color="${accent}" stop-opacity=".22"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></linearGradient><filter id="soft"><feGaussianBlur stdDeviation="35"/></filter></defs><rect width="1080" height="1920" fill="url(#bg)"/><circle cx="860" cy="520" r="250" fill="${accent}" opacity=".09" filter="url(#soft)"/><path d="M0 0H1080V250H0Z" fill="url(#glow)"/><path d="M72 112H1008" stroke="#FFFFFF" stroke-opacity=".12" stroke-width="2"/>${content}</svg>`;
const heading = (kicker: string, title: string, accent: string) => `${text(78, 170, kicker.toUpperCase(), 27, accent, 700, "start", 'letter-spacing="4"')}${text(78, 260, title, 57, C.white, 700)}`;

function qrSchematic(x: number, y: number, cell: number, damaged = false): string {
  const n = 21; let out = `<g transform="translate(${x} ${y})">`;
  out += rect(-18, -18, n * cell + 36, n * cell + 36, "#F3F7E8", 18);
  const finder = (fx: number, fy: number) => {
    out += rect(fx * cell, fy * cell, 7 * cell, 7 * cell, C.ink);
    out += rect((fx + 1) * cell, (fy + 1) * cell, 5 * cell, 5 * cell, "#F3F7E8");
    out += rect((fx + 2) * cell, (fy + 2) * cell, 3 * cell, 3 * cell, C.ink);
  };
  const inFinder = (r: number, c: number) => (r < 8 && c < 8) || (r < 8 && c > 12) || (r > 12 && c < 8);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (inFinder(r, c)) continue;
    const on = ((r * 17 + c * 29 + r * c * 7) % 11) < 5 || ((r + c * 3) % 13 === 0);
    if (on) out += rect(c * cell, r * cell, cell - 1, cell - 1, C.ink);
  }
  finder(0, 0); finder(14, 0); finder(0, 14);
  if (damaged) {
    const dx = 9 * cell, dy = 8 * cell;
    out += `<path d="M${dx - 10} ${dy + 20} l28 18 -14 27 34 17 -22 31 38 13" fill="none" stroke="${C.coral}" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>`;
    out += `<path d="M${dx + 2} ${dy + 2}h${cell * 5}v${cell * 5}h-${cell * 5}z" fill="${C.coral}" opacity=".82"/>`;
    out += rect(dx + cell * 5.7, dy + cell * 1.5, cell * .9, cell * .9, C.coral, 3);
    out += rect(dx + cell * 5.8, dy + cell * 6.1, cell * .8, cell * .8, C.gold, 3);
  }
  return out + "</g>";
}

function scenes(cues: Cue[]): Scene[] {
  const cueEnd = (i: number) => cues[i]!.end;
  const qr1 = qrSchematic(282, 625, 24, false);
  const s1 = base(`${heading("A QR Code is data", "What if part is damaged?", C.coral)}${qr1}${rect(250, 1210, 580, 78, "#17283C", 38)}${text(540, 1261, "SCHEMATIC · NOT A SCAN TEST", 23, C.muted, 700, "middle", 'letter-spacing="2"')}${text(540, 1425, "A damaged region appears", 32, C.white, 600, "middle")}`, C.coral);
  const s2 = base(`${heading("The idea", "Error correction can restore data", C.aqua)}${rect(90, 500, 900, 150, C.panel, 28, 'stroke="#31445D" stroke-width="2"')}${text(540, 558, "ENCODED DATA", 26, C.muted, 700, "middle", 'letter-spacing="3"')}${Array.from({length: 9}, (_,i)=>rect(190+i*78, 586, 48, 28, i===4||i===5?C.coral:C.lime, 6, i===4||i===5?'opacity=".45"':'' )).join("")}${text(540, 740, "↓", 58, C.aqua, 700, "middle")}${rect(205, 810, 670, 168, "#12343E", 32, 'stroke="#51D6D2" stroke-width="3"')}${text(540, 870, "ERROR CORRECTION", 27, C.aqua, 700, "middle", 'letter-spacing="2"')}${Array.from({length: 7}, (_,i)=>rect(318+i*65, 900, 42, 42, i%3===1?C.aqua:C.lime, 8)).join("")}${text(540, 1050, "↓", 58, C.aqua, 700, "middle")}${rect(90, 1120, 900, 142, C.panel, 26)}${text(540, 1178, "DATA RESTORATION", 28, C.white, 700, "middle", 'letter-spacing="2"')}${text(540, 1228, "A capability — not a scan guarantee", 25, C.gold, 600, "middle")}`, C.aqua);
  const s3 = base(`${heading("A limiting factor", "How much needs correction?", C.gold)}${text(540, 490, "The amount needing correction matters", 31, C.muted, 500, "middle")}${rect(105, 590, 870, 220, C.panel, 28)}${text(155, 650, "LESS TO CORRECT", 22, C.aqua, 700, "start", 'letter-spacing="2"')}${Array.from({length: 4}, (_,i)=>rect(170+i*105, 695, 72, 56, i<2?C.aqua:"#34445A", 12)).join("")}${rect(105, 860, 870, 220, C.panel, 28)}${text(155, 920, "MORE TO CORRECT", 22, C.coral, 700, "start", 'letter-spacing="2"')}${Array.from({length: 8}, (_,i)=>rect(170+i*84, 965, 58, 56, i<7?C.coral:"#34445A", 12)).join("")}${text(540, 1190, "Correction capability depends on the amount", 27, C.white, 600, "middle")}${text(540, 1235, "of data that needs correction.", 27, C.white, 600, "middle")}`, C.gold);
  const levels = [{n:"L",c:C.aqua},{n:"M",c:C.lime},{n:"Q",c:C.gold},{n:"H",c:C.violet}];
  const s4 = base(`${heading("QR Code error correction", "Four available levels", C.violet)}${text(540, 465, "Labels shown as named by the source", 26, C.muted, 500, "middle")}${levels.map((v,i)=>{const x=94+i*229;return `${rect(x, 570, 200, 390, C.panel, 28, `stroke="${v.c}" stroke-width="3"`)}${text(x+100, 750, v.n, 118, v.c, 700, "middle")}${text(x+100, 840, "LEVEL", 22, C.muted, 700, "middle", 'letter-spacing="3"')}${rect(x+42, 900, 116, 8, v.c, 4)}`}).join("")}${text(540, 1080, "Four choices for different", 31, C.white, 600, "middle")}${text(540, 1132, "operating environments", 31, C.white, 600, "middle")}${text(540, 1235, "No percentages or scan outcomes implied", 22, C.muted, 500, "middle")}`, C.violet);
  const s5 = base(`${heading("The named method", "Reed–Solomon code", C.aqua)}${text(540, 465, "A conceptual view of what the source describes", 25, C.muted, 500, "middle")}${rect(92, 570, 400, 225, C.panel, 26, 'stroke="#51D6D2" stroke-width="3"')}${text(292, 645, "ORIGINAL", 24, C.aqua, 700, "middle", 'letter-spacing="2"')}${text(292, 710, "DATA", 49, C.white, 700, "middle")}${Array.from({length: 4},(_,i)=>rect(175+i*63, 750, 42, 18, C.aqua, 5)).join("")}${text(540, 690, "+", 70, C.gold, 700, "middle")}${rect(588, 570, 400, 225, C.panel, 26, 'stroke="#A99BFF" stroke-width="3"')}${text(788, 645, "ADDED", 24, C.violet, 700, "middle", 'letter-spacing="2"')}${text(788, 710, "CODE", 49, C.white, 700, "middle")}${Array.from({length: 4},(_,i)=>rect(671+i*63, 750, 42, 18, C.violet, 5)).join("")}${text(540, 890, "↓", 60, C.aqua, 700, "middle")}${rect(178, 970, 724, 160, "#163944", 30, 'stroke="#51D6D2" stroke-width="3"')}${text(540, 1035, "QR CODE DATA", 25, C.aqua, 700, "middle", 'letter-spacing="2"')}${text(540, 1090, "with added code", 40, C.white, 600, "middle")}${text(540, 1220, "Concept only · no internal steps depicted", 22, C.muted, 500, "middle")}`, C.aqua);
  const qrDamaged = qrSchematic(330, 655, 20, true);
  const s6 = base(`${heading("The important limit", "Capability ≠ guarantee", C.coral)}${qrDamaged}${rect(94, 1110, 892, 150, "#2A2028", 28, 'stroke="#FF796C" stroke-width="2"')}${text(540, 1200, "NO GUARANTEE FOR EVERY DAMAGED CODE", 25, C.coral, 700, "middle", 'letter-spacing="1"')}`, C.coral);
  const ranges = [
    [0, cueEnd(0)], [cues[0]!.end, cues[1]!.end], [cues[2]!.start, cues[2]!.end],
    [cues[3]!.start, cues[3]!.end], [cues[4]!.start, cues[4]!.end], [cues[5]!.start, cues.at(-1)!.end],
  ] as const;
  return [s1,s2,s3,s4,s5,s6].map((svg,i)=>({id:i+1,start:ranges[i]![0],end:ranges[i]![1],label:["Damage event","Data restoration concept","Correction amount","Four named levels","Reed–Solomon concept","Limits of capability"][i]!,svg,motion:["Damage highlight + gentle push","Slow push toward restored blocks","Horizontal reveal + subtle push","Highlight each level in sequence","Data/code blocks converge","Ease back to show damaged schematic"][i]!}));
}

function run(exe: string, args: string[]): Promise<{ code: number; stderr: string; stdout: string }> {
  return new Promise((resolve,reject)=>{const p=spawn(exe,args,{windowsHide:true,stdio:["ignore","pipe","pipe"]});let stdout="",stderr="";p.stdout.on("data",d=>stdout+=String(d));p.stderr.on("data",d=>stderr+=String(d));p.once("error",reject);p.once("close",code=>code===0?resolve({code:code??0,stderr,stdout}):reject(new Error(`${exe} exited ${code}: ${stderr.slice(-5000)}`)));});
}
const stamp = (s: number) => { const cs=Math.round(s*100);return `${Math.floor(cs/360000)}:${String(Math.floor(cs/6000)%60).padStart(2,"0")}:${String(Math.floor(cs/100)%60).padStart(2,"0")}.${String(cs%100).padStart(2,"0")}`; };
function ass(cues: Cue[]): string {
  const wrap = (s: string) => { const words=s.split(/\s+/u), lines:string[]=[];let line="";for(const word of words){const next=line?`${line} ${word}`:word;if(next.length>31&&line){lines.push(line);line=word;}else line=next;}if(line)lines.push(line);return lines.join("\\N"); };
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nWrapStyle: 2\nScaledBorderAndShadow: yes\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Mobile,Arial,61,&H00FFFFFF,&H0000D6D2,&H00101827,&H00000000,-1,0,0,0,100,100,0,0,1,4.2,1,2,102,160,240,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${cues.map(c=>`Dialogue: 0,${stamp(c.start)},${stamp(c.end)},Mobile,,0,0,0,,${wrap(c.text)}`).join("\n")}\n`;
}
function inputPath(p: string): string { return p.replaceAll("\\","/").replaceAll(":","\\:").replaceAll("'","\\'"); }
async function writeLoudnorm(source: string, target: string): Promise<{before: string;after: string}> {
  const first=await run("ffmpeg",["-hide_banner","-nostats","-i",source,"-af","loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json","-f","null","-"]);
  const report=[...first.stderr.matchAll(/\{[^{}]*"input_i"[^{}]*\}/gs)].map(m=>m[0]).at(-1);if(!report)throw new Error("Could not read FFmpeg loudnorm measurement");const m=JSON.parse(report);
  const filter=`loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=false:print_format=json`;
  const second=await run("ffmpeg",["-y","-hide_banner","-nostats","-i",source,"-af",filter,"-ar","24000","-ac","1","-c:a","pcm_s16le",target]);
  const final=[...second.stderr.matchAll(/\{[^{}]*"input_i"[^{}]*\}/gs)].map(x=>x[0]).at(-1);return {before:report,after:final??"FFmpeg loudnorm output measured by final ebur128 QA"};
}

async function main(): Promise<void> {
  if(path.resolve(".")!==path.resolve(import.meta.dirname,"..",".."))throw new Error("Run from repository root");
  const original=path.join(ROOT,"first-video.mp4"),wav=path.join(ROOT,"narration.wav"),srtPath=path.join(ROOT,"captions.srt");
  await fs.access(original);await fs.access(wav);await fs.mkdir(OUT,{recursive:true});
  const sourceSrt=await fs.readFile(srtPath,"utf8");const cues=parseTimedCaptions(sourceSrt);const duration=cues.at(-1)!.end;
  if(Math.abs(duration-28.9)>0.2)throw new Error(`Unexpected source caption duration ${duration}`);
  const cueText=(await fs.readFile(path.join(ROOT,"FIXTURE-NOT-APPROVED.txt"),"utf8")).trim();
  if(!cueText.includes("NOT HUMAN APPROVED")||!cueText.includes("NOT FOR PUBLISHING"))throw new Error("Demo safety marker missing");
  const plan=scenes(cues);if(plan.length!==6||plan.some(s=>s.end<=s.start))throw new Error("Invalid six-scene plan");
  const sceneDir=path.join(OUT,"scenes");await fs.mkdir(sceneDir,{recursive:true});
  for(const s of plan)await sharp(Buffer.from(s.svg)).png().toFile(path.join(sceneDir,`scene-${String(s.id).padStart(2,"0")}.png`));
  await fs.copyFile(srtPath,path.join(OUT,"captions-source.srt"));await fs.writeFile(path.join(OUT,"captions.ass"),ass(cues),"utf8");
  const normalized=path.join(OUT,"narration-normalized.wav");const loudnorm=await writeLoudnorm(wav,normalized);
  const inputArgs:string[]=[];for(const s of plan){inputArgs.push("-loop","1","-framerate",String(FPS),"-t",(s.end-s.start+0.12).toFixed(3),"-i",path.join(sceneDir,`scene-${String(s.id).padStart(2,"0")}.png`));}
  inputArgs.push("-i",normalized);
  const filters:string[]=[];
  plan.forEach((s,i)=>{const d=s.end-s.start+0.12;const zoom=s.id%2===0?`1+0.035*on/${Math.max(1,Math.round(d*FPS))}`:`1+0.028*on/${Math.max(1,Math.round(d*FPS))}`;let f=`[${i}:v]zoompan=z='${zoom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${FPS},trim=duration=${d.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p`;if(i===0)f+=`,drawbox=x=500:y='760+150*(t-0.7)':w=24:h=24:color=${C.gold}:t=fill:enable='between(t,0.7,1.35)',drawbox=x=493:y=805:w=112:h=116:color=${C.coral}@0.82:t=fill:enable='gte(t,1.28)'`;if(i===3){const xs=[94,323,552,781];const colors=[C.aqua,C.lime,C.gold,C.violet];f+=xs.map((x,j)=>`,drawbox=x=${x}:y=570:w=200:h=390:color=${colors[j]}@0.95:t=5:enable='between(t,${(0.25+j*0.72).toFixed(2)},${(0.95+j*0.72).toFixed(2)})'`).join("");}filters.push(`${f}[v${i}]`);});
  let previous="v0",elapsed=0;for(let i=1;i<plan.length;i++){elapsed+=plan[i-1]!.end-plan[i-1]!.start;const out=`x${i}`;filters.push(`[${previous}][v${i}]xfade=transition=fade:duration=0.12:offset=${elapsed.toFixed(3)}[${out}]`);previous=out;}
  const assPath=inputPath(path.relative(process.cwd(),path.join(OUT,"captions.ass")));
  filters.push(`[${previous}]subtitles='${assPath}'[vout]`);
  const mp4=path.join(OUT,"first-video-v2.mp4");const fc=filters.join(";");
  const render=await run("ffmpeg",["-y","-hide_banner","-loglevel","error",...inputArgs,"-filter_complex",fc,"-map","[vout]","-map",`${plan.length}:a:0`,`-t`,duration.toFixed(3),"-r",String(FPS),"-c:v","libx264","-preset","medium","-crf","18","-pix_fmt","yuv420p","-c:a","aac","-b:a","192k","-ar","48000","-af","aresample=async=1:first_pts=0","-movflags","+faststart",mp4]);
  const probe=await run("ffprobe",["-v","error","-show_entries","format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels","-of","json",mp4]);const probeJson=JSON.parse(probe.stdout);const decoded=await run("ffmpeg",["-v","error","-i",mp4,"-f","null","-"]);
  const loud=await run("ffmpeg",["-hide_banner","-nostats","-i",mp4,"-vn","-af","ebur128=peak=true","-f","null","-"]);const int=[...loud.stderr.matchAll(/Integrated loudness:[\s\S]*?I:\s*(-?[\d.]+) LUFS[\s\S]*?True peak:[\s\S]*?Peak:\s*(-?[\d.]+) dBFS/g)].at(-1);const after=int?{integratedLufs:Number(int[1]),truePeakDbfs:Number(int[2])}:null;
  const frames=await Promise.all([2.1,4.8,10.4,14.7,19.5,25.8].map(async(t,i)=>{const p=path.join(OUT,`qa-frame-${i+1}.png`);await run("ffmpeg",["-y","-v","error","-ss",String(t),"-i",mp4,"-frames:v","1",p]);return p;}));
  const thumbs=await Promise.all(frames.map(async(p,i)=>sharp(p).resize({width:270}).png().toBuffer().then(buf=>({input:buf,left:(i%3)*270,top:Math.floor(i/3)*480}))));
  const sheet=path.join(OUT,"contact-sheet.png");await sharp({create:{width:810,height:960,channels:3,background:C.bg}}).composite(thumbs).png().toFile(sheet);
  const frameHashes=await Promise.all(plan.map(async(s)=>{const p=path.join(OUT,`qa-scene-${s.id}.png`);await run("ffmpeg",["-y","-v","error","-ss",String((s.start+s.end)/2),"-i",mp4,"-frames:v","1",p]);return crypto.createHash("sha256").update(await fs.readFile(p)).digest("hex");}));
  const info={marker:"NON-PRODUCTION TEST FIXTURE — NOT HUMAN APPROVED — NOT FOR PUBLISHING",sourceMp4:original,mp4,mp4Sha256:crypto.createHash("sha256").update(await fs.readFile(mp4)).digest("hex"),contactSheet:sheet,sourceNarrationWav:wav,normalizedNarrationWav:normalized,durationSeconds:Number(probeJson.format.duration),sizeBytes:Number(probeJson.format.size),streams:probeJson.streams,sceneCount:plan.length,scenes:plan.map(({svg,...s})=>s),uniqueRepresentativeFrames:new Set(frameHashes).size,fullDecode:"PASS",captions:{cueCount:cues.length,sourceSrt:srtPath,styledAss:path.join(OUT,"captions.ass"),safeMarginsPx:{left:102,right:160,bottom:390}},loudness:{targetIntegratedLufs:-16,targetTruePeakDbfs:-1.5,before:JSON.parse(loudnorm.before),normalizationPass:JSON.parse(loudnorm.after),after,ffmpegReport:loud.stderr.slice(-1500)},audioAudible:after!==null&&after.integratedLufs>-18&&after.integratedLufs<-14&&after.truePeakDbfs<=-1.4,decodeDiagnostics:decoded.stderr};
  if(info.durationSeconds<28.5||info.durationSeconds>29.2||info.streams.find((s:any)=>s.codec_type==="video")?.width!==W||info.streams.find((s:any)=>s.codec_type==="video")?.height!==H||info.uniqueRepresentativeFrames<5||!info.audioAudible)throw new Error(`V2 output QA failed: ${JSON.stringify(info,null,2)}`);
  await fs.writeFile(path.join(OUT,"qa-report.json"),JSON.stringify(info,null,2),"utf8");
  await fs.writeFile(path.join(OUT,"storyboard-v2.json"),JSON.stringify({marker:info.marker,narration:JSON.parse(await fs.readFile(path.join(ROOT,"qa-report.json"),"utf8")).narration,scenes:info.scenes,captions:cues},null,2),"utf8");
  console.log(JSON.stringify({mp4,contactSheet:sheet,durationSeconds:info.durationSeconds,sizeBytes:info.sizeBytes,uniqueRepresentativeFrames:info.uniqueRepresentativeFrames,loudness:info.loudness,qaReport:path.join(OUT,"qa-report.json")},null,2));
}
main().catch(error=>{console.error(error instanceof Error?error.stack:String(error));process.exitCode=1;});
