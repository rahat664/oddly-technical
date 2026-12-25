import {z} from "zod";
import type {DirectorPlan} from "./director.js";
import {tavilySearch} from "./providers.js";
import type {Admission} from "./gateway.js";
const responseSchema=z.object({results:z.array(z.object({url:z.string().max(2048),title:z.string().max(500),content:z.string().max(20000)})).max(5)});
export type EvidenceCandidate={url:string;title:string;excerpt:string;query:string;status:"unverified"};
export async function discoverEvidence(plan:DirectorPlan,admit:Admission,transport:typeof fetch=fetch):Promise<EvidenceCandidate[]> {
 const queries=[...new Set(plan.researchQueries.map(q=>q.trim()))];
 if(queries.length<1||queries.length>5) throw new Error("invalid_research_plan");
 const candidates=new Map<string,EvidenceCandidate>();
 for(const query of queries){
  const result=responseSchema.parse(await tavilySearch(query,admit,transport));
  for(const item of result.results){
   let url:URL;try{url=new URL(item.url);}catch{continue;}
   if(url.protocol!=="https:"||url.username||url.password) continue;
   url.hash="";
   if(!candidates.has(url.href)) candidates.set(url.href,{url:url.href,title:item.title,excerpt:item.content,query,status:"unverified"});
  }
 }
 return [...candidates.values()];
}
