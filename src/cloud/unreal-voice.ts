import { execFileSync } from "node:child_process";
import type { VoiceProvider } from "./voice-agent.js";

import {generateVoice} from "./voice-agent.js";
import {createHash} from "node:crypto";
import {z} from "zod";
import type {RuntimeState} from "./runtime-state.js";

export async function approvedVoice(state:Pick<RuntimeState,"reserveVoice">,row:{approved:boolean;hash:string;payload:unknown},transport:typeof fetch=fetch){
  if(!row.approved || process.env.ODDLY_UNREAL_VOICE!=="enabled" || !process.env.UNREAL_SPEECH_API_KEY)
    throw new Error("voice_disabled");
  const segments=z.array(z.object({narration:z.string().refine(t=>!!t.trim())})).min(3).max(8)
    .parse((row.payload as {script?:{draft?:{segments?:unknown}}})?.script?.draft?.segments);
  const speech=segments.map(s=>s.narration).join(" ");
  if(speech.length>1000)throw new Error("voice_length");
  const digest=createHash("sha256").update(speech).digest("hex");
  return generateVoice(unrealVoice(transport),speech,()=>state.reserveVoice(row.hash,digest),
    {draftApproved:row.approved,freeTierQualified:process.env.ODDLY_UNREAL_FREE==="qualified"});
}

function unrealVoice(transport: typeof fetch = fetch): VoiceProvider {
  return {
    name: "unreal-speech",
    async synthesize(text, signal) {
      const key = process.env.UNREAL_SPEECH_API_KEY;
      if (process.env.ODDLY_UNREAL_VOICE !== "enabled" || !key) throw new Error("voice_disabled");
      if (!text.trim() || text.length > 1000) throw new Error("voice_length");
      const response = await transport("https://api.v8.unrealspeech.com/stream", {
        method: "POST", redirect: "error", signal,
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({Text:text,VoiceId:"am_michael",Bitrate:"128k",Speed:"0",Pitch:"1",Codec:"libmp3lame"})
      });
      if (!response.ok || !response.body) throw new Error("voice_request_failed");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const {done,value} = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 2000000) throw new Error("voice_response_limit");
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (!size || signal.aborted) throw new Error("voice_empty_or_aborted");
      // A seekable WAV header is required by the existing audio assembly code.
      const pcm = execFileSync("ffmpeg", ["-nostdin","-v","error","-xerror","-f","mp3","-i","pipe:0","-ac","1","-ar","24000","-f","s16le","pipe:1"], {
        input: Buffer.concat(chunks), timeout: 15000, maxBuffer: 6000000
      });
      if (pcm.length < 4800 || pcm.length % 2 || pcm.length > 5760000) throw new Error("voice_pcm_invalid");
      const header = Buffer.alloc(44);
      header.write("RIFF",0); header.writeUInt32LE(36+pcm.length,4);
      header.write("WAVEfmt ",8); header.writeUInt32LE(16,16);
      header.writeUInt16LE(1,20); header.writeUInt16LE(1,22);
      header.writeUInt32LE(24000,24); header.writeUInt32LE(48000,28);
      header.writeUInt16LE(2,32); header.writeUInt16LE(16,34);
      header.write("data",36); header.writeUInt32LE(pcm.length,40);
      return Buffer.concat([header,pcm]);
    }
  };
}
