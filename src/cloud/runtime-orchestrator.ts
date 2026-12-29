import {renderApproved} from "./approved-media.js";
import {z} from "zod";
import {CloudGateway} from "./gateway.js";
import {assertSpokenNarration,draftScript} from "./script-writer.js";
import {reviewScript} from "./script-quality.js";
import {planVisuals} from "./visual-agent.js";
import {draftMetadata} from "./seo-agent.js";
import {runResearchPipeline} from "./orchestrator.js";
import {recoveryDecision} from "./runtime-state.js";
import type {RuntimeState} from "./runtime-state.js";
type State=Pick<RuntimeState,"read"|"save"|"renew"|"pause">&Partial<Pick<RuntimeState,"reserveVoice"|"draftPart">>;
export async function runCheckpointedResearch(state:State,input:Parameters<typeof runResearchPipeline>[0],intervalMs=60000){
 if(!Number.isInteger(intervalMs)||intervalMs<100||intervalMs>60000)throw new Error("invalid_heartbeat_interval");
 await state.renew();
 let lost=false;let pending:Promise<void>|undefined;
 const timer=setInterval(()=>{if(!pending&&!lost){pending=state.renew().catch(()=>{lost=true;}).finally(()=>{pending=undefined;});}},intervalMs);
 const guard=async()=>{if(pending)await pending;if(lost)throw new Error("lease_lost");await state.renew();if(lost)throw new Error("lease_lost");};
 try{
 const rows=await state.read();const next=recoveryDecision(rows);
 if(next.action==="hold"){await guard();await state.pause();return {stage:"approval_hold" as const,publishAllowed:false as const};}
 if(next.stage==="draft"){
 const approved=rows.find(r=>r.stage==="evidence"&&r.approved);
 const evidence=z.object({stage:z.literal("human_evidence_review"),plan:z.object({topic:z.string().min(5).max(160),claimsToVerify:z.array(z.string().min(1).max(300)).min(1).max(5)}),sources:z.array(z.object({url:z.string().url()})).min(2).max(10),review:z.object({agreed:z.literal(true)})}).parse(approved?.payload);
 const gateway=new CloudGateway(input.secondary.name==="cloudflare"?[input.primary]:[input.primary,input.secondary],async p=>{await guard();return input.admit(p);});
 const resume=<T>(part:string,produce:()=>Promise<T>)=>
   state.draftPart?state.draftPart(approved!.hash,part,produce):produce();
 const claims=evidence.plan.claimsToVerify;
 const script=await resume("script",()=>draftScript(gateway,evidence.plan.topic,claims,{approved:true,mode:"draft_only"}));
 try{assertSpokenNarration(script.draft.segments);}
 catch{
   console.warn("saved_narration_requires_revision");
   await guard();await state.pause();
   return {stage:"script_hold" as const,publishAllowed:false as const};
 }
 const quality=await resume("review",()=>reviewScript(gateway,script.draft.segments,claims));
 if(!quality.candidatePassed){
   for(const r of quality.reviews)console.info("segment_verdict",r.segmentIndex,r.verdict);
   await guard();await state.pause();return {stage:"script_hold" as const,publishAllowed:false as const};}
 const narration=script.draft.segments.map(s=>s.narration);
 const visuals=await resume("visuals",()=>planVisuals(gateway,narration));
 const metadata=await resume("metadata",()=>draftMetadata(gateway,evidence.plan.topic,narration.join(" "),evidence.sources.map(s=>s.url)));
 await guard();await state.save("draft",{script,quality,visuals,metadata,evidenceHash:approved!.hash});await guard();await state.pause();
 return {stage:"approval_hold" as const,publishAllowed:false as const};
 }
 if(next.stage==="media" && state.reserveVoice && process.env.ODDLY_UNREAL_VOICE==="enabled"){
   const draft=rows.find(r=>r.stage==="draft"&&r.approved)!;
   await guard();
   const media=await renderApproved({reserveVoice:state.reserveVoice.bind(state)},draft);
   await guard();await state.save("media",media.report);await state.pause();
   return {stage:"approval_hold" as const,path:media.path,publishAllowed:false as const};
 }
 if(next.stage!=="evidence"){await guard();await state.pause();return {stage:"runtime_stage_not_enabled" as const,publishAllowed:false as const};}
 const result=await runResearchPipeline({...input,admit:async p=>{await guard();return input.admit(p);},transport:async (...args)=>{await guard();return input.transport(...args);}});
 await guard();
 // Insufficient evidence must not become an approvable checkpoint.
 if(result.stage!=="human_evidence_review"){await state.pause();return {stage:"evidence_hold" as const,publishAllowed:false as const};}
 await state.save("evidence",result);await guard();await state.pause();
 return {stage:"approval_hold" as const,publishAllowed:false as const};
 }finally{clearInterval(timer);if(pending)await pending;}
}
