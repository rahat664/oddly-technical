import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { initializeOperatorAuthSchema,bootstrapLocalAdministrator,createOperatorSession } from "../operator/api/auth.js";
import { initializeAutonomousProductionSchema } from "../db/autonomous-production-schema.js";
import { isAutonomousEditorialStageActivated } from "../db/autonomous-editorial-schema.js";
import { initializeAutonomousEditorialProgressionSchema } from "../core/autonomous-editorial-progression.js";
import { hasAutonomousResearchSourceRuntimeSchema,initializeAutonomousResearchSourceRuntimeSchema } from "../db/autonomous-research-source-runtime-schema.js";
import { AUTONOMOUS_POLICY_TEMPLATE,cancelAutonomousResearchSourcePolicyDraft,createAutonomousEditorialPolicy,createAutonomousResearchSourcePolicyRevision,decideAutonomousEditorialPolicy,getAutonomousEditorialPolicy } from "../core/autonomous-production.js";
import { activateAutonomousResearchSourcePolicy,buildApprovedPolicySourceSeeds,getActiveAutonomousResearchSourcePolicy,getLegacyAdoptedSourcePolicyRestorationCandidate,matchAutonomousResearchSourceRule } from "../core/autonomous-research-source-policy.js";
import { researchEffectiveUrlPermission } from "../core/research-effective-permission.js";
import { createJob } from "../db/jobs.js";
import { createOperatorServer } from "../operator/api/server.js";

const password="source-version-test-password";
const airbus={id:"airbus-window",host:"safetyfirst.airbus.com",pathMatch:"exact" as const,pathPrefix:"/under-the-spotlights/",queryParameters:{"airbus-iframe":"true","airbus-post":"2055"},sourceType:"official_first_party" as const,tier:"A" as const,publisher:"Airbus Safety First",appliesTo:["typical aircraft cabin window pane and vent-hole construction"],topicTerms:["airplane windows"],topicContextTerms:["airplane windows"],claimTerms:["outer pane","inner pane","vent hole","cabin pressure"]};
const trelleborg={id:"trelleborg-extrusion-bleed-hole",host:"www.trelleborg.com",pathMatch:"exact" as const,pathPrefix:"/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf",queryParameters:{openpdf:"1",rev:"543f427fa3464f968117953004383f8d?"},sourceType:"supplier_technical" as const,tier:"B" as const,publisher:"Trelleborg Aerospace",appliesTo:["Trelleborg's center-pane bleed-hole description; excludes universal aircraft construction and pane-load claims"],topicTerms:["airplane windows"],topicContextTerms:["airplane windows"],claimTerms:["bleed hole","center pane","pressure differential"]};

async function fixture(){const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const operator=await bootstrapLocalAdministrator(db,"source-version-admin",password);initializeAutonomousProductionSchema(db);initializeAutonomousEditorialProgressionSchema(db);return{db,operator}}
function definition(rules:any[],maxUrls=16,maxHosts=8){return{...AUTONOMOUS_POLICY_TEMPLATE,automaticResearchSources:{enabled:true,rules,discovery:{enabled:true,maxUrlsPerJob:maxUrls,maxDistinctHostsPerJob:maxHosts,unclassifiedFetchOnly:true}}}}
function approve(db:Database.Database,operator:any,p:any,hash=p.sha256){return decideAutonomousEditorialPolicy(db,operator,{policyId:p.id,version:p.version,decision:"approved",rationale:"Reviewed this exact immutable source policy definition.",expectedDefinitionSha256:hash})}

test("source-only revisions preserve active v1, quotas, history and human editorial gates",async()=>{
 const f=await fixture();const {db,operator}=f;
 try{
  const v1=createAutonomousEditorialPolicy(db,operator,definition([airbus],4,2));approve(db,operator,v1);initializeAutonomousResearchSourceRuntimeSchema(db);
  const activated1=activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:v1.id,policyVersion:v1.version,definitionSha256:v1.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Activate only the approved v1 research source rules."});
  assert.equal(activated1.enabled,true);assert.equal(getActiveAutonomousResearchSourcePolicy(db)?.policyId,v1.id);
  const job=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Why airplane windows have a tiny hole"});
  assert.equal(researchEffectiveUrlPermission(db,job.id,"attempt-v1","https://research.example.org/window/one").status,"allowed");
  assert.throws(()=>createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus],4,2)}),/noop_revision/);
  assert.throws(()=>createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:{...definition([airbus,trelleborg],4,2),automaticEditorialApprovals:{enabled:true,stages:["topic_approval"]}}}),/source_only_revision_cannot_enable_machine_editorial/);
  assert.throws(()=>createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus,trelleborg],16,8)}),/source_revision_cannot_expand_admission_limits/);
  assert.throws(()=>createAutonomousResearchSourcePolicyRevision(db,{...operator,role:"operator" as any},{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus,trelleborg],4,2)}),/identity is invalid/);
  assert.throws(()=>createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:"0".repeat(64),definition:definition([airbus,trelleborg],4,2)}),/base_is_not_current/);
  const v2=createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus,trelleborg],4,2)});
  assert.throws(()=>decideAutonomousEditorialPolicy(db,operator,{policyId:v2.id,version:v2.version,decision:"revoked",rationale:"Use the bound source draft cancellation action.",expectedDefinitionSha256:v2.sha256}),/requires_draft_cancellation_action/,"the generic decision endpoint cannot bypass DRAFT cancellation guards");
  assert.equal(v2.version,v1.version+1);assert.equal(getActiveAutonomousResearchSourcePolicy(db)?.policyId,v1.id,"v1 remains active while v2 is draft");assert.equal(getAutonomousEditorialPolicy(db).draftPolicy?.id,v2.id);
  assert.throws(()=>createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus,trelleborg],4,2)}),/draft_already_open/);
  assert.throws(()=>approve(db,operator,v2,"f".repeat(64)),/hash_mismatch/);
  const approvalRace=await Promise.allSettled([Promise.resolve().then(()=>approve(db,operator,v2)),Promise.resolve().then(()=>approve(db,operator,v2))]);assert.equal(approvalRace.filter(item=>item.status==="fulfilled").length,1);assert.equal(approvalRace.filter(item=>item.status==="rejected").length,1);const approved=approvalRace.find(item=>item.status==="fulfilled") as PromiseFulfilledResult<any>;assert.equal(approved.value.status,"APPROVED");assert.throws(()=>approve(db,operator,v2),/already_approved/);
  assert.throws(()=>createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus],4,2)}),/candidate_must_be_activated_or_closed/);
  assert.throws(()=>activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:v2.id,policyVersion:v2.version,definitionSha256:v2.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Stale prior source policy binding must fail."}),/stale_current_binding/);
  const activationInput={enabled:true as const,policyId:v2.id,policyVersion:v2.version,definitionSha256:v2.sha256,expectedCurrentPolicyId:v1.id,expectedCurrentPolicyVersion:v1.version,expectedCurrentDefinitionSha256:v1.sha256,rationale:"Activate reviewed v2 source rules only after hash verification."};const activationRace=await Promise.allSettled([Promise.resolve().then(()=>activateAutonomousResearchSourcePolicy(db,operator,activationInput)),Promise.resolve().then(()=>activateAutonomousResearchSourcePolicy(db,operator,activationInput))]);assert.equal(activationRace.filter(item=>item.status==="fulfilled").length,1);assert.equal(activationRace.filter(item=>item.status==="rejected").length,1);const activated2=(activationRace.find(item=>item.status==="fulfilled") as PromiseFulfilledResult<any>).value;
  assert.equal(activated2.policyId,v2.id);assert.equal(getActiveAutonomousResearchSourcePolicy(db)?.policySha256,v2.sha256);
  const v2Rules=getActiveAutonomousResearchSourcePolicy(db)!.rules;const trelleborgUrl="https://www.trelleborg.com/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf?openpdf=1&rev=543f427fa3464f968117953004383f8d%3F";assert.equal(matchAutonomousResearchSourceRule(v2Rules,trelleborgUrl,"Why airplane windows have a tiny hole")?.id,trelleborg.id);assert.equal(buildApprovedPolicySourceSeeds(v2Rules,"Why airplane windows have a tiny hole").find(seed=>seed.ruleId===trelleborg.id)?.url,trelleborgUrl);assert.equal(matchAutonomousResearchSourceRule(v2Rules,"https://www.trelleborg.com/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf/extra?openpdf=1&rev=543f427fa3464f968117953004383f8d%3F","Why airplane windows have a tiny hole"),undefined);assert.equal(matchAutonomousResearchSourceRule(v2Rules,"https://www.trelleborg.com/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf?download=1","Why airplane windows have a tiny hole"),undefined);
  assert.equal(isAutonomousEditorialStageActivated(db,"topic_approval"),false);assert.equal(isAutonomousEditorialStageActivated(db,"script_approval"),false);
  const pointer=db.prepare("SELECT enabled,policy_id,policy_version FROM autonomous_editorial_runtime WHERE id='local'").get() as any;assert.equal(pointer.enabled,0,"source activation does not touch editorial runtime");
  assert.equal(researchEffectiveUrlPermission(db,job.id,"attempt-v2","https://other.example.net/window/two").status,"allowed","v1 admissions do not consume v2's version-bound host quota");
  const admissions=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='autonomous_source_candidate_admitted'").all(job.id) as Array<{payload_json:string}>;
  const bindings=admissions.map(row=>JSON.parse(row.payload_json));assert.ok(bindings.some(row=>row.policyId===v1.id&&row.policyVersion===v1.version&&row.policySha256===v1.sha256));assert.ok(bindings.some(row=>row.policyId===v2.id&&row.policyVersion===v2.version&&row.policySha256===v2.sha256));
  assert.equal(db.prepare("SELECT count(*) n FROM autonomous_editorial_policy_events WHERE policy_id=? AND policy_version=? AND event_type='approved'").get(v1.id,v1.version) as any && (db.prepare("SELECT count(*) n FROM autonomous_editorial_policy_events WHERE policy_id=? AND policy_version=? AND event_type='approved'").get(v1.id,v1.version) as any).n,1,"v1 approval remains unchanged");
  assert.equal((db.pragma("foreign_key_check") as unknown[]).length,0);
 }finally{db.close()}
});

test("source-only DRAFT cancellation is exact, immutable, race-safe, and permits a corrected revision from active v1",async()=>{
 const {db,operator}=await fixture();
 try{
  const v1=createAutonomousEditorialPolicy(db,operator,definition([airbus],4,2));approve(db,operator,v1);initializeAutonomousResearchSourceRuntimeSchema(db);
  activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:v1.id,policyVersion:v1.version,definitionSha256:v1.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Activate the original approved source policy v1."});
  const admitted=createJob(db,{brandId:"oddly-technical",contentType:"short",topic:"Why airplane windows have a tiny hole"});
  assert.equal(researchEffectiveUrlPermission(db,admitted.id,"attempt-before-cancel","https://research.example.org/evidence").status,"allowed");
  const v2=createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus,trelleborg],4,2)});
  assert.throws(()=>cancelAutonomousResearchSourcePolicyDraft(db,operator,{policyId:v2.id,version:v2.version,expectedDefinitionSha256:"0".repeat(64),rationale:"Cancel only the exact reviewed draft."}),/hash_mismatch/);
  assert.throws(()=>cancelAutonomousResearchSourcePolicyDraft(db,operator,{policyId:v2.id,version:v2.version+1,expectedDefinitionSha256:v2.sha256,rationale:"Cancel only the exact reviewed draft."}),/not_found/);
  const race=await Promise.allSettled([Promise.resolve().then(()=>cancelAutonomousResearchSourcePolicyDraft(db,operator,{policyId:v2.id,version:v2.version,expectedDefinitionSha256:v2.sha256,rationale:"Cancel this unapproved source-only draft."})),Promise.resolve().then(()=>cancelAutonomousResearchSourcePolicyDraft(db,operator,{policyId:v2.id,version:v2.version,expectedDefinitionSha256:v2.sha256,rationale:"Cancel this unapproved source-only draft."}))]);
  assert.equal(race.filter(row=>row.status==="fulfilled").length,1);assert.equal(race.filter(row=>row.status==="rejected").length,1);
  assert.throws(()=>cancelAutonomousResearchSourcePolicyDraft(db,operator,{policyId:v2.id,version:v2.version,expectedDefinitionSha256:v2.sha256,rationale:"Replay the already completed cancellation."}),/already_closed/);
  const projection=getAutonomousEditorialPolicy(db);assert.equal(projection.candidatePolicy?.id,v2.id);assert.equal(projection.candidatePolicy?.approvalStatus,"REVOKED");assert.equal(projection.activePolicy?.id,v1.id);assert.equal(getActiveAutonomousResearchSourcePolicy(db)?.policySha256,v1.sha256);
  assert.equal((db.prepare("SELECT count(*) n FROM autonomous_editorial_policies WHERE id=?").get(v2.id) as any).n,1,"cancellation preserves the immutable definition row");
  assert.equal((db.prepare("SELECT count(*) n FROM autonomous_production_audit WHERE policy_id=? AND event_type='research_source_policy_revision_created'").get(v2.id) as any).n,1);
  assert.equal((db.prepare("SELECT count(*) n FROM autonomous_production_audit WHERE policy_id=? AND event_type='research_source_policy_draft_cancelled'").get(v2.id) as any).n,1);
  assert.equal((db.prepare("SELECT count(*) n FROM events WHERE job_id=? AND type='autonomous_source_candidate_admitted'").get(admitted.id) as any).n,1,"historical source admission remains");
  const v3=createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus,{...trelleborg,publisher:"Trelleborg Aerospace reviewed scope"}],4,2)});
  assert.equal(v3.version,v2.version+1);assert.equal(getActiveAutonomousResearchSourcePolicy(db)?.policySha256,v1.sha256);
  approve(db,operator,v3);
  assert.throws(()=>cancelAutonomousResearchSourcePolicyDraft(db,operator,{policyId:v3.id,version:v3.version,expectedDefinitionSha256:v3.sha256,rationale:"An approved policy cannot be cancelled."}),/approved_autonomous_policy_cannot_be_cancelled/);
  activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:v3.id,policyVersion:v3.version,definitionSha256:v3.sha256,expectedCurrentPolicyId:v1.id,expectedCurrentPolicyVersion:v1.version,expectedCurrentDefinitionSha256:v1.sha256,rationale:"Activate the approved test candidate to verify cancellation protection."});
  assert.throws(()=>cancelAutonomousResearchSourcePolicyDraft(db,operator,{policyId:v3.id,version:v3.version,expectedDefinitionSha256:v3.sha256,rationale:"An active policy cannot be cancelled."}),/autonomous_policy_draft_is_active/);
  assert.equal((db.pragma("foreign_key_check") as unknown[]).length,0);
 }finally{db.close()}
});

test("source-policy draft cancellation API requires the exact candidate binding, administrator session, CSRF and confirmation workflow",async()=>{
 const {db,operator}=await fixture();const server=createOperatorServer(db,{actionsEnabled:true,writableDb:db,authDb:db,expectedOrigin:"http://127.0.0.1:5174"});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address() as {port:number};
 try{
  const v1=createAutonomousEditorialPolicy(db,operator,definition([airbus]));approve(db,operator,v1);initializeAutonomousResearchSourceRuntimeSchema(db);
  activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:v1.id,policyVersion:v1.version,definitionSha256:v1.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Activate approved source v1 for the isolated test."});
  const candidate=createAutonomousResearchSourcePolicyRevision(db,operator,{basePolicyId:v1.id,basePolicyVersion:v1.version,baseDefinitionSha256:v1.sha256,definition:definition([airbus,trelleborg])});
  const session=await createOperatorSession(db,operator.username,password,"127.0.0.1");assert.ok(session);
  const headers={"Content-Type":"application/json",Origin:"http://127.0.0.1:5174",Cookie:"ot_operator_session="+session!.token,Host:"127.0.0.1:"+address.port};
  const path="http://127.0.0.1:"+address.port+"/api/actions/autonomous-production/policies/"+candidate.id+"/cancel-draft";
  const body={version:candidate.version,definitionSha256:candidate.sha256,rationale:"Operator reviewed and cancelled this draft."};
  const noCsrf=await fetch(path,{method:"POST",headers,body:JSON.stringify(body)});assert.equal(noCsrf.status,403);
  const staleHash=await fetch(path,{method:"POST",headers:{...headers,"X-CSRF-Token":session!.csrfToken},body:JSON.stringify({...body,definitionSha256:"f".repeat(64)})});assert.equal(staleHash.status,409);
  const cancelled=await fetch(path,{method:"POST",headers:{...headers,"X-CSRF-Token":session!.csrfToken},body:JSON.stringify(body)});assert.equal(cancelled.status,200);assert.equal((await cancelled.json() as any).status,"REVOKED");
  const projection=getAutonomousEditorialPolicy(db);assert.equal(projection.activePolicy?.id,v1.id);assert.equal(projection.candidatePolicy?.id,candidate.id);assert.equal(projection.candidatePolicy?.approvalStatus,"REVOKED");
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));db.close()}
});

test("additive source runtime migration adopts legacy source access once and never reactivates a deliberate deactivation",async()=>{
 const {db,operator}=await fixture();
 try{
  const policy=createAutonomousEditorialPolicy(db,operator,definition([airbus]));approve(db,operator,policy);
  db.prepare("UPDATE autonomous_editorial_runtime SET enabled=1,policy_id=?,policy_version=?,activated_by_operator_id=?,activated_at=? WHERE id='local'").run(policy.id,policy.version,operator.id,new Date().toISOString());
  initializeAutonomousResearchSourceRuntimeSchema(db);assert.equal(hasAutonomousResearchSourceRuntimeSchema(db),true);assert.equal(getActiveAutonomousResearchSourcePolicy(db)?.policyId,policy.id);
  const migrationId=crypto.randomUUID(),migrationAt="2026-11-03T19:55:23.121Z";
  db.prepare("INSERT INTO autonomous_production_migrations(id,status,actor_operator_id,database_path,backup_path,backup_sha256,schema_sha256,integrity,foreign_key_violations,created_at) VALUES(?,'SUCCEEDED',?,?,?,?,?,'ok',0,?)").run(migrationId,operator.id,"isolated-test.sqlite","backup.sqlite","a".repeat(64),"b".repeat(64),migrationAt);
  db.prepare("INSERT INTO autonomous_production_audit(id,event_type,actor_kind,actor_id,policy_id,policy_version,payload_json,created_at) VALUES(?,'isolated_source_policy_runtime_migration_succeeded','operator',?,?,?,?,?)").run(crypto.randomUUID(),operator.id,policy.id,policy.version,JSON.stringify({migrationId,sourceRuntimeEnabled:true,preservedPolicyId:policy.id,preservedPolicyVersion:policy.version}),migrationAt);
  const state=getAutonomousResearchSourceRuntimeStateForTest(db);activateAutonomousResearchSourcePolicy(db,operator,{enabled:false,expectedCurrentPolicyId:policy.id,expectedCurrentPolicyVersion:policy.version,expectedCurrentDefinitionSha256:policy.sha256,rationale:"Disable source access without changing editorial settings."});
  initializeAutonomousResearchSourceRuntimeSchema(db);assert.equal(getActiveAutonomousResearchSourcePolicy(db),null);assert.equal(getAutonomousResearchSourceRuntimeStateForTest(db).enabled,0);assert.ok(state.enabled);
  const restorable=getLegacyAdoptedSourcePolicyRestorationCandidate(db);assert.equal(restorable?.policyId,policy.id);assert.equal(restorable?.definitionSha256,policy.sha256);
  const projection=getAutonomousEditorialPolicy(db);assert.equal(projection.activePolicy,null);assert.equal(projection.candidatePolicy?.id,policy.id);assert.equal(projection.candidatePolicy?.approvalStatus,"APPROVED");assert.equal(projection.restorableLegacySourcePolicy?.policyId,policy.id,"the API projection offers an explicit restoration target without pretending it is active");
  const restored=activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:policy.id,policyVersion:policy.version,definitionSha256:policy.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Restore the exact previously active and approved v1 source policy."});
  assert.equal(restored.enabled,true);assert.equal(getActiveAutonomousResearchSourcePolicy(db)?.policySha256,policy.sha256);assert.equal(getLegacyAdoptedSourcePolicyRestorationCandidate(db),null);
  assert.equal((db.prepare("SELECT count(*) n FROM autonomous_editorial_policy_events WHERE policy_id=? AND policy_version=? AND event_type='approved'").get(policy.id,policy.version) as any).n,1,"restoration preserves the original approval event");
  assert.equal((db.prepare("SELECT enabled FROM autonomous_editorial_runtime WHERE id='local'").get() as any).enabled,1,"source restore never changes editorial runtime");
  assert.equal((db.pragma("foreign_key_check") as unknown[]).length,0);
 }finally{db.close()}
});

test("legacy source activation cannot be restored without a matching successful migration audit",async()=>{
 const {db,operator}=await fixture();
 try{
  const policy=createAutonomousEditorialPolicy(db,operator,definition([airbus]));approve(db,operator,policy);
  db.prepare("UPDATE autonomous_editorial_runtime SET enabled=1,policy_id=?,policy_version=?,activated_by_operator_id=?,activated_at=? WHERE id='local'").run(policy.id,policy.version,operator.id,new Date().toISOString());
  initializeAutonomousResearchSourceRuntimeSchema(db);
  activateAutonomousResearchSourcePolicy(db,operator,{enabled:false,expectedCurrentPolicyId:policy.id,expectedCurrentPolicyVersion:policy.version,expectedCurrentDefinitionSha256:policy.sha256,rationale:"Disable source access for this isolated test state."});
  assert.equal(getLegacyAdoptedSourcePolicyRestorationCandidate(db),null);
  assert.throws(()=>activateAutonomousResearchSourcePolicy(db,operator,{enabled:true,policyId:policy.id,policyVersion:policy.version,definitionSha256:policy.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Do not restore without migration evidence."}),/revision_record_required/);
  assert.equal(getActiveAutonomousResearchSourcePolicy(db),null);
 }finally{db.close()}
});

function getAutonomousResearchSourceRuntimeStateForTest(db:Database.Database){return db.prepare("SELECT enabled,policy_id,policy_version,definition_sha256 FROM autonomous_research_source_runtime WHERE id='local'").get() as any}

test("source activation API retains administrator, session and CSRF checks",async()=>{
 const {db,operator}=await fixture();const server=createOperatorServer(db,{actionsEnabled:true,writableDb:db,authDb:db,expectedOrigin:"http://127.0.0.1:5174"});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address() as {port:number};
 try{
  const policy=createAutonomousEditorialPolicy(db,operator,definition([airbus]));approve(db,operator,policy);initializeAutonomousResearchSourceRuntimeSchema(db);
  const session=await createOperatorSession(db,operator.username,password,"127.0.0.1");assert.ok(session);
  const headers={"Content-Type":"application/json",Origin:"http://127.0.0.1:5174",Cookie:`ot_operator_session=${session!.token}`,Host:`127.0.0.1:${address.port}`};
  const responseBody={enabled:true,policyId:policy.id,policyVersion:policy.version,definitionSha256:policy.sha256,expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:null,rationale:"Explicit isolated admin approval of this exact source policy."};
  const denied=await fetch(`http://127.0.0.1:${address.port}/api/actions/autonomous-production/research-source-policy-runtime`,{method:"POST",headers,body:JSON.stringify(responseBody)});assert.equal(denied.status,403);
  const accepted=await fetch(`http://127.0.0.1:${address.port}/api/actions/autonomous-production/research-source-policy-runtime`,{method:"POST",headers:{...headers,"X-CSRF-Token":session!.csrfToken},body:JSON.stringify(responseBody)});assert.equal(accepted.status,200);assert.equal((await accepted.json() as any).enabled,true);
  const status=await fetch(`http://127.0.0.1:${address.port}/api/autonomous-production`,{headers});assert.equal(status.status,200);const json=await status.json() as any;assert.equal(json.researchSourceRuntime.enabled,true);assert.equal(json.automaticEditorialApprovalEnabled,false);assert.equal(json.config.enabled,false);assert.equal(json.providerPublicationEnabled,false);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));db.close()}
});
