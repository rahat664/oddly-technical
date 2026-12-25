import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { VoiceQaConfig } from "./voice-qa-config.js";

export interface SpeechToTextRequest { audioPath:string; outputDirectory:string; config:VoiceQaConfig; }
export interface SpeechToTextResult { transcript:string; provider:"whisper.cpp"; model:string; }
export interface SpeechToTextProvider { readonly name:string; transcribe(request:SpeechToTextRequest):Promise<SpeechToTextResult>; }
export class WhisperCliProvider implements SpeechToTextProvider {
    readonly name = "whisper.cpp";
    async transcribe(request:SpeechToTextRequest):Promise<SpeechToTextResult> {
        await fs.mkdir(request.outputDirectory, { recursive:true });
        const prefix = path.join(request.outputDirectory, `.whisper-${process.pid}-${Date.now()}`);
        const args = ["-m",request.config.whisperModelPath,"-f",request.audioPath,"-l",request.config.language,"-t",String(request.config.threads),"-otxt","-of",prefix,"-np"];
        const result = await new Promise<{stdout:string;stderr:string}>((resolve,reject)=>{ const child=spawn(request.config.whisperCliPath,args,{stdio:["ignore","pipe","pipe"],shell:false,windowsHide:true}); let stdout="",stderr=""; child.stdout.on("data",chunk=>{if(stdout.length<50000)stdout+=String(chunk).slice(0,50000-stdout.length)}); child.stderr.on("data",chunk=>{if(stderr.length<50000)stderr+=String(chunk).slice(0,50000-stderr.length)}); child.once("error",reject); child.once("close",code=>code===0?resolve({stdout,stderr}):reject(new Error(`Whisper transcription failed (${code}): ${stderr.trim().slice(-2000)}`))); });
        const transcriptPath = `${prefix}.txt`;
        try { const transcript = await fs.readFile(transcriptPath,"utf8"); return { transcript:transcript.trim(), provider:"whisper.cpp", model:path.basename(request.config.whisperModelPath) }; }
        finally { await fs.rm(transcriptPath,{force:true}); await fs.rm(prefix,{force:true}); }
    }
}
