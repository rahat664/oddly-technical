import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { matchesAuthorityTerms } from "./source-authority-registry.js";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";
import { hasAutonomousResearchSourceRuntimeSchema } from "../db/autonomous-research-source-runtime-schema.js";

export const AutonomousResearchSourceRuleSchema=z.object({
  id:z.string().regex(/^[a-z0-9][a-z0-9_-]{2,63}$/u),
  host:z.string().regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
  pathMatch:z.enum(["exact","prefix"]),pathPrefix:z.string().startsWith("/").max(240).refine(value=>!value.includes("*")&&!value.includes("..")&&!value.includes("?")&&!value.includes("#")),
  queryParameters:z.record(z.string().regex(/^[A-Za-z0-9_.~-]{1,80}$/u),z.string().max(240)).default({}),
  sourceType:z.enum(["official_first_party","authoritative","academic_institutional_technical","supplier_technical"]),
  tier:z.enum(["A","B"]),publisher:z.string().min(2).max(120),
  appliesTo:z.array(z.string().min(2).max(120)).min(1).max(12),
  topicTerms:z.array(z.string().min(2).max(80)).min(1).max(16),
  topicContextTerms:z.array(z.string().min(2).max(80)).min(1).max(16),
  claimTerms:z.array(z.string().min(2).max(100)).min(1).max(24),
}).strict().superRefine((rule,ctx)=>{
  if(rule.sourceType==="official_first_party"&&rule.tier!=="A")ctx.addIssue({code:"custom",message:"First-party policy rules require Tier A"});
  if(rule.sourceType==="supplier_technical"&&rule.tier!=="B")ctx.addIssue({code:"custom",message:"Supplier technical policy rules require Tier B"});
  if(rule.sourceType==="supplier_technical"&&rule.pathMatch!=="exact")ctx.addIssue({code:"custom",message:"Supplier technical policy rules require an exact path"});
});
export const AutonomousSourceDiscoverySchema=z.object({enabled:z.boolean(),maxUrlsPerJob:z.number().int().min(1).max(16),maxDistinctHostsPerJob:z.number().int().min(1).max(8),unclassifiedFetchOnly:z.literal(true)}).strict();
export const AutonomousResearchSourcesSchema=z.object({enabled:z.boolean(),rules:z.array(AutonomousResearchSourceRuleSchema).max(24),discovery:AutonomousSourceDiscoverySchema.default({enabled:false,maxUrlsPerJob:16,maxDistinctHostsPerJob:8,unclassifiedFetchOnly:true})}).strict().superRefine((value,ctx)=>{
  if(value.enabled!== (value.rules.length>0||value.discovery.enabled))ctx.addIssue({code:"custom",message:"Research source policy must have scoped rules or bounded fetch-only discovery, and remain disabled when empty"});
  if(new Set(value.rules.map(rule=>rule.id)).size!==value.rules.length)ctx.addIssue({code:"custom",message:"Research source rule IDs must be unique"});
});
export type AutonomousResearchSourceRule=z.infer<typeof AutonomousResearchSourceRuleSchema>;

export function getAutonomousResearchSourceRuntimeState(db:Database.Database){
  try {
    if (hasAutonomousResearchSourceRuntimeSchema(db)) {
      const row=db.prepare(`SELECT r.enabled,r.policy_id AS policyId,r.policy_version AS policyVersion,r.definition_sha256 AS definitionSha256,
        r.activated_by_operator_id AS activatedByOperatorId,r.activated_at AS activatedAt,p.definition_json AS definitionJson
        FROM autonomous_research_source_runtime r LEFT JOIN autonomous_editorial_policies p ON p.id=r.policy_id AND p.version=r.policy_version WHERE r.id='local'`).get() as any;
      return {schemaReady:true,enabled:row?.enabled===1,policyId:row?.policyId??null,policyVersion:row?.policyVersion??null,definitionSha256:row?.definitionSha256??null,activatedByOperatorId:row?.activatedByOperatorId??null,activatedAt:row?.activatedAt??null,definitionJson:row?.definitionJson??null,source:"dedicated_runtime" as const};
    }
    // Compatibility for installations awaiting the additive runtime migration. This is read-only.
    const row=db.prepare(`SELECT r.enabled,r.policy_id AS policyId,r.policy_version AS policyVersion,r.activated_by_operator_id AS activatedByOperatorId,
      r.activated_at AS activatedAt,p.definition_json AS definitionJson,p.definition_sha256 AS definitionSha256
      FROM autonomous_editorial_runtime r LEFT JOIN autonomous_editorial_policies p ON p.id=r.policy_id AND p.version=r.policy_version WHERE r.id='local'`).get() as any;
    return {schemaReady:false,enabled:row?.enabled===1,policyId:row?.policyId??null,policyVersion:row?.policyVersion??null,definitionSha256:row?.definitionSha256??null,activatedByOperatorId:row?.activatedByOperatorId??null,activatedAt:row?.activatedAt??null,definitionJson:row?.definitionJson??null,source:"legacy_compatibility" as const};
  } catch { return {schemaReady:hasAutonomousResearchSourceRuntimeSchema(db),enabled:false,policyId:null,policyVersion:null,definitionSha256:null,activatedByOperatorId:null,activatedAt:null,definitionJson:null,source:"unavailable" as const}; }
}

export function getActiveAutonomousResearchSourcePolicy(db:Database.Database){
  try{
    const runtime=getAutonomousResearchSourceRuntimeState(db);
    const row=runtime.enabled&&runtime.policyId?{policy_id:runtime.policyId,policy_version:runtime.policyVersion,definition_json:runtime.definitionJson,definition_sha256:runtime.definitionSha256}:null;
    if(!row||!row.definition_json||crypto.createHash("sha256").update(row.definition_json).digest("hex")!==row.definition_sha256)return null;
    const approved=db.prepare(`SELECT 1 FROM autonomous_editorial_policy_events e WHERE e.policy_id=? AND e.policy_version=? AND e.event_type='approved'
      AND NOT EXISTS(SELECT 1 FROM autonomous_editorial_policy_events x WHERE x.policy_id=e.policy_id AND x.policy_version=e.policy_version AND x.event_type='revoked' AND x.created_at>e.created_at) LIMIT 1`).get(row.policy_id,row.policy_version);
    if(!approved)return null;
    const policy=AutonomousResearchSourcesSchema.parse(JSON.parse(row.definition_json).automaticResearchSources);
    if(!policy.enabled)return null;
    return {policyId:row.policy_id as string,policyVersion:row.policy_version as number,policySha256:row.definition_sha256 as string,rules:policy.rules,discovery:policy.discovery};
  }catch{return null;}
}

/**
 * A migration-adopted legacy policy may be deliberately deactivated later. Expose a
 * restoration candidate only when the migration audit proves that this exact,
 * still-approved definition was already active and the legacy runtime still binds it.
 * Restoration remains an explicit, separately audited administrator activation.
 */
export function getLegacyAdoptedSourcePolicyRestorationCandidate(db:Database.Database){
  try{
    if(!hasAutonomousResearchSourceRuntimeSchema(db))return null;
    const source=db.prepare("SELECT enabled FROM autonomous_research_source_runtime WHERE id='local'").get() as {enabled:number}|undefined;
    if(!source||source.enabled!==0)return null;
    const legacy=db.prepare(`SELECT r.enabled,r.policy_id,r.policy_version,p.definition_json,p.definition_sha256
      FROM autonomous_editorial_runtime r JOIN autonomous_editorial_policies p ON p.id=r.policy_id AND p.version=r.policy_version
      WHERE r.id='local' AND r.enabled=1`).get() as any;
    if(!legacy||crypto.createHash("sha256").update(legacy.definition_json).digest("hex")!==legacy.definition_sha256)return null;
    const definition=JSON.parse(legacy.definition_json);
    const sources=AutonomousResearchSourcesSchema.parse(definition.automaticResearchSources);
    if(!sources.enabled||definition.publication?.enabled!==false||definition.automaticEditorialApprovals?.enabled!==false||definition.automaticEditorialApprovals?.stages?.length!==0)return null;
    const approved=db.prepare(`SELECT 1 FROM autonomous_editorial_policy_events e WHERE e.policy_id=? AND e.policy_version=? AND e.event_type='approved'
      AND NOT EXISTS(SELECT 1 FROM autonomous_editorial_policy_events x WHERE x.policy_id=e.policy_id AND x.policy_version=e.policy_version AND x.event_type='revoked' AND x.created_at>e.created_at) LIMIT 1`).get(legacy.policy_id,legacy.policy_version);
    if(!approved)return null;
    const adoptions=db.prepare("SELECT payload_json,created_at FROM autonomous_production_audit WHERE event_type='isolated_source_policy_runtime_migration_succeeded' AND policy_id=? AND policy_version=? ORDER BY created_at DESC,rowid DESC").all(legacy.policy_id,legacy.policy_version) as Array<{payload_json:string;created_at:string}>;
    const adopted=adoptions.some(row=>{try{const value=JSON.parse(row.payload_json);if(value.sourceRuntimeEnabled!==true||value.preservedPolicyId!==legacy.policy_id||value.preservedPolicyVersion!==legacy.policy_version||typeof value.migrationId!=="string")return false;const migration=db.prepare("SELECT status FROM autonomous_production_migrations WHERE id=?").get(value.migrationId) as {status:string}|undefined;return migration?.status==="SUCCEEDED";}catch{return false;}});
    if(!adopted)return null;
    const deactivated=db.prepare("SELECT payload_json,created_at FROM autonomous_production_audit WHERE event_type='research_source_policy_deactivated' AND policy_id=? AND policy_version=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(legacy.policy_id,legacy.policy_version) as {payload_json:string;created_at:string}|undefined;
    if(!deactivated)return null;
    const payload=JSON.parse(deactivated.payload_json);
    if(payload.enabled!==false||payload.definitionSha256!==legacy.definition_sha256||!adoptions.some(row=>row.created_at<deactivated.created_at))return null;
    return {policyId:legacy.policy_id as string,policyVersion:legacy.policy_version as number,definitionSha256:legacy.definition_sha256 as string,definition,reason:"previously_active_legacy_policy_explicitly_deactivated" as const};
  }catch{return null;}
}

export function activateAutonomousResearchSourcePolicy(db:Database.Database,actor:OperatorPrincipal,input:{enabled:boolean;policyId?:string;policyVersion?:number;definitionSha256?:string;expectedCurrentPolicyId?:string|null;expectedCurrentPolicyVersion?:number|null;expectedCurrentDefinitionSha256?:string|null;rationale:string},now=new Date()) {
  if(actor.role!=="admin")throw new Error("administrator_required");
  assertActiveOperator(db,actor);
  if(!hasAutonomousResearchSourceRuntimeSchema(db))throw new Error("autonomous_research_source_runtime_schema_unavailable");
  const rationale=input.rationale.trim();if(rationale.length<12||rationale.length>1000)throw new Error("autonomous_source_activation_rationale_invalid");
  if(typeof input.enabled!=="boolean")throw new Error("autonomous_source_activation_invalid");
  return db.transaction(()=>{
    const current=db.prepare("SELECT enabled,policy_id,policy_version,definition_sha256 FROM autonomous_research_source_runtime WHERE id='local'").get() as any;
    if((current.policy_id??null)!==(input.expectedCurrentPolicyId??null)||(current.policy_version??null)!==(input.expectedCurrentPolicyVersion??null)||(current.definition_sha256??null)!==(input.expectedCurrentDefinitionSha256??null))throw new Error("autonomous_source_activation_stale_current_binding");
    let selected:any=null;
    if(input.enabled){
      if(!input.policyId||!Number.isInteger(input.policyVersion)||!input.definitionSha256)throw new Error("approved_source_policy_binding_required");
      selected=db.prepare("SELECT id,version,definition_json,definition_sha256 FROM autonomous_editorial_policies WHERE id=? AND version=?").get(input.policyId,input.policyVersion) as any;
      if(!selected)throw new Error("autonomous_policy_not_found");
      if(selected.definition_sha256!==input.definitionSha256||crypto.createHash("sha256").update(selected.definition_json).digest("hex")!==selected.definition_sha256)throw new Error("autonomous_policy_hash_mismatch");
      const definition=JSON.parse(selected.definition_json);
      if(definition.publication?.enabled!==false)throw new Error("autonomous_policy_attempts_unsupported_authority");
      if(definition.automaticEditorialApprovals?.enabled!==false||!Array.isArray(definition.automaticEditorialApprovals?.stages)||definition.automaticEditorialApprovals.stages.length!==0)throw new Error("source_activation_requires_source_only_policy");
      const sources=AutonomousResearchSourcesSchema.parse(definition.automaticResearchSources);
      if(!sources.enabled)throw new Error("source_policy_not_enabled");
      const approved=db.prepare(`SELECT 1 FROM autonomous_editorial_policy_events e WHERE e.policy_id=? AND e.policy_version=? AND e.event_type='approved'
        AND NOT EXISTS(SELECT 1 FROM autonomous_editorial_policy_events x WHERE x.policy_id=e.policy_id AND x.policy_version=e.policy_version AND x.event_type='revoked' AND x.created_at>e.created_at) LIMIT 1`).get(selected.id,selected.version);
      if(!approved)throw new Error("autonomous_source_policy_not_approved");
      const revision=db.prepare("SELECT payload_json FROM autonomous_production_audit WHERE event_type='research_source_policy_revision_created' AND policy_id=? AND policy_version=? LIMIT 1").get(selected.id,selected.version) as {payload_json:string}|undefined;
      const hasPriorActivation=db.prepare("SELECT 1 FROM autonomous_production_audit WHERE event_type IN('research_source_policy_activated','research_source_policy_deactivated') LIMIT 1").get();
      if(hasPriorActivation&&!revision){const restorable=getLegacyAdoptedSourcePolicyRestorationCandidate(db);if(!restorable||restorable.policyId!==selected.id||restorable.policyVersion!==selected.version||restorable.definitionSha256!==selected.definition_sha256)throw new Error("autonomous_source_policy_revision_record_required");}
      if(revision){const latest=(db.prepare("SELECT MAX(p.version) AS version FROM autonomous_editorial_policies p JOIN autonomous_production_audit a ON a.policy_id=p.id AND a.policy_version=p.version AND a.event_type='research_source_policy_revision_created'").get() as any).version;if(latest!==selected.version)throw new Error("autonomous_source_policy_revision_stale");const base=JSON.parse(revision.payload_json);if(base.basePolicyId!==current.policy_id||base.basePolicyVersion!==current.policy_version||base.baseDefinitionSha256!==current.definition_sha256)throw new Error("autonomous_source_policy_revision_stale_base");}
      if(current.enabled===1&&current.policy_id===selected.id&&current.policy_version===selected.version&&current.definition_sha256===selected.definition_sha256)throw new Error("autonomous_source_policy_already_active");
    } else if(current.enabled!==1) throw new Error("autonomous_source_policy_not_active");
    db.prepare(`UPDATE autonomous_research_source_runtime SET enabled=?,policy_id=?,policy_version=?,definition_sha256=?,activated_by_operator_id=?,activated_at=?,updated_at=? WHERE id='local'`)
      .run(input.enabled?1:0,input.enabled?selected.id:null,input.enabled?selected.version:null,input.enabled?selected.definition_sha256:null,input.enabled?actor.id:null,input.enabled?now.toISOString():null,now.toISOString());
    db.prepare(`INSERT INTO autonomous_production_audit(id,event_type,actor_kind,actor_id,policy_id,policy_version,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(),input.enabled?"research_source_policy_activated":"research_source_policy_deactivated","operator",actor.id,input.enabled?selected.id:current.policy_id,input.enabled?selected.version:current.policy_version,JSON.stringify({enabled:input.enabled,rationale,definitionSha256:input.enabled?selected.definition_sha256:current.definition_sha256,machineEditorialProgressionChanged:false,autonomousSchedulingChanged:false,providerPublicationEnabled:false}),now.toISOString());
    return {enabled:input.enabled,policyId:input.enabled?selected.id:null,policyVersion:input.enabled?selected.version:null,definitionSha256:input.enabled?selected.definition_sha256:null,activatedAt:input.enabled?now.toISOString():null};
  }).immediate();
}

export function matchAutonomousResearchSourceRule(rules:AutonomousResearchSourceRule[],rawUrl:string,topic:string){
  let url:URL;try{url=new URL(rawUrl);}catch{return undefined;}
  if(url.protocol!=="https:"||url.username||url.password||url.port||url.hash)return undefined;
  const host=url.hostname.toLowerCase().replace(/\.$/u,"");
  const pathPrefix=(rule:AutonomousResearchSourceRule)=>rule.pathPrefix.length>1?rule.pathPrefix.replace(/\/+$/u,""):"/";
  const pathMatches=(rule:AutonomousResearchSourceRule)=>{
    const observed=url.pathname.replace(/\/+$/u,"")||"/";
    const expected=pathPrefix(rule);
    return observed===expected||rule.pathMatch==="prefix"&&(expected==="/"||observed.startsWith(`${expected}/`));
  };
  const queryMatches=(rule:AutonomousResearchSourceRule)=>{
    const observed=[...url.searchParams.entries()].sort(([ak,av],[bk,bv])=>ak.localeCompare(bk)||av.localeCompare(bv));
    const expected=Object.entries(rule.queryParameters).sort(([ak,av],[bk,bv])=>ak.localeCompare(bk)||av.localeCompare(bv));
    return observed.length===expected.length&&observed.every(([key,value],index)=>key===expected[index]?.[0]&&value===expected[index]?.[1]);
  };
  return rules.find(rule=>host===rule.host&&
    pathMatches(rule)&&
    queryMatches(rule)&&
    matchesAuthorityTerms(topic,rule.topicTerms)&&matchesAuthorityTerms(topic,rule.topicContextTerms));
}

/** Build exact, topic-matched URLs from active policy rules; this does not grant authority outside each rule. */
export function buildApprovedPolicySourceSeeds(rules:AutonomousResearchSourceRule[],topic:string){
  const normalizedTopic=topic.toUpperCase();
  return rules.flatMap(rule=>{
    // A scoped incident source must not be used as a general technical explainer.
    const scope=rule.appliesTo.join(" ");
    const identifiers=scope.match(/\b[A-Z][A-Z0-9]{1,}(?:-[A-Z0-9]+)*\b/gu)??[];
    if(/\b(?:named|specific|incident|investigation)\b/iu.test(scope)&&identifiers.some(id=>!normalizedTopic.includes(id)))return [];
    const url=new URL(`https://${rule.host}${rule.pathPrefix}`);
    for(const [key,value] of Object.entries(rule.queryParameters))url.searchParams.set(key,value);
    if(!matchAutonomousResearchSourceRule(rules,url.href,topic))return [];
    return [{url:url.href,ruleId:rule.id,publisher:rule.publisher,tier:rule.tier,sourceType:rule.sourceType}];
  });
}

/** Adds only currently approved and activated, exact-host/path authority rules to the in-memory registry snapshot. */
export function extendAuthorityRegistryWithAutonomousRules<T extends {version:string;domains:Record<string,any>}>(registry:T,rules:AutonomousResearchSourceRule[]):T{
  const domains={...registry.domains};
  const byHost=new Map<string,AutonomousResearchSourceRule[]>();
  for(const rule of rules)byHost.set(rule.host,[...(byHost.get(rule.host)??[]),rule]);
  for(const [host,hostRules] of byHost){
    const rule=hostRules[0]!;
    const scoped_rules=hostRules.map(scoped=>{
      const scopedPath=scoped.pathPrefix.length>1?scoped.pathPrefix.replace(/\/+$/u,""):"/";
      const query=new URLSearchParams(Object.entries(scoped.queryParameters).sort(([a],[b])=>a.localeCompare(b))).toString();
      return {authority_kind:scoped.sourceType,tier:scoped.tier,publisher:scoped.publisher,applies_to:scoped.appliesTo,
        topic_terms:scoped.topicTerms,topic_context_terms:scoped.topicContextTerms,claim_terms:scoped.claimTerms,
        ...(scoped.pathMatch==="exact"?{path_exact:[scopedPath],query_exact:[query]}:{path_prefixes:[scopedPath],query_exact:[query]})};
    });
    domains[host]={publisher:rule.publisher,authority_kind:rule.sourceType,tier:rule.tier,applies_to:rule.appliesTo,
      topic_terms:rule.topicTerms,topic_context_terms:rule.topicContextTerms,claim_terms:rule.claimTerms,scoped_rules};
  }
  return {...registry,version:`${registry.version}+approved-autonomous-rules`,domains};
}
