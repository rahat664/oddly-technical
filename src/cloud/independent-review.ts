import {CloudGateway} from "./gateway.js";
import type {CloudProvider,Admission} from "./gateway.js";
import {adjudicateEvidence} from "./evidence-adjudication.js";
import type {SourceCapture,TrustedSource} from "./source-verification.js";
export async function independentReview(primary:CloudProvider,secondary:CloudProvider,admit:Admission,claims:readonly string[],sources:readonly SourceCapture[],registry:readonly TrustedSource[]){
 if(!["groq","gemini"].includes(primary.name)||!["groq","gemini","cloudflare"].includes(secondary.name)||primary.name===secondary.name)throw new Error("independent_provider_required");
 const first=await adjudicateEvidence(new CloudGateway([primary],admit),claims,sources,registry);
 const second=await adjudicateEvidence(new CloudGateway([secondary],admit),claims,sources,registry);
 const agreed=claims.every((_,i)=>[first,second].every(r=>r.reviews.some(x=>x.claimIndex===i&&x.verdict==="candidate_supported")));
 return {first,second,agreed,scriptAllowed:false as const,requiresHumanApproval:true as const};
}
