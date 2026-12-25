export type SourcePolicyBase={id:string;version:number;sha256:string};
export type SourcePolicyConflict={current:SourcePolicyBase|null};
export type SourcePolicyDraft={
  base:SourcePolicyBase|null;
  rulesJson:string;
  baseRulesJson:string;
  discoveryEnabled:boolean;
  baseDiscoveryEnabled:boolean;
  maxUrlsPerJob:number;
  baseMaxUrlsPerJob:number;
  maxDistinctHostsPerJob:number;
  baseMaxDistinctHostsPerJob:number;
  rationale:string;
  dirty:boolean;
  conflict:SourcePolicyConflict|null;
};
export function shouldShowSourcePolicyEditor(candidate:any,draft:SourcePolicyDraft):boolean{
  return !candidate||candidate.approvalStatus==="REVOKED"||draft.dirty;
}
export function canCreateSourcePolicyRevision(candidate:any,activePolicy:any,draft:SourcePolicyDraft):boolean{
  if((candidate&&candidate.approvalStatus!=="REVOKED")||!activePolicy||!draft.dirty||draft.conflict||!draft.base)return false;
  const active=sourcePolicyBase(activePolicy);
  return !!active&&draft.base.id===active.id&&draft.base.version===active.version&&draft.base.sha256===active.sha256;
}
function normalize(value:any):any{return Array.isArray(value)?value.map(normalize):value&&typeof value==="object"?Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalize(value[key])])):value;}
function canonical(value:any):string{return JSON.stringify(normalize(value));}

export function sourcePolicyBase(policy:any):SourcePolicyBase|null{
  return policy&&typeof policy.id==="string"&&Number.isInteger(policy.version)&&typeof policy.sha256==="string"
    ?{id:policy.id,version:policy.version,sha256:policy.sha256}:null;
}
export function createSourcePolicyDraft(policy:any):SourcePolicyDraft{
  const source=policy?.definition?.automaticResearchSources;
  const rulesJson=JSON.stringify(source?.rules??[],null,2),discoveryEnabled=source?.discovery?.enabled===true,maxUrlsPerJob=source?.discovery?.maxUrlsPerJob??16,maxDistinctHostsPerJob=source?.discovery?.maxDistinctHostsPerJob??8;
  return {base:sourcePolicyBase(policy),rulesJson,baseRulesJson:rulesJson,discoveryEnabled,baseDiscoveryEnabled:discoveryEnabled,
    maxUrlsPerJob,baseMaxUrlsPerJob:maxUrlsPerJob,maxDistinctHostsPerJob,baseMaxDistinctHostsPerJob:maxDistinctHostsPerJob,
    rationale:"",dirty:false,conflict:null};
}
export function parseStoredSourcePolicyDraft(raw:string|null):SourcePolicyDraft|null{
  if(!raw)return null;
  try{
    const value=JSON.parse(raw);
    if(!value||typeof value!=="object"||typeof value.rulesJson!=="string"||typeof value.baseRulesJson!=="string"||typeof value.discoveryEnabled!=="boolean"||typeof value.baseDiscoveryEnabled!=="boolean"||
      !Number.isInteger(value.maxUrlsPerJob)||!Number.isInteger(value.baseMaxUrlsPerJob)||!Number.isInteger(value.maxDistinctHostsPerJob)||!Number.isInteger(value.baseMaxDistinctHostsPerJob)||typeof value.rationale!=="string"||
      typeof value.dirty!=="boolean"||!value.base||typeof value.base.id!=="string"||!Number.isInteger(value.base.version)||typeof value.base.sha256!=="string")return null;
    return {...value,conflict:null} as SourcePolicyDraft;
  }catch{return null;}
}
export function mergeSourcePolicyDraft(current:SourcePolicyDraft,nextPolicy:any):SourcePolicyDraft{
  const nextBase=sourcePolicyBase(nextPolicy);
  if(!nextBase){if(!current.base)return current;if(current.dirty){if(current.conflict&&current.conflict.current===null)return current;return {...current,conflict:{current:null}};}return createSourcePolicyDraft(null);}
  if(!current.base)return createSourcePolicyDraft(nextPolicy);
  const same=current.base.id===nextBase.id&&current.base.version===nextBase.version&&current.base.sha256===nextBase.sha256;
  if(same)return current;
  if(current.dirty){if(current.conflict?.current?.id===nextBase.id&&current.conflict.current.version===nextBase.version&&current.conflict.current.sha256===nextBase.sha256)return current;return {...current,conflict:{current:nextBase}};}
  return createSourcePolicyDraft(nextPolicy);
}
export function editSourcePolicyDraft(current:SourcePolicyDraft,patch:Partial<Pick<SourcePolicyDraft,"rulesJson"|"discoveryEnabled"|"maxUrlsPerJob"|"maxDistinctHostsPerJob"|"rationale">>):SourcePolicyDraft{
  const next={...current,...patch};
  next.dirty=next.rulesJson!==next.baseRulesJson||next.discoveryEnabled!==next.baseDiscoveryEnabled||next.maxUrlsPerJob!==next.baseMaxUrlsPerJob||next.maxDistinctHostsPerJob!==next.baseMaxDistinctHostsPerJob||next.rationale.length>0;
  return next;
}
export function addExactSourceRule(rulesJson:string,rule:Record<string,unknown>):{rulesJson:string;added:boolean}{
  const rules=JSON.parse(rulesJson);if(!Array.isArray(rules))throw new Error("Source rules must be a JSON array");
  const existing=rules.find(item=>item&&typeof item==="object"&&item.id===rule.id);
  if(existing){if(canonical(existing)!==canonical(rule))throw new Error("A different rule already uses this source rule ID; review it before replacing anything");return {rulesJson,added:false};}
  return {rulesJson:JSON.stringify([...rules,rule],null,2),added:true};
}
export function buildSourcePolicyRevisionDefinition(baseDefinition:any,draft:SourcePolicyDraft){
  if(draft.conflict)throw new Error("Active source policy changed while the local draft was dirty; resolve the conflict before creating a revision");
  let rules:unknown;try{rules=JSON.parse(draft.rulesJson)}catch{throw new Error("Source rules JSON is invalid")}
  if(!Array.isArray(rules))throw new Error("Source rules must be a JSON array");
  const automaticResearchSources={enabled:rules.length>0||draft.discoveryEnabled,rules,
    discovery:{enabled:draft.discoveryEnabled,maxUrlsPerJob:draft.maxUrlsPerJob,maxDistinctHostsPerJob:draft.maxDistinctHostsPerJob,unclassifiedFetchOnly:true}};
  if(canonical(automaticResearchSources)===canonical(baseDefinition?.automaticResearchSources))throw new Error("No source-policy definition changes to create; the revision would be a no-op");
  return {...baseDefinition,automaticEditorialApprovals:{enabled:false,stages:[]},automaticResearchSources};
}
