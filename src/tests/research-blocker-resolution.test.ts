import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import Database from "better-sqlite3";
import {initializeSchema} from "../db/schema.js";
import {getFetchedResearchSource,startResearchClaimExtraction,saveResearchClaims} from "../db/research-claims.js";
import type {VerificationSource} from "../core/research-classification.js";
import {verifyJobResearch} from "../core/verify-research.js";
import {discoverJobResearch} from "../core/discover-research.js";
import {discoveryResultRelevance} from "../core/research-discovery-ranking.js";
import {extractBlockerEvidence} from "../core/research-targeted-extraction.js";
import {selectNumericalTargetWindows} from "../core/research-targeted-extraction.js";
import {classifyTargetedNumericalRelation,aggregateTargetedRelations,getTargetedEvidenceRelation} from "../core/research-targeted-semantics.js";
import {loadDiscoveryConfig} from "../core/research-discovery-config.js";
import type {BlockerReviewer} from "../core/research-blocker-resolution.js";
const proposition="QR codes use error correction to restore damaged data.";
const bad="QR codes can be restored even if up to 50% of data bytes is missing.";
const correction="QR Code error correction in the example refers to 50% of original codewords, not total codewords. QR Code represents its error correction rate as a ratio of the total codewords.";
const review:BlockerReviewer=async()=>({relation:"scope_mismatch",confidence:99,relevanceConfidence:99,explicitOpposition:true,sameSubject:true,sameTimeScope:true,sameQuantityDefinition:false,scopeEvidence:correction,reasoning:"Explicit denominator correction."});
const verify=(db:Database.Database,id:string)=>verifyJobResearch(db,id,{now:()=>new Date("2026-09-09T12:00:00Z"),
 assess:async()=>({directness:"direct",reasoning:"Direct anchored proposition."}),
 compare:async()=>({relation:"unrelated",sameScope:false,confidence:99,sameOrigin:false,originEvidenceFirst:"",originEvidenceSecond:"",reasoning:"Distinct propositions."}),
 reviewBlocker:review});
const verifyJobWithReview=(db:Database.Database,id:string,reviewBlocker:NonNullable<Parameters<typeof verifyJobResearch>[2]>["reviewBlocker"])=>verifyJobResearch(db,id,{now:()=>new Date("2026-09-09T12:00:00Z"),
 assess:async()=>({directness:"direct",reasoning:"Direct anchored proposition."}),compare:async()=>({relation:"unrelated",sameScope:false,confidence:99,sameOrigin:false,originEvidenceFirst:"",originEvidenceSecond:"",reasoning:"Distinct claims."}),...(reviewBlocker ? {reviewBlocker} : {})});
function database() {
    const db=new Database(":memory:"); db.pragma("foreign_keys = ON"); initializeSchema(db);
    db.exec("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','Basic networking','running','research')");
    return db;
}
function addSource(db:Database.Database,id:string,url:string,options:{claim?:string;date?:string|null;publisher?:string|null;title?:string;body?:string;origins?:string[];importance?:number;evidence?:string}={}) {
    const claim=options.claim ?? proposition, evidence=options.evidence ?? claim;
    const text=options.body ?? `Source ${id} technical explanation. ${evidence}`;
    db.prepare(`INSERT INTO research_sources(id,job_id,url,canonical_url,title,publisher,publication_date,content_text,content_sha256,status,fetched_at,metadata_json)
        VALUES(?,'job',?,?,?,?,?,?,?,'fetched','2026-09-08T10:00:00Z',?)`).run(id,url,url,options.title ?? "Basic networking fundamentals",
            options.publisher ?? null,options.date ?? null,text,createHash("sha256").update(text).digest("hex"),JSON.stringify({origin_urls:options.origins ?? []}));
    const source=getFetchedResearchSource(db,"job",id)!;
    const extraction=startResearchClaimExtraction(db,source,"test-extraction");
    saveResearchClaims(db,"job",id,extraction,[{claim,evidence,importance:options.importance ?? 4,confidence:99}]);
    return db.prepare("SELECT * FROM research_sources WHERE id=?").get(id) as VerificationSource;
}

function fixture(strongTarget=false,weakWitness=false){
 const db=database();db.exec("UPDATE jobs SET topic='Why QR codes can still work when part of the code is damaged'");
 addSource(db,"primary","https://qrcode.com/en/about/error_correction.html",{claim:proposition,body:proposition+" "+(weakWitness ? "" : correction)});
 addSource(db,"bad",strongTarget?"https://denso-wave.com/qr-code":"https://en.wikipedia.org/wiki/QR_code",{claim:bad});
 if(weakWitness)addSource(db,"weak","https://reddit.com/r/qr",{claim:proposition,body:proposition+" "+correction,importance:1});
 return db;
}
const config=()=>({...loadDiscoveryConfig(),provider:{kind:"none" as const}});
const densoPassage=`The error correction capability depends on the amount of data to be corrected. For example, if there are 100 codewords of QR Code to be encoded, 50 of which need to be corrected, 100 codewords of Reed-Solomon Code are required. In this case, the total codewords are 200, 50 of which can be corrected. Thus, the error correction rate for the total codewords is 25%. In the example above, the error correction rate for QR Code codewords can be considered as 50%. However, it is not always the case that codewords of not Reed-Solomon Code but only QR Code are susceptible to dirt and damage. QR Code therefore represents its error correction rate as a ratio of the total codewords.`;
const provider={name:"fake",search:async()=>[
 {url:"https://qrcode.com/en/about/error_correction.html",title:"QR code technical error correction",rank:1,provider:"fake",discovered_at:"2026-09-09T12:00:00Z"},
 {url:"https://unknown.example/qr",title:"QR correction",rank:2,provider:"fake",discovered_at:"2026-09-09T12:00:00Z"}]};
const relevantApprovalProvider={name:"fake",search:async()=>[
 {url:"https://qrcode.com/en/about/error_correction.html",title:"QR code technical error correction",rank:1,provider:"fake",discovered_at:"2026-09-09T12:00:00Z"},
 {url:"https://unknown.example/qr",title:"QR code error correction restores damaged data",snippet:"Technical explanation of QR codeword recovery after symbol damage and its limits.",rank:2,provider:"fake",discovered_at:"2026-09-09T12:00:00Z"}]};
test("QR stored primary counterevidence removes unsupported numerical blocker without search or fetch; originals immutable",async()=>{
 const db=fixture();try{
 const claims=db.prepare("SELECT * FROM research_claims ORDER BY id").all();
 const extractions=db.prepare("SELECT * FROM research_claim_extractions ORDER BY id").all() as {id:string}[];
 const initial=await verify(db,"job");assert.equal(initial.gate.enoughEvidenceForScript,false);
 const result=await discoverJobResearch(db,"job",{config:config(),verify,
 provider:{...provider,search:async()=>{assert.fail("Passing local review must precede discovery");}},
 targetedExtract:(db,id,source,input)=>extractBlockerEvidence(db,id,source,input,async()=>({observations:[{kind:"scope_restriction",evidence:correction}]})),
 fetchSource:async()=>{assert.fail("No external source fetch");}});
 assert.equal(result.stopReason,"gate_passed");assert.equal(result.usage.network,0);
 assert.equal(result.localReview.targetedReextractions,1);assert.equal(result.localReview.externalDiscoveryRequired,false);
 assert.deepEqual(db.prepare("SELECT * FROM research_claims ORDER BY id").all(),claims);
 for(const row of extractions)assert.deepEqual(db.prepare("SELECT * FROM research_claim_extractions WHERE id=?").get(row.id),row);
 const resolution=db.prepare("SELECT * FROM research_claim_group_resolutions").get() as {resolution:string;final_publication_relevance:string;original_core_reasons_json:string};
 assert.equal(resolution.resolution,"scope_mismatch");assert.equal(resolution.final_publication_relevance,"removable");
 assert.match(resolution.original_core_reasons_json,/high_importance/);
 assert.throws(()=>db.exec("UPDATE research_targeted_evidence SET kind='support'"),/append-only/);
 const again=await verify(db,"job");assert.equal(again.gate.enoughEvidenceForScript,true);
 assert.equal(again.groups.find(g=>g.canonical===bad)!.status,"rejected");
 assert.equal(again.groups.find(g=>g.canonical===proposition)!.status,"verified");
 }finally{db.close();}
});
test("exact DENSO numerical passage is selected as one contiguous scope window even when the proposer is empty",async()=>{
 const db=fixture();try{
 db.prepare("UPDATE research_sources SET content_text=?,content_sha256=? WHERE id='primary'").run(densoPassage,createHash("sha256").update(densoPassage).digest("hex"));
 const initial=await verify(db,"job"),group=initial.groups.find(g=>g.canonical===bad)!;
 db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('denso-run','job','running','{}')");
 const windows=selectNumericalTargetWindows(densoPassage,bad,5000,2);
 assert.ok(windows.length>0);assert.match(windows[0]!.text,/50%/);assert.match(windows[0]!.text,/25%/);assert.match(windows[0]!.text,/However/);assert.match(windows[0]!.text,/total codewords/);
 const before=densoPassage.slice(windows[0]!.start,windows[0]!.end);assert.equal(windows[0]!.text,before);
 const result=await extractBlockerEvidence(db,"job","primary",{researchRunId:"denso-run",verificationRunId:initial.runId,groupId:group.id,target:bad,topic:"QR Code error correction",purpose:"scope_clarification",trigger:"existing_source",maxChunks:2},async()=>({observations:[]}));
 assert.equal(result.observations,1);
 const saved=db.prepare("SELECT evidence_text,evidence_start,evidence_end,kind,detail_kind FROM research_targeted_evidence").get() as {evidence_text:string;evidence_start:number;evidence_end:number;kind:string;detail_kind:string};
 assert.equal(saved.evidence_text,densoPassage.slice(saved.evidence_start,saved.evidence_end));assert.equal(saved.kind,"qualification");assert.equal(saved.detail_kind,"candidate_context");
 }finally{db.close();}
});
test("a model support label is overridden by trusted denominator classification",async()=>{
 const db=fixture();try{
 db.prepare("UPDATE research_sources SET content_text=?,content_sha256=? WHERE id='primary'").run(densoPassage,createHash("sha256").update(densoPassage).digest("hex"));
 const initial=await verify(db,"job"),group=initial.groups.find(g=>g.canonical===bad)!;
 db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('denso-support','job','running','{}')");
 await extractBlockerEvidence(db,"job","primary",{researchRunId:"denso-support",verificationRunId:initial.runId,groupId:group.id,target:bad,topic:"QR Code error correction",purpose:"scope_clarification",trigger:"existing_source",maxChunks:2},async({})=>({observations:[{kind:"support",evidence:densoPassage}]}));
 const row=db.prepare("SELECT kind,detail_kind FROM research_targeted_evidence WHERE extraction_id=(SELECT extraction_id FROM research_targeted_extractions WHERE research_run_id='denso-support')").get() as {kind:string;detail_kind:string};
 assert.equal(row.kind,"scope_restriction");assert.equal(row.detail_kind,"denominator_mismatch");
 const after=await verify(db,"job");assert.equal(after.groups.find(g=>g.canonical===bad)!.resolution?.resolution,"scope_mismatch");
 }finally{db.close();}
});
test("persisted scope-restriction evidence uses its detailed denominator relation for resolution",async()=>{
 const db=fixture();try{
 db.prepare("UPDATE research_sources SET content_text=?,content_sha256=? WHERE id='primary'").run(densoPassage,createHash("sha256").update(densoPassage).digest("hex"));
 const initial=await verify(db,"job"),group=initial.groups.find(g=>g.canonical===bad)!;
 db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('persisted-detail','job','running','{}')");
 const attempt=await extractBlockerEvidence(db,"job","primary",{researchRunId:"persisted-detail",verificationRunId:initial.runId,groupId:group.id,target:bad,topic:"QR Code error correction",purpose:"scope_clarification",trigger:"existing_source",maxChunks:2},async()=>({observations:[{kind:"support",evidence:densoPassage}]}));
 const evidence=db.prepare("SELECT id FROM research_targeted_evidence WHERE extraction_id=?").get(attempt.extractionId) as {id:string};
 const detail= db.prepare("SELECT kind,detail_kind FROM research_targeted_evidence WHERE id=?").get(evidence.id) as {kind:string;detail_kind:string};assert.deepEqual(detail,{kind:"scope_restriction",detail_kind:"denominator_mismatch"});
 const after=await verifyJobWithReview(db,"job",async()=>({relation:"support",confidence:99,relevanceConfidence:99,explicitOpposition:false,sameSubject:true,sameTimeScope:true,sameQuantityDefinition:false,scopeEvidence:"",reasoning:"Same number."}));
 assert.equal(after.groups.find(g=>g.canonical===bad)!.resolution?.resolution,"scope_mismatch");
 assert.equal((db.prepare("SELECT evidence_id FROM research_claim_group_resolutions").get() as {evidence_id:string}).evidence_id,evidence.id);
 }finally{db.close();}
});
test("legacy null provenance still uses effective registry authority for decisive evidence",async()=>{
 const db=fixture();try{
 db.prepare("UPDATE research_sources SET domain=NULL,publisher=NULL,source_tier=NULL,publication_date=NULL,freshness_class=NULL WHERE id='primary'").run();
 db.prepare("UPDATE research_sources SET content_text=?,content_sha256=? WHERE id='primary'").run(densoPassage,createHash("sha256").update(densoPassage).digest("hex"));
 const initial=await verify(db,"job"),group=initial.groups.find(g=>g.canonical===bad)!;
 assert.equal(initial.sourceClassifications.find(source=>source.sourceId==='primary')!.sourceTier,"A");
 db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('legacy-authority','job','running','{}')");
 const attempt=await extractBlockerEvidence(db,"job","primary",{researchRunId:"legacy-authority",verificationRunId:initial.runId,groupId:group.id,target:bad,topic:"QR Code error correction",purpose:"scope_clarification",trigger:"existing_source",maxChunks:2},async()=>({observations:[{kind:"support",evidence:densoPassage}]}));
 const low=async()=>({relation:"qualification" as const,confidence:0,relevanceConfidence:0,explicitOpposition:false,sameSubject:true,sameTimeScope:true,sameQuantityDefinition:true,scopeEvidence:"",reasoning:"Model was uncertain."});
 const after=await verifyJobWithReview(db,"job",low);
 assert.equal(after.groups.find(g=>g.canonical===bad)!.resolution?.resolution,"scope_mismatch");
 assert.equal((db.prepare("SELECT COUNT(*) n FROM research_claim_group_resolutions").get() as {n:number}).n,1);
 assert.equal((db.prepare("SELECT COUNT(*) n FROM research_targeted_conflicts").get() as {n:number}).n,0);
 assert.equal((db.prepare("SELECT source_sha256 FROM research_targeted_extractions WHERE extraction_id=?").get(attempt.extractionId) as {source_sha256:string}).source_sha256,createHash("sha256").update(densoPassage).digest("hex"));
 }finally{db.close();}
});
test("DENSO example matches the percentage to its clause-specific denominator",()=>{
 const scopedClaim="In the example above, the error correction rate for QR Code codewords can be considered as 50%.";
 assert.equal(classifyTargetedNumericalRelation(scopedClaim,densoPassage),"direct_support");
 assert.equal(getTargetedEvidenceRelation({target_claim_text:scopedClaim,evidence_text:densoPassage,detail_kind:"denominator_mismatch",kind:"scope_restriction"}),"direct_support");
 assert.equal(classifyTargetedNumericalRelation("In this example, the correction rate for total codewords is 50%.",densoPassage),"contradiction");
 assert.equal(classifyTargetedNumericalRelation("50% of total codewords can be corrected","50% of total codewords can be corrected"),"direct_support");
 assert.equal(classifyTargetedNumericalRelation("50% of total codewords can be corrected","In this example, 50% of total codewords can be corrected."),"scope_mismatch");
 assert.equal(classifyTargetedNumericalRelation("In this example, 50% of total codewords can be corrected.","50% of total codewords can be corrected."),"scope_mismatch");
 assert.equal(classifyTargetedNumericalRelation("50% of data bytes can be restored",densoPassage),"denominator_mismatch");
 assert.equal(classifyTargetedNumericalRelation("50% of physical QR Code area can be damaged",densoPassage),"unresolved");
 assert.equal(classifyTargetedNumericalRelation("In this example, the error correction rate for total codewords is 50%.","In this example, the error correction rate for total codewords is 25%."),"contradiction");
});
test("production verification accepts DENSO's scoped 50% claim while retaining its separate 25% total-codeword measure",async()=>{
 const db=database();try{
  db.exec("UPDATE jobs SET topic='Why QR codes can still work when part of the code is damaged'");
  const claim="In the example above, the error correction rate for QR Code codewords can be considered as 50%.";
  addSource(db,"denso","https://www.qrcode.com/en/about/error_correction.html",{claim,evidence:claim,body:densoPassage,title:"Error Correction Feature | DENSO WAVE",importance:5});
  const first=await verify(db,"job");assert.equal(first.gate.enoughEvidenceForScript,true);
  const group=first.groups.find(item=>item.canonical===claim)!;
  db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('scoped-denso-review','job','running','{}')");
  const extracted=await extractBlockerEvidence(db,"job","denso",{researchRunId:"scoped-denso-review",verificationRunId:first.runId,groupId:group.id,
   target:claim,topic:"QR Code error correction",purpose:"scope_clarification",trigger:"existing_source",maxChunks:2},async()=>({observations:[{kind:"support",evidence:densoPassage}]}));
  assert.equal(extracted.observations,1);
  const after=await verifyJobWithReview(db,"job",async()=>({relation:"support",confidence:99,relevanceConfidence:99,explicitOpposition:false,
   sameSubject:true,sameTimeScope:true,sameQuantityDefinition:true,scopeEvidence:"",reasoning:"Exact percentage is scoped to QR Code codewords."}));
  assert.equal(after.groups.find(item=>item.canonical===claim)!.status,"verified");
  assert.equal(after.gate.enoughEvidenceForScript,true);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM research_targeted_conflicts WHERE run_id=?").get(after.runId) as {n:number}).n,0);
  const evidence=db.prepare("SELECT kind,detail_kind FROM research_targeted_evidence WHERE extraction_id=?").get(extracted.extractionId) as {kind:string;detail_kind:string};
  assert.deepEqual(evidence,{kind:"support",detail_kind:"direct_support"});
 }finally{db.close();}
});
test("numerical semantic classification does not confuse codeword correction with byte loss",()=>{
 assert.equal(classifyTargetedNumericalRelation(bad,densoPassage),"denominator_mismatch");
 assert.notEqual(classifyTargetedNumericalRelation("50% of data bytes can be restored","50% in a worked example only"),"direct_support");
});
test("targeted relation aggregation preserves decisive mismatch over neutral observations",()=>{
 const aggregate=(relations:string[])=>aggregateTargetedRelations(relations.map((relation,index)=>({evidenceId:String(index),relation:relation as any})));
 assert.equal(aggregate(["denominator_mismatch","unresolved"]).relation,"denominator_mismatch");
 assert.equal(aggregate(["denominator_mismatch","qualification"]).relation,"denominator_mismatch");
 assert.equal(aggregate(["scope_mismatch","unresolved"]).relation,"scope_mismatch");
 assert.equal(aggregate(["candidate_context","denominator_mismatch"]).relation,"denominator_mismatch");
 assert.equal(aggregate(["unresolved","unresolved"]).relation,"unresolved");
 assert.equal(aggregate(["qualification","qualification"]).relation,"qualification");
 assert.equal(aggregate(["direct_support","unresolved"]).relation,"direct_support");
 assert.equal(aggregate(["contradiction","unresolved"]).relation,"contradiction");
 assert.equal(aggregate(["direct_support","denominator_mismatch"]).conflictingRelations.length,2);
 assert.equal(aggregate(["scope_mismatch","denominator_mismatch"]).relation,"denominator_mismatch");
});
for(const mode of ["empty","weak","conflict","budget"] as const)test("local review conservatively handles "+mode,async()=>{
 const db=fixture(mode==="conflict",mode==="weak");try{
 let calls=0;
 const result=await discoverJobResearch(db,"job",{config:{...config(),...(mode==="budget"?{max_llm_calls:0}:{})},provider:relevantApprovalProvider,verify,
 targetedExtract:(db,id,source,input)=>extractBlockerEvidence(db,id,source,input,async()=>{calls++;return {observations:mode==="empty"?[]:[{kind:"scope_restriction",evidence:correction}]};}),
 fetchSource:async()=>{assert.fail("Unknown domains cannot fetch");}});
 assert.equal(result.gate!.enoughEvidenceForScript,false);
 assert.equal((db.prepare("SELECT count(*) n FROM research_claim_group_resolutions").get() as {n:number}).n,0);
 if(mode==="budget"){assert.equal(calls,0);assert.equal(result.stopReason,"llm_budget_exhausted");}
 else if(mode==="conflict"){assert.equal(result.gate!.materialContradictionsUnresolved,true);assert.equal(result.gate!.humanReviewRequired,true);}
 else {assert.equal(result.stopReason,"approval_required");assert.equal(result.rounds[0]!.duplicates>0,true);}
 assert.ok(result.localReview.targetedReextractions<=config().max_targeted_extractions);
 }finally{db.close();}
});
test("approval is requested only for a relevant candidate; sparse metadata cannot consume source authorization",()=>{
 const topic="Why QR codes can still work when part of the code is damaged";
 const query={retrievalQuery:"50 percent data bytes recovery limit",query:"",query_kind:"technical" as const,purpose:"",target_claim_group_id:null,preferred_source_tiers:["A","B"] as ("A"|"B")[],freshness_requirement:"evergreen" as const};
 assert.equal(discoveryResultRelevance({url:"https://unknown.example/qr",title:"QR correction",rank:2,provider:"fake",discovered_at:"2026-09-09T12:00:00Z"},query,topic).relevant,false);
 assert.equal(discoveryResultRelevance({url:"https://unknown.example/qr",title:"QR code error correction restores damaged data",snippet:"Technical explanation of QR codeword recovery after symbol damage and its limits.",rank:2,provider:"fake",discovered_at:"2026-09-09T12:00:00Z"},query,topic).relevant,true);
});
test("v11 migration adds blocker history without altering existing research",()=>{
 const db=fixture();try{
 const before=db.prepare("SELECT * FROM research_claim_extractions").all();
 for(const table of ["research_targeted_conflicts","research_claim_group_resolutions","research_targeted_evidence","research_targeted_extractions"])db.exec(`DROP TABLE ${table}`);
 db.pragma("user_version=11");initializeSchema(db);
 assert.equal(db.pragma("user_version",{simple:true}),14);
 assert.deepEqual(db.prepare("SELECT * FROM research_claim_extractions").all(),before);
 assert.deepEqual(db.pragma("foreign_key_check"),[]);
 }finally{db.close();}
});

test("duplicate discovery can trigger bounded local reanalysis for a zero lexical overlap blocker",async()=>{
 const db=database();try{
 db.exec("UPDATE jobs SET topic='QR Code technology: matrices and damaged data recovery'");
 const core="QR Code error correction enables damaged data recovery.";
 const target="Matrices tolerate 50% erased symbols.";
 const quote="QR Code correction uses a ratio of total codewords, not half the original payload.";
 addSource(db,"primary","https://qrcode.com/en/about/error_correction.html",{claim:core,date:"2026-09-01",body:core+" "+quote});
 addSource(db,"bad","https://en.wikipedia.org/wiki/QR_code",{claim:target});
 const verifyLocal=(db:Database.Database,id:string)=>verifyJobResearch(db,id,{now:()=>new Date("2026-09-09T12:00:00Z"),assess:async()=>({directness:"direct",reasoning:"Exact quote."}),
 compare:async()=>({relation:"unrelated",sameScope:false,confidence:99,sameOrigin:false,originEvidenceFirst:"",originEvidenceSecond:"",reasoning:"Distinct claims."}),
 reviewBlocker:async()=>({...await review(target,quote),scopeEvidence:quote})});
 const result=await discoverJobResearch(db,"job",{config:config(),provider,verify:verifyLocal,
 targetedExtract:(db,id,source,input)=>{assert.equal(input.trigger,"duplicate_candidate");return extractBlockerEvidence(db,id,source,input,async()=>({observations:[{kind:"scope_restriction",evidence:quote}]}));},
 fetchSource:async()=>assert.fail("Resolved locally, no external fetch")});
 assert.equal(result.stopReason,"gate_passed",JSON.stringify({localReview:result.localReview,gate:result.gate,verificationRunId:result.verificationRunId,rounds:result.rounds}));assert.equal(result.rounds[0]!.duplicates,1);
 assert.equal(result.rounds[0]!.fetched,0);assert.equal(result.localReview.targetedReextractions,1);
 assert.equal((db.prepare("SELECT discovery_status FROM research_discovery_candidates LIMIT 1").get() as {discovery_status:string}).discovery_status,"duplicate");
 assert.equal((db.prepare("SELECT outcome FROM research_discovery_actions WHERE outcome='locally_reviewed'").get() as {outcome:string}).outcome,"locally_reviewed");
 }finally{db.close();}
});

test("weak Tier D/E counterevidence cannot override an authoritative target",async()=>{
 for(const url of ["https://en.wikipedia.org/wiki/Counterevidence","https://reddit.com/r/counterevidence"]){
 const db=fixture(true);try{
 addSource(db,"weak",url,{claim:proposition,body:proposition+" "+correction,importance:1});
 const initial=await verify(db,"job"),group=initial.groups.find(g=>g.canonical===bad)!;
 db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('local','job','running','{}')");
 await extractBlockerEvidence(db,"job","weak",{researchRunId:"local",verificationRunId:initial.runId,groupId:group.id,target:bad,topic:"QR Code technology",purpose:"falsification",trigger:"existing_source",maxChunks:1},
 async()=>({observations:[{kind:"counterevidence",evidence:correction}]}));
 const after=await verify(db,"job");
 assert.equal(after.gate.enoughEvidenceForScript,false);
 assert.equal(after.groups.find(g=>g.canonical===bad)!.resolution,undefined);
 assert.equal((db.prepare("SELECT count(*) n FROM research_claim_group_resolutions").get() as {n:number}).n,0);
 }finally{db.close();}
 }
});
test("targeted extraction rejects unanchored proposals and preserves empty attempts immutably",async()=>{
 const db=fixture();try{
 const initial=await verify(db,"job"),group=initial.groups.find(g=>g.canonical===bad)!;
 db.exec("INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('local','job','running','{}')");
 const input={researchRunId:"local",verificationRunId:initial.runId,groupId:group.id,target:bad,topic:"QR Code technology",purpose:"falsification" as const,trigger:"existing_source" as const,maxChunks:1};
 const attempt=await extractBlockerEvidence(db,"job","primary",input,async()=>({observations:[{kind:"counterevidence",evidence:"Invented source evidence not present in the stored source."}]}));
 assert.equal(attempt.observations,0);
 await assert.rejects(extractBlockerEvidence(db,"job","primary",input,async()=>({observations:[]})),/UNIQUE/);
 assert.throws(()=>db.prepare("DELETE FROM research_claim_extractions WHERE id=?").run(attempt.extractionId),/immutable|append-only/);
 const after=await verify(db,"job");assert.equal(after.gate.enoughEvidenceForScript,false);
 }finally{db.close();}
});

