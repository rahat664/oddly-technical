import {CloudGateway} from "./gateway.js";
import type {CloudProvider,Admission} from "./gateway.js";
import {planShort} from "./director.js";
import {discoverEvidence} from "./research-agent.js";
import {captureSource} from "./source-verification.js";
import {founderApprovedRegistry} from "./trusted-publishers.js";
import {independentReview} from "./independent-review.js";
import {draftScript} from "./script-writer.js";
import {reviewScript} from "./script-quality.js";
import {planVisuals} from "./visual-agent.js";
import {draftMetadata} from "./seo-agent.js";
export async function runResearchPipeline(input:{brief:string;primary:CloudProvider;secondary:CloudProvider;admit:Admission;transport:typeof fetch}){
 const {primary,secondary,admit,transport}=input;
 if(!["groq","gemini"].includes(primary.name)||!["groq","gemini","cloudflare"].includes(secondary.name)||primary.name===secondary.name)throw new Error("independent_provider_required");
 const gateway=new CloudGateway(secondary.name==="cloudflare"?[primary]:[primary,secondary],admit);
 const plan=await planShort(gateway,input.brief);
 const candidates=await discoverEvidence(plan,admit,transport);
 const sources=[];
 for(const c of candidates.filter(c=>founderApprovedRegistry.some(p=>p.origin===new URL(c.url).origin)).slice(0,10)){
 try{sources.push(await captureSource(c,founderApprovedRegistry,transport));}catch{/* unavailable sources cannot count as evidence */}
 }
 if(new Set(sources.map(s=>s.publisher)).size<2)return {stage:"evidence_hold" as const,plan,sources,publishAllowed:false as const};
 const review=await independentReview(primary,secondary,admit,plan.claimsToVerify,sources,founderApprovedRegistry);
 return {stage:review.agreed?"human_evidence_review":"evidence_hold",plan,sources,review,publishAllowed:false as const};
}
// This composition is for synthetic qualification only. Persistent authenticated approval is not implemented.
export async function runDraftFixture(gateway:CloudGateway,topic:string,claims:readonly string[],urls:readonly string[],fixtureApproval:{approved:boolean;mode:"draft_only"}){
 if(process.env.ODDLY_SYNTHETIC_FIXTURE!=="enabled")throw new Error("fixture_only");
 const script=await draftScript(gateway,topic,claims,fixtureApproval);
 const quality=await reviewScript(gateway,script.draft.segments,claims);
 if(!quality.candidatePassed)return {stage:"script_hold" as const,script,quality,publishAllowed:false as const};
 const narration=script.draft.segments.map(s=>s.narration);
 const visuals=await planVisuals(gateway,narration);
 const metadata=await draftMetadata(gateway,topic,narration.join(" "),urls);
 return {stage:"draft_review" as const,script,quality,visuals,metadata,publishAllowed:false as const};
}
