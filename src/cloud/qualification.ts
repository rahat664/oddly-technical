import {RuntimeState,recoveryDecision} from "./runtime-state.js";
import {runtimeAdmission} from "./runtime-admission.js";
import {runCheckpointedResearch} from "./runtime-orchestrator.js";
import {groqProvider,cloudflareReviewer} from "./providers.js";
import {z} from "zod";

// Run one stage of an already leased qualification job. No approval or upload.
export async function qualifyStage(){
 const env=z.object({
   ODDLY_QUALIFICATION:z.literal("free-only"),
   ODDLY_JOB:z.string().uuid(), ODDLY_OWNER:z.string().uuid(),
   ODDLY_STAGE:z.enum(["evidence","draft","media"])
 }).parse(process.env);
 const state=new RuntimeState(env.ODDLY_JOB,env.ODDLY_OWNER);
 const next=recoveryDecision(await state.read());
 if(next.action!=="execute"||next.stage!==env.ODDLY_STAGE)throw Error("stage_mismatch");
 const required=next.stage==="media"?["UNREAL_SPEECH_API_KEY"]:
   next.stage==="draft"?["GROQ_API_KEY"]:["GROQ_API_KEY","TAVILY_API_KEY","CLOUDFLARE_ACCOUNT_ID","CLOUDFLARE_API_TOKEN"];
 if(required.some(k=>!process.env[k]))throw Error("missing_credentials");
 if(next.stage==="evidence"&&process.env.ODDLY_CF_REVIEW!=="enabled")throw Error("review_disabled");
 if(next.stage==="media"&&(process.env.ODDLY_UNREAL_VOICE!=="enabled"||process.env.ODDLY_UNREAL_FREE!=="qualified"))throw Error("voice_disabled");
 const reserve=runtimeAdmission(env.ODDLY_JOB,env.ODDLY_OWNER,6400);
 let lastGroq=0;
 return runCheckpointedResearch(state,{
   dnsQualification:true,
   brief:"How DNS translates a domain name into an IP address for beginners. One claim only: DNS can map domain names to IP addresses. Use two searches for MDN DNS glossary and RFC 1035.",
   primary:groqProvider(),secondary:cloudflareReviewer(),
   admit:async provider=>{
     // One full Groq minute per reservation. The orchestrator renews the lease.
     if(provider==="groq"&&lastGroq){
       const wait=61000-(Date.now()-lastGroq);
       if(wait>0)await new Promise(resolve=>setTimeout(resolve,wait));
     }
     const ok=await reserve(provider);
     if(ok&&provider==="groq")lastGroq=Date.now();
     return ok;
   },transport:fetch
 });
}
