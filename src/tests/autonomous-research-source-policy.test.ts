import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { initializeOperatorAuthSchema, bootstrapLocalAdministrator } from "../operator/api/auth.js";
import { initializeAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { initializeAutonomousEditorialProgressionSchema, activateAutonomousEditorialPolicy } from "../core/autonomous-editorial-progression.js";
import { AUTONOMOUS_POLICY_TEMPLATE, createAutonomousEditorialPolicy, decideAutonomousEditorialPolicy } from "../core/autonomous-production.js";
import { createJob } from "../db/jobs.js";
import { previewResearchEffectiveUrlPermission, researchEffectiveUrlPermission } from "../core/research-effective-permission.js";
import { AutonomousResearchSourceRuleSchema, AutonomousResearchSourcesSchema, buildApprovedPolicySourceSeeds, extendAuthorityRegistryWithAutonomousRules, getActiveAutonomousResearchSourcePolicy, matchAutonomousResearchSourceRule } from "../core/autonomous-research-source-policy.js";
import { classifyResearchClaim,classifyResearchSource } from "../core/research-classification.js";
import { AuthorityRegistrySchema,loadAuthorityRegistry } from "../core/source-authority-registry.js";
import { loadResearchVerificationPolicy } from "../core/research-policy.js";

const rule={id:"airbus-window",host:"safetyfirst.airbus.com",pathMatch:"exact" as const,pathPrefix:"/under-the-spotlights/",queryParameters:{"airbus-iframe":"true","airbus-post":"2055"},sourceType:"official_first_party" as const,tier:"A" as const,publisher:"Airbus",appliesTo:["aircraft cabin window construction"],topicTerms:["airplane windows"],topicContextTerms:["airplane windows"],claimTerms:["outer pane","cabin pressure"]};
const supplierRule={id:"trelleborg-extrusion-bleed-hole",host:"www.trelleborg.com",pathMatch:"exact" as const,pathPrefix:"/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf",queryParameters:{openpdf:"1",rev:"543f427fa3464f968117953004383f8d?"},sourceType:"supplier_technical" as const,tier:"B" as const,publisher:"Trelleborg Aerospace",appliesTo:["Trelleborg's center-pane bleed-hole description; excludes universal aircraft construction and pane-load claims"],topicTerms:["airplane windows"],topicContextTerms:["airplane windows"],claimTerms:["bleed hole","center pane","pressure differential"]};

test("supplier technical authority is Tier B and bound to exact topic, URL, and claims",()=>{
 assert.equal(supplierRule.appliesTo[0]!.length,110);
 assert.equal(AutonomousResearchSourceRuleSchema.safeParse(supplierRule).success,true);
 assert.equal(AutonomousResearchSourceRuleSchema.safeParse({...supplierRule,tier:"A"}).success,false);
 assert.equal(AutonomousResearchSourceRuleSchema.safeParse({...supplierRule,tier:"B",pathMatch:"prefix"}).success,false);
 assert.equal(AutonomousResearchSourceRuleSchema.safeParse({...rule,tier:"B"}).success,false,"official first-party Tier A remains mandatory");
 const supplierPolicyRules=[supplierRule];const exact="https://www.trelleborg.com/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf?openpdf=1&rev=543f427fa3464f968117953004383f8d%3F";
 assert.equal(matchAutonomousResearchSourceRule(supplierPolicyRules,exact,"Why airplane windows have a tiny hole")?.id,supplierRule.id);
 assert.equal(matchAutonomousResearchSourceRule(supplierPolicyRules,exact.replace("openpdf=1","openpdf=0"),"Why airplane windows have a tiny hole"),undefined);
 assert.equal(matchAutonomousResearchSourceRule(supplierPolicyRules,exact,"How QR codes work"),undefined);
 assert.equal(matchAutonomousResearchSourceRule(supplierPolicyRules,exact.replace(".pdf?",".pdf/extra?"),"Why airplane windows have a tiny hole"),undefined);
 const registry=extendAuthorityRegistryWithAutonomousRules(loadAuthorityRegistry(),supplierPolicyRules);
 assert.equal(AuthorityRegistrySchema.safeParse(registry).success,true);
 const source={id:"supplier",job_id:"job",url:exact,canonical_url:null,title:"Extrusion profile brochure",publisher:"Trelleborg Aerospace",publication_date:null,content_text:"The center-pane bleed hole description applies to this extrusion profile.",content_sha256:"d".repeat(64),fetched_at:new Date().toISOString(),metadata_json:null};
 const classified=classifyResearchSource(source,"Why airplane windows have a tiny hole",registry);
 assert.equal(classified.authorityKind,"supplier_technical");assert.equal(classified.sourceTier,"B");assert.equal(classified.classificationStatus,"classified");assert.equal(classified.factors.primaryScope,false);
 assert.equal(classifyResearchSource({...source,url:exact.replace("openpdf=1","openpdf=0"),canonical_url:null},"Why airplane windows have a tiny hole",registry).sourceTier,null);
 assert.equal(classifyResearchSource({...source,url:exact.replace(".pdf?",".pdf/extra?"),canonical_url:null},"Why airplane windows have a tiny hole",registry).sourceTier,null);
 assert.equal(classifyResearchSource(source,"How QR codes work",registry).sourceTier,null);
 const claim={id:"c",source_id:source.id,job_id:source.job_id,extraction_id:"x",source_sha256:source.content_sha256,claim_text:"Trelleborg describes a center-pane bleed hole.",evidence_text:"The center-pane bleed hole description applies to this extrusion profile.",importance:3,evidence_verified:1};
 assert.equal(classifyResearchClaim(claim,classified,loadResearchVerificationPolicy(),"Why airplane windows have a tiny hole").authorityScopeMatched,true);
 assert.equal(classifyResearchClaim({...claim,claim_text:"Aircraft outer panes always carry the full cabin pressure load."},classified,loadResearchVerificationPolicy(),"Why airplane windows have a tiny hole").authorityScopeMatched,false);
 assert.equal(AuthorityRegistrySchema.safeParse({version:"test",domains:{"www.trelleborg.com":{publisher:"Trelleborg",authority_kind:"supplier_technical",tier:"A",applies_to:["technical docs"],scoped_rules:[]}}}).success,false);
 assert.equal(AuthorityRegistrySchema.safeParse({version:"test",domains:{"www.trelleborg.com":{publisher:"Trelleborg",authority_kind:"supplier_technical",tier:"B",applies_to:["technical docs"]}}}).success,false);
});

test("approved policy seeds include exact topic-matched sources and exclude unrelated named investigations",()=>{
 const incident={...rule,id:"aaib-a321-case",host:"www.gov.uk",pathPrefix:"/aaib-reports/aaib-investigation-to-airbus-a321-253nx-g-oatw",queryParameters:{},publisher:"AAIB",appliesTo:["specific incident investigation A321-253NX"]};
 const seeds=buildApprovedPolicySourceSeeds([rule,incident],"Why airplane windows have a tiny hole");
 assert.equal(seeds.length,1);assert.equal(seeds[0]!.url,"https://safetyfirst.airbus.com/under-the-spotlights/?airbus-iframe=true&airbus-post=2055");
 const caseSeeds=buildApprovedPolicySourceSeeds([incident],"Airplane windows in the A321-253NX investigation");
 assert.equal(caseSeeds.length,1);assert.match(caseSeeds[0]!.url,/www\.gov\.uk\/aaib-reports/u);
});

test("scoped autonomous source rules default off, require approved activation, and bind exact HTTPS host/path/topic",async()=>{
 assert.deepEqual(AutonomousResearchSourcesSchema.parse({enabled:false,rules:[]}).discovery,{enabled:false,maxUrlsPerJob:16,maxDistinctHostsPerJob:8,unclassifiedFetchOnly:true});
 const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const operator=await bootstrapLocalAdministrator(db,"source-policy-admin","source-policy-test-password");initializeAutonomousProductionSchema(db);initializeAutonomousEditorialProgressionSchema(db);
 try{
  const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Why Airplane Windows Have a Tiny Hole"});
  assert.deepEqual(researchEffectiveUrlPermission(db,job.id,"research-run","https://safetyfirst.airbus.com/under-the-spotlights/?x=1"),{status:"approval_required",reason:"domain_not_allowed"});
  const definition={...AUTONOMOUS_POLICY_TEMPLATE,automaticEditorialApprovals:{enabled:true,stages:["topic_approval" as const]},automaticResearchSources:{enabled:true,rules:[rule]}};
  const policy=createAutonomousEditorialPolicy(db,operator,definition);
  assert.equal(getActiveAutonomousResearchSourcePolicy(db),null);
  decideAutonomousEditorialPolicy(db,operator,{policyId:policy.id,version:policy.version,decision:"approved",rationale:"Review exact source authority and scoped paths."});
  assert.equal(getActiveAutonomousResearchSourcePolicy(db),null,"approval alone must not activate network trust");
  activateAutonomousEditorialPolicy(db,operator,{enabled:true,policyId:policy.id,policyVersion:policy.version,rationale:"Activate only the reviewed narrow research rule."});
  assert.ok(getActiveAutonomousResearchSourcePolicy(db),"separately activated exact policy must be readable");
  const permission=researchEffectiveUrlPermission(db,job.id,"research-run","https://safetyfirst.airbus.com/under-the-spotlights/?airbus-iframe=true&airbus-post=2055");
  assert.deepEqual(permission,{status:"allowed",reason:"approved_autonomous_source_rule:airbus-window"});
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run","https://safetyfirst.airbus.com/under-the-spotlights/?airbus-post=2055").status,"approval_required","query parameters are part of the approved source target");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run","https://evil-safetyfirst.airbus.com/under-the-spotlights/anything" ).status,"approval_required");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run","https://safetyfirst.airbus.com/other-path/" ).status,"approval_required");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run","http://safetyfirst.airbus.com/under-the-spotlights/" ).status,"blocked_by_policy");
  const events=db.prepare("SELECT type,payload_json FROM events WHERE job_id=? AND type='autonomous_source_rule_matched'").all(job.id) as any[];
  assert.ok(events.length>=1);assert.ok(events.every(event=>!event.payload_json.includes("airbus-iframe")));
  const active=getActiveAutonomousResearchSourcePolicy(db)!;const registry=extendAuthorityRegistryWithAutonomousRules(loadAuthorityRegistry(),active.rules);
  const classified=classifyResearchSource({id:"source",job_id:job.id,url:"https://safetyfirst.airbus.com/under-the-spotlights/?airbus-iframe=true&airbus-post=2055",canonical_url:null,title:"Cabin windows",publisher:"Airbus",publication_date:null,content_text:"The outer pane sustains loads. A vent hole lets cabin pressure into the space between panes.",content_sha256:"a".repeat(64),fetched_at:new Date().toISOString(),metadata_json:null},job.topic,registry);
  assert.equal(classified.sourceTier,"A");assert.equal(classified.classificationStatus,"classified");
  const queryMismatch=classifyResearchSource({id:"source-other-query",job_id:job.id,url:"https://safetyfirst.airbus.com/under-the-spotlights/?other=1",canonical_url:null,title:"Cabin windows",publisher:"Airbus",publication_date:null,content_text:"The outer pane sustains loads.",content_sha256:"b".repeat(64),fetched_at:new Date().toISOString(),metadata_json:null},job.topic,registry);
  assert.equal(queryMismatch.sourceTier,null,"source authority is restricted to the approved query tuple too");
  assert.equal(matchAutonomousResearchSourceRule(active.rules,"https://safetyfirst.airbus.com/under-the-spotlights/?airbus-iframe=true&airbus-post=2055",job.topic)?.id,"airbus-window");
  assert.equal(matchAutonomousResearchSourceRule(active.rules,"https://safetyfirst.airbus.com/under-the-spotlights/","Why satellites use solar panels")?.id,undefined);
  assert.throws(()=>AutonomousResearchSourceRuleSchema.parse({...rule,host:"*.airbus.com"}));
  activateAutonomousEditorialPolicy(db,operator,{enabled:false,rationale:"End the exact-source test policy before fetch-only discovery checks."});
  const discoveryPolicy=createAutonomousEditorialPolicy(db,operator,{...AUTONOMOUS_POLICY_TEMPLATE,automaticResearchSources:{enabled:true,rules:[],discovery:{enabled:true,maxUrlsPerJob:2,maxDistinctHostsPerJob:1,unclassifiedFetchOnly:true}}});
  decideAutonomousEditorialPolicy(db,operator,{policyId:discoveryPolicy.id,version:discoveryPolicy.version,decision:"approved",rationale:"Approve bounded fetch-only source admission for test state."});
  activateAutonomousEditorialPolicy(db,operator,{enabled:true,policyId:discoveryPolicy.id,policyVersion:discoveryPolicy.version,rationale:"Activate test-only bounded unclassified discovery."});
  const newSource="https://journal.example.org/paper/one";
  assert.equal(previewResearchEffectiveUrlPermission(db,job.id,"research-run-2",newSource).status,"allowed");
  assert.equal((db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='autonomous_source_candidate_admitted'").get(job.id) as {n:number}).n,0,
      "ranking preview must not reserve or consume a source admission");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run-2",newSource).status,"allowed");
  assert.equal((db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND type='autonomous_source_candidate_admitted'").get(job.id) as {n:number}).n,1,
      "the selected fetch reserves exactly one durable admission");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run-2",newSource).status,"allowed","repeat permission checks reuse the same durable admission");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run-2","https://another.example.net/paper/held").reason,"source_discovery_host_budget_exhausted");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run-2","https://journal.example.org/paper/two").status,"allowed");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"research-run-2","https://journal.example.org/paper/three").reason,"source_discovery_url_budget_exhausted","held candidates do not count against admitted-URL allowance");
  const unclassified=classifyResearchSource({id:"new-source",job_id:job.id,url:newSource,canonical_url:null,title:"New technical paper",publisher:"Journal",publication_date:null,content_text:"A newly discovered technical source with text that has no preapproved source authority.",content_sha256:"c".repeat(64),fetched_at:new Date().toISOString(),metadata_json:null},job.topic,extendAuthorityRegistryWithAutonomousRules(loadAuthorityRegistry(),[]));
  assert.equal(unclassified.sourceTier,null,"fetch permission does not register authority");assert.equal(unclassified.classificationStatus,"needs_review");
  const admission=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='autonomous_source_candidate_admitted'").all(job.id) as {payload_json:string}[];
  assert.ok(admission.length>=1&&admission.every(row=>JSON.parse(row.payload_json).sourceAuthorityGranted===false));
  assert.deepEqual(db.pragma("foreign_key_check"),[]);
 }finally{db.close();}
});
