import {runResearchPipeline} from "./orchestrator.js";
import {recoveryDecision} from "./runtime-state.js";
import type {RuntimeState} from "./runtime-state.js";
type State=Pick<RuntimeState,"read"|"save"|"renew"|"pause">;
export async function runCheckpointedResearch(state:State,input:Parameters<typeof runResearchPipeline>[0],intervalMs=60000){
 if(!Number.isInteger(intervalMs)||intervalMs<100||intervalMs>60000)throw new Error("invalid_heartbeat_interval");
 await state.renew();
 let lost=false;let pending:Promise<void>|undefined;
 const timer=setInterval(()=>{if(!pending&&!lost){pending=state.renew().catch(()=>{lost=true;}).finally(()=>{pending=undefined;});}},intervalMs);
 const guard=async()=>{if(pending)await pending;if(lost)throw new Error("lease_lost");await state.renew();if(lost)throw new Error("lease_lost");};
 try{
 const rows=await state.read();const next=recoveryDecision(rows);
 if(next.action==="hold"){await guard();await state.pause();return {stage:"approval_hold" as const,publishAllowed:false as const};}
 if(next.stage!=="evidence"){await guard();await state.pause();return {stage:"runtime_stage_not_enabled" as const,publishAllowed:false as const};}
 const result=await runResearchPipeline({...input,admit:async p=>{await guard();return input.admit(p);},transport:async (...args)=>{await guard();return input.transport(...args);}});
 await guard();
 // Insufficient evidence must not become an approvable checkpoint.
 if(result.stage!=="human_evidence_review"){await state.pause();return {stage:"evidence_hold" as const,publishAllowed:false as const};}
 await state.save("evidence",result);await guard();await state.pause();
 return {stage:"approval_hold" as const,publishAllowed:false as const};
 }finally{clearInterval(timer);if(pending)await pending;}
}
