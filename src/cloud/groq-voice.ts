import type {VoiceProvider} from "./voice-agent.js";
export function groqVoiceEvaluation(transport:typeof fetch=fetch):VoiceProvider{
 return {name:"groq-orpheus-evaluation",async synthesize(text,signal){
 if(process.env.ODDLY_TTS_EVALUATION!=="enabled"||!process.env.GROQ_API_KEY)throw new Error("tts_evaluation_disabled");
 if(!text.trim()||Array.from(text).length>200)throw new Error("tts_chunk_limit");
 const r=await transport("https://api.groq.com/openai/v1/audio/speech",{method:"POST",redirect:"error",signal,headers:{Authorization:"Bearer "+process.env.GROQ_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({model:"canopylabs/orpheus-v1-english",voice:"troy",input:text,response_format:"wav"})});
 if(!r.ok||!r.body)throw new Error("tts_response_failed");
 const reader=r.body.getReader();const chunks:Uint8Array[]=[];let size=0;
 try{while(true){const p=await reader.read();if(p.done)break;size+=p.value.byteLength;if(size>12000000)throw new Error("tts_response_limit");chunks.push(p.value);}}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 return Buffer.concat(chunks);
 }};
}
