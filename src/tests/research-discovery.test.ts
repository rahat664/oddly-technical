import { searxngProvider } from "../providers/searxng.js";
import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { initializeSchema, SCHEMA_VERSION } from "../db/schema.js";
import { fetchResearchSource } from "../core/research-source.js";
import { getFetchedResearchSource, startResearchClaimExtraction, saveResearchClaims } from "../db/research-claims.js";
import { verifyJobResearch } from "../core/verify-research.js";
import { beginResearchDiscoveryRun, canVerifyAfterSourceExtractionBudgetExhaustion, countReworkFindingsSinceValidation, discoverJobResearch, preparePriorityPolicySources, semanticallyDuplicateResearchClaim, suppressRedundantReworkCoreGroups, type DiscoveryDependencies } from "../core/discover-research.js";
import { loadDiscoveryConfig, DiscoveryConfigSchema } from "../core/research-discovery-config.js";
import { compactRetrievalTopic, planResearchQueries } from "../core/research-query-plan.js";
import { compareSelectedResearchCandidates, discoveryCandidateDiagnosticFactors, discoveryResultRelevance, normalizeDiscoveryUrl, rankDiscoveryCandidate } from "../core/research-discovery-ranking.js";
import { researchUrlPermission } from "../core/research-fetch.js";
import { researchBudget, spendResearchBudget, recordResearchBudgetOutcome, recordResearchBudgetRetry, recordResearchBudgetStructuredOutputFailure, withPhaseLlmAttemptLedger, withResearchBudgetOperation, type ResearchBudget } from "../core/research-budget.js";
import { configuredDiscoveryProvider, type DiscoveryProvider, type DiscoveryResult } from "../providers/research-discovery.js";
import { seedReviewedCanonicalSource } from "../core/research-source-seed.js";
import { decideResearchCandidate } from "../core/research-candidate-review.js";
import { researchEffectiveUrlPermission } from "../core/research-effective-permission.js";
import { sourceEligibleForClaimExtraction } from "../core/research-classification.js";
import { createResearchSourceCaptureSchemaV15 } from "../db/research-source-captures-v15.js";
import { buildApprovedPolicySourceSeeds, extendAuthorityRegistryWithAutonomousRules } from "../core/autonomous-research-source-policy.js";
import { loadAuthorityRegistry } from "../core/source-authority-registry.js";

const claim="Basic networking packets carry destination addresses.";
const now=()=>new Date("2026-09-09T12:00:00Z");
const safeNetwork={lookup:async()=>[{address:"93.184.216.34",family:4}],fetch:async()=>new Response(`<main>${claim} ${"Supporting technical context. ".repeat(12)}</main>`,{headers:{"content-type":"text/html"}})};
function database() {
    const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);
    db.exec("INSERT INTO jobs(id,content_type,topic,status,current_stage) VALUES('job','short','Basic networking','running','research')");return db;
}
const verify:NonNullable<DiscoveryDependencies["verify"]>=(db,id)=>verifyJobResearch(db,id,{now,
    assess:async()=>({directness:"direct",reasoning:"Test evidence directly entails claim."}),
    compare:async()=>({relation:"unrelated",sameScope:false,confidence:95,sameOrigin:false,originEvidenceFirst:"",originEvidenceSecond:"",reasoning:"Different propositions."})});
const fetchSource:NonNullable<DiscoveryDependencies["fetchSource"]>=(db,id,url)=>fetchResearchSource(db,id,url,safeNetwork);
const extract:NonNullable<DiscoveryDependencies["extract"]>=async(db,id,sourceId)=>{
    const source=getFetchedResearchSource(db,id,sourceId)!;
    assert.ok(source.content_text.includes(claim));
    assert.ok(!source.content_text.includes("SNIPPET_ONLY_FALSE_ASSERTION"));
    const extraction=startResearchClaimExtraction(db,source,"discovery-test");
    const claims=[{claim,evidence:claim,importance:4,confidence:99}];
    saveResearchClaims(db,id,sourceId,extraction,claims);return {claims};
};
const result=(url:string,rank=1,snippet="Navigation only"):DiscoveryResult=>({url,rank,title:"Basic networking technical documentation",snippet,provider:"fake",discovered_at:now().toISOString()});
const fake=(results:DiscoveryResult[]):DiscoveryProvider=>({name:"fake",search:async()=>results});
const dependencies=(provider:DiscoveryProvider):DiscoveryDependencies=>({provider,fetchSource,extract,verify});
const scalar=(db:Database.Database,sql:string,...args:string[])=> (db.prepare(sql).get(...args) as {n:number}).n;

test("phase recovery HTTP cap denies transport after admitted attempts",async()=>{
    let admissions=0,transports=0;
    const ledger={admit(){admissions++;return `call-${admissions}`;},finish(){}};
    await withPhaseLlmAttemptLedger(ledger as any,"attempt",async()=>{
        for(let i=0;i<3;i++){
            const call=spendResearchBudget("llm",{provider:"mock",model:"mock"});
            assert.ok(call);transports++;
        }
    },{maxAttempts:3});
    assert.equal(admissions,3);assert.equal(transports,3);
    admissions=0;transports=0;
    await assert.rejects(withPhaseLlmAttemptLedger(ledger as any,"attempt",async()=>{
        for(let i=0;i<4;i++){
            const call=spendResearchBudget("llm",{provider:"mock",model:"mock"});
            transports++;assert.ok(call);
        }
    },{maxAttempts:3}),/research_llm_budget_exhausted/);
    assert.equal(admissions,3);assert.equal(transports,3,"denied attempt must not reach transport");
});

test("source extraction exhaustion permits verification of completed checkpoints only when independent budgets remain",()=>{
    const base:ResearchBudget={llm:8,network:2,maxLlm:64,maxNetwork:64,exhausted:"llm",exhaustedOperation:"source_extraction",
        maxLlmCallsByOperation:{source_extraction:8,verification_initial:40},
        llmAttemptsByOperation:{source_extraction:{attempts:8,sourceIds:["source-a"]}}};
    assert.equal(canVerifyAfterSourceExtractionBudgetExhaustion(base),true);
    assert.equal(canVerifyAfterSourceExtractionBudgetExhaustion({...base,llm:64}),false,"global exhaustion cannot be bypassed");
    assert.equal(canVerifyAfterSourceExtractionBudgetExhaustion({...base,exhaustedOperation:"verification_initial"}),false);
    assert.equal(canVerifyAfterSourceExtractionBudgetExhaustion({...base,llmAttemptsByOperation:{...base.llmAttemptsByOperation,
        verification_initial:{attempts:40,sourceIds:[]}}}),false,"the verification operation ceiling remains enforced");
    assert.equal(canVerifyAfterSourceExtractionBudgetExhaustion({...base,maxLlmCallsByOperation:{source_extraction:8,verification_initial:0}}),false);
});

test("discovery active-run check and insert are atomic across callers",()=>{
    const db=database();try{
        const config={...loadDiscoveryConfig(),max_rounds:1};
        beginResearchDiscoveryRun(db,{runId:"atomic-first",jobId:"job",researchStageRunId:null,config});
        assert.throws(()=>beginResearchDiscoveryRun(db,{runId:"atomic-second",jobId:"job",researchStageRunId:null,config}),/already running/);
        assert.equal(scalar(db,"SELECT COUNT(*) AS n FROM research_discovery_runs WHERE status='running'"),1);
    }finally{db.close();}
});

test("an already-fetched policy seed re-extracts a refreshed capture before verification and reuses only its exact compatible extraction",async()=>{
 const db=database();try{
  createResearchSourceCaptureSchemaV15(db);const topic="Why airplane windows have a tiny hole";
  db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(topic);
  const rule={id:"test-airbus-window",host:"safetyfirst.airbus.com",pathMatch:"exact" as const,pathPrefix:"/under-the-spotlights/",queryParameters:{"airbus-iframe":"true","airbus-post":"2055"},sourceType:"official_first_party" as const,tier:"A" as const,publisher:"Airbus",appliesTo:["aircraft cabin window construction"],topicTerms:["airplane windows"],topicContextTerms:["airplane windows"],claimTerms:["vent hole","pressure"]};
  const seeds=buildApprovedPolicySourceSeeds([rule],topic);assert.equal(seeds.length,1);const url=seeds[0]!.url;
  const oldText="Historical Airbus source capture. The vent hole admits cabin pressure into the space between panes. ".repeat(5);
  const newText="Refreshed Airbus source capture, explicitly scoped to this aircraft design. The vent hole admits cabin pressure into the inter-pane space. ".repeat(5);
  const digest=(text:string)=>createHash("sha256").update(text,"utf8").digest("hex"),oldHash=digest(oldText),newHash=digest(newText);
  db.prepare(`INSERT INTO research_sources(id,job_id,url,canonical_url,title,publisher,fetched_at,http_status,content_text,content_sha256,status,metadata_json,domain,content_type,content_bytes)
   VALUES('versioned-source','job',?,?, 'Cabin windows','Airbus',?,200,?,?,'fetched','{}','safetyfirst.airbus.com','text/html',?)`).run(url,url,now().toISOString(),oldText,oldHash,Buffer.byteLength(oldText));
  db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,content_bytes,content_text,content_sha256,metadata_json)
   VALUES('version-1','job','versioned-source',1,'legacy_snapshot',?,?,?,?,'{}')`).run(url,Buffer.byteLength(oldText),oldText,oldHash);
  db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,response_sha256,content_bytes,content_text,content_sha256,metadata_json)
   VALUES('version-2','job','versioned-source',2,'initial_fetch',?,? ,?,?,?,'{}')`).run(url,"a".repeat(64),Buffer.byteLength(newText),newText,newHash);
  const historical=startResearchClaimExtraction(db,{id:"versioned-source",job_id:"job",url,title:"Cabin windows",content_text:oldText,content_sha256:oldHash},"old-prompt");
  saveResearchClaims(db,"job","versioned-source",historical,[{claim:"The vent hole admits pressure into the inter-pane space.",evidence:"The vent hole admits cabin pressure into the space between panes.",importance:5,confidence:90}]);
  db.prepare("UPDATE research_sources SET content_text=?,content_sha256=?,content_bytes=? WHERE id='versioned-source'").run(newText,newHash,Buffer.byteLength(newText));
  const registry=extendAuthorityRegistryWithAutonomousRules(loadAuthorityRegistry(),[rule]);const usage:ResearchBudget={llm:0,network:0,maxLlm:12,maxNetwork:8};
  let generated=0,extractInvocations=0;const extractor:NonNullable<DiscoveryDependencies["extract"]>=async(db,id,sourceId)=>{
   extractInvocations++;const source=getFetchedResearchSource(db,id,sourceId)!;
   const existing=db.prepare("SELECT id FROM research_claim_extractions WHERE job_id=? AND source_id=? AND source_sha256=? AND status='completed' AND prompt_version='current-test-prompt' AND model='current-test-model' ORDER BY rowid DESC LIMIT 1").get(id,sourceId,source.content_sha256) as {id:string}|undefined;
   if(existing){const claims=db.prepare("SELECT claim_text AS claim,evidence_text AS evidence,importance,confidence FROM research_claims WHERE extraction_id=?").all(existing.id) as any[];return {extractionId:existing.id,claims};}
   generated++;const extraction=startResearchClaimExtraction(db,source,"current-test-prompt");db.prepare("UPDATE research_claim_extractions SET model='current-test-model' WHERE id=?").run(extraction);
   const claim="The vent hole admits cabin pressure into the inter-pane space.";const evidence="The vent hole admits cabin pressure into the inter-pane space.";
   saveResearchClaims(db,id,sourceId,extraction,[{claim,evidence,importance:5,confidence:90}]);return {extractionId:extraction,claims:[{claim,evidence,importance:5,confidence:90}]};
  };
  const input={db,jobId:"job",runId:"version-test-run",stageRunId:null,topic,seeds,config:loadDiscoveryConfig(),usage,
   permissionForUrl:()=>({status:"allowed" as const,reason:"approved_test_seed"}),sourceRegistry:registry,
   fetchSource:async()=>{throw new Error("refreshed seeded source must not be fetched again");},extract:extractor};
  const first=await preparePriorityPolicySources(input);assert.equal(first.fetched,0);assert.equal(first.existingSourcesProcessed,1);assert.equal(generated,1);
  assert.equal((db.prepare("SELECT source_sha256 FROM research_claim_extractions WHERE id<>? AND source_id='versioned-source' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(historical) as any).source_sha256,newHash);
  const second=await preparePriorityPolicySources({...input,runId:"version-test-run-2"});assert.equal(second.reusedExtractions,1);assert.equal(generated,1);assert.equal(extractInvocations,2);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM research_claim_extractions WHERE source_id='versioned-source' AND source_sha256=? AND status='completed'").get(newHash) as any).n,1);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM research_claims WHERE extraction_id=?").get(historical) as any).n,1,"historical claims are append-only");
  assert.equal(db.pragma("integrity_check",{simple:true}),"ok");assert.deepEqual(db.pragma("foreign_key_check"),[]);
 }finally{db.close();}
});

test("rework suppresses only redundant current core groups against accepted baseline",()=>{
    const baseline={priorValidatedEvidence:[{claimId:"baseline",evidence:"QR Code has error correction capability to restore data if the code is dirty or damaged.",groupId:"baseline-group"}],reason:"insufficient_script_evidence_for_duration",objective:"additional evidence",sourceScriptGenerationStageRunId:"script",sourceResearchValidationStageRunId:"validation"};
    const duplicate={id:"duplicate-group",canonical:"QR codes have error correction capability to restore data if the code is dirty or damaged.",status:"unverified",coreReasons:["high_importance_topic_relevant"],factors:{materialContradiction:false,unresolvedMaterialPotentialContradiction:false}};
    const distinct={id:"distinct-group",canonical:"QR error correction is capable of byte-level correction for concentrated burst errors.",status:"unverified",coreReasons:["high_importance_topic_relevant"],factors:{materialContradiction:false,unresolvedMaterialPotentialContradiction:false}};
    const verification:any={groups:[duplicate,distinct],gate:{coreGroupIds:[duplicate.id,distinct.id],nonCoreGroupIds:[],coreGroupReasons:{},gateBlockers:[`core_group_unverified:${duplicate.id}`,`core_group_stale:${duplicate.id}`,`core_group_unverified:${distinct.id}`]}};
    const effective=suppressRedundantReworkCoreGroups(verification,baseline as any);
    assert.deepEqual(effective.groups.map((group:any)=>group.id),[distinct.id]);
    assert.ok(effective.gate.gateBlockers.includes(`core_group_unverified:${distinct.id}`));
    assert.ok(!effective.gate.gateBlockers.some((item:string)=>item.includes(duplicate.id)));
});

test("planner includes exact, primary, technical and counterclaim queries",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const queries=planResearchQueries("Basic networking",verification,[],1,6);
        assert.equal(queries.find(q=>q.query_kind==="exact_topic")!.query,"Basic networking");
        for(const kind of ["primary_source","technical","counterclaim"])assert.ok(queries.some(q=>q.query_kind===kind));
        assert.ok(!queries.some(q=>q.query_kind==="recent"));
    }finally{db.close();}
});

test("later non-rework rounds add bounded source-type alternatives without granting authority",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const queries=planResearchQueries("Why airplane windows have a tiny hole",verification,[],2,6);
        assert.ok(queries.some(query=>query.purpose.includes("manufacturer or original technical documentation")));
        assert.ok(queries.some(query=>query.purpose.includes("regulator or academic technical reference")));
        assert.ok(queries.some(query=>query.purpose.includes("independent scholarly evidence")));
        assert.ok(queries.every(query=>query.preferred_source_tiers.length>0),"source hints are not authority or fetch permission");
    }finally{db.close();}
});

test("planner adds only narrowly reviewed and fetch-approved QR authority references",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const queries=planResearchQueries("Why QR codes can still work when part of the code is damaged",verification,[],1,6);
        const targeted=queries.filter(query=>query.purpose.startsWith("Search reviewed, fetch-approved "));
        assert.equal(targeted.length,2);
        assert.ok(targeted.some(query=>query.retrievalQuery.includes("site:www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp")));
        assert.ok(targeted.some(query=>query.retrievalQuery.includes("site:www.iso.org/standard/83389.html")));
        assert.ok(targeted.every(query=>query.query_kind==="primary_source" && researchUrlPermission(`https://${query.retrievalQuery.match(/site:([^ ]+)/)![1]!}`).status==="allowed"));
        assert.ok(!queries.some(query=>query.retrievalQuery.includes("site:pmc.ncbi.nlm.nih.gov")));
    }finally{db.close();}
});

test("rework planner separates prior validated evidence from the search objective",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const queries=planResearchQueries("Why QR codes survive damage",verification,[],1,6,{
            reason:"insufficient_script_evidence_for_duration",
            objective:"Seek additional independently sourced QR-specific evidence without treating targets as facts.",
            sourceScriptGenerationStageRunId:"script-7",
            sourceResearchValidationStageRunId:"validation-1",
            priorValidatedEvidence:[{claimId:"claim-1",groupId:"group-1",evidence:"QR codes have error correction capability to restore data if dirty or damaged."}],
        });
        assert.match(queries[0]!.query,/Additional evidence objective/);
        assert.match(queries[0]!.query,/Previously validated coverage/);
        assert.match(queries[0]!.query,/do not treat search targets as facts/);
        assert.ok(queries.every(query=>!query.query.includes("claim-1")));
    }finally{db.close();}
});

test("rework discovery does not short-circuit when the prior gate already passes",async()=>{
    const db=database();try{
        let searches=0;
        const passing:NonNullable<DiscoveryDependencies["verify"]>=async(db,id)=>{const v=await verify(db,id);v.gate.enoughEvidenceForScript=true;return v;};
        const run=await discoverJobResearch(db,"job",{
            provider:{name:"rework-provider",search:async()=>{searches++;return []; }},
            verify:passing,
            reworkContext:{reason:"insufficient_script_evidence_for_duration",objective:"Seek an additional independently sourced dimension.",sourceScriptGenerationStageRunId:"script-7",sourceResearchValidationStageRunId:"validation-1",priorValidatedEvidence:[{claimId:"claim-1",groupId:"group-1",evidence:"Existing validated coverage."}]}
        });
        assert.ok(searches>0);assert.ok(run.rounds.length>0);assert.equal(run.stopReason,"no_results");
    }finally{db.close();}
});

test("rework completion distinguishes relevant pending approval from the generic passing gate",async()=>{
    const db=database();try{
        const passing:NonNullable<DiscoveryDependencies["verify"]>=async(db,id)=>{const v=await verify(db,id);v.gate.enoughEvidenceForScript=true;return v;};
        const run=await discoverJobResearch(db,"job",{config:{...loadDiscoveryConfig(),max_rounds:1,max_results_per_query:1,max_queries_per_round:6},provider:fake([{url:"https://unknown.example/qr-error-correction",title:"QR Code Error Correction for Damaged Symbols",snippet:"QR damage recovery",rank:1,provider:"fake",discovered_at:now().toISOString()}]),verify:passing,reworkContext:{reason:"insufficient_script_evidence_for_duration",objective:"Seek additional QR evidence",sourceScriptGenerationStageRunId:"script-7",sourceResearchValidationStageRunId:"validation-1",priorValidatedEvidence:[]}});
        assert.equal(run.reworkOutcome,"pending_relevant_candidate_approval");assert.equal(run.relevantPendingApprovalCount,1);assert.equal(run.gate?.enoughEvidenceForScript,true);
    }finally{db.close();}
});

test("rework counts completed post-validation extraction findings without refetching",async()=>{
    const db=database();try{
        const sourceText="QR code source text with a technical finding.";
        db.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at)
            VALUES('validation-1','job','research_validation','completed',1,'2026-09-09 11:59:00','2026-09-09 12:00:00')`).run();
        db.prepare(`INSERT INTO research_sources(id,job_id,url,status,content_text,content_sha256)
            VALUES('source-new','job','https://en.wikipedia.org/wiki/New','fetched',?,?)`).run(sourceText,"hash-new");
        db.prepare(`INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,prompt_version)
            VALUES('extraction-new','job','source-new','hash-new','running','test')`).run();
        db.prepare(`INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified)
            VALUES('claim-new','job','source-new','extraction-new','New technical finding.', 'QR code source text with a technical finding.', 4, 90, 1)`).run();
        db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at='2026-09-10 12:00:00' WHERE id='extraction-new'").run();
        const passing:NonNullable<DiscoveryDependencies["verify"]>=async(db,id)=>{const v=await verify(db,id);v.gate.enoughEvidenceForScript=true;return v;};
        const run=await discoverJobResearch(db,"job",{
            provider:{name:"rework-provider",search:async()=>[]},verify:passing,
            config:{...loadDiscoveryConfig(),max_rounds:1},
            reworkContext:{reason:"insufficient_script_evidence_for_duration",objective:"Seek additional evidence.",sourceScriptGenerationStageRunId:"script-7",sourceResearchValidationStageRunId:"validation-1",priorValidatedEvidence:[]},
        });
        assert.equal(run.reworkOutcome,"meaningful_new_coverage");
        assert.equal(run.persistedReworkFindingCount,1);
        assert.equal(run.newFindingCount,1);
        assert.equal(run.newFetchedSourceCount,0);
    }finally{db.close();}
});

test("passing local rework evidence skips external discovery",async()=>{
    const db=database();try{
        db.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at)
            VALUES('validation-local','job','research_validation','completed',1,'2026-09-09 11:59:00','2026-09-09 12:00:00')`).run();
        db.prepare(`INSERT INTO research_sources(id,job_id,url,status,content_text,content_sha256)
            VALUES('source-local','job','https://example.com/qr','fetched','Persisted QR source evidence.','hash-local')`).run();
        db.prepare(`INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,prompt_version,created_at)
            VALUES('extraction-local','job','source-local','hash-local','running','test','2026-09-10 12:00:00')`).run();
        db.prepare(`INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified,created_at)
            VALUES('claim-local','job','source-local','extraction-local','QR codes use a distinct verified capability.','Persisted QR source evidence.',4,95,1,'2026-09-10 12:00:00')`).run();
        db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at='2026-09-10 12:00:00' WHERE id='extraction-local'").run();
        let searches=0;
        const passing:NonNullable<DiscoveryDependencies["verify"]>=async(db,id)=>{const v=await verify(db,id);v.gate.enoughEvidenceForScript=true;return v;};
        const run=await discoverJobResearch(db,"job",{provider:{name:"must-not-run",search:async()=>{searches++;return[];}},verify:passing,
            reworkContext:{reason:"insufficient_script_evidence_for_duration",objective:"Use existing source evidence first.",sourceScriptGenerationStageRunId:"script",sourceResearchValidationStageRunId:"validation-local",priorValidatedEvidence:[]}});
        assert.equal(run.stopReason,"gate_passed_with_new_local_evidence");assert.equal(run.persistedReworkFindingCount,1);
        assert.equal(run.reworkOutcome,"meaningful_new_coverage");assert.equal(run.rounds.length,0);assert.equal(searches,0);
    }finally{db.close();}
});

test("rework novelty excludes post-validation duplicate claim rows",()=>{
    const db=database();try{
        db.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at,finished_at)
            VALUES('validation-1','job','research_validation','completed',1,'2026-09-09 11:59:00','2026-09-09 12:00:00')`).run();
        const source="source-denso";
        db.prepare(`INSERT INTO research_sources(id,job_id,url,status,content_text,content_sha256)
            VALUES(?, 'job','https://www.qrcode.com/en/about/error_correction.html','fetched','persisted','hash-denso')`).run(source);
        const insertExtraction=db.prepare(`INSERT INTO research_claim_extractions(id,job_id,source_id,source_sha256,status,prompt_version,started_at,finished_at,created_at)
            VALUES(?, 'job',?,'hash-denso','running','test',?,NULL,?)`);
        const insertClaim=db.prepare(`INSERT INTO research_claims(id,job_id,source_id,extraction_id,claim_text,evidence_text,importance,confidence,evidence_verified,created_at)
            VALUES(?, 'job',?,?,?,?,4,95,1,?)`);
        insertExtraction.run('old-extraction',source,'2026-09-08 11:59:00','2026-09-08 11:59:00');
        insertClaim.run('old-claim',source,'old-extraction','Four error correction levels are available for users to choose according to the operating environment.','Four error correction levels are available for users to choose according to the operating environment.','2026-09-08 12:00:00');
        insertClaim.run('old-restoration',source,'old-extraction','QR Code has error correction capability to restore data if the code is dirty or damaged.','QR Code has error correction capability to restore data if the code is dirty or damaged.','2026-09-08 12:00:00');
        db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at='2026-09-08 12:00:00' WHERE id='old-extraction'").run();
        insertExtraction.run('new-extraction',source,'2026-09-11 01:22:28','2026-09-11 01:22:28');
        insertClaim.run('new-duplicate',source,'new-extraction','Four error correction levels are available for users to choose according to the operating environment.','Four error correction levels are available for users to choose according to the operating environment.','2026-09-11 01:23:30');
        insertClaim.run('new-numeric',source,'new-extraction','The error correction rate for total codewords is 25% which corresponds to QR Code error correction Level Q.','In this case, the total codewords are 200, 50 of which can be corrected. Thus, the error correction rate for the total codewords is 25%. This corresponds to QR Code error correction Level Q.','2026-09-11 01:23:30');
        insertClaim.run('new-restoration-duplicate',source,'new-extraction','QR Code has error correction capability to restore data if the code is dirty or damaged.','QR Code has error correction capability to restore data if the code is dirty or damaged.','2026-09-11 01:23:30');
        db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at='2026-09-11 01:23:30' WHERE id='new-extraction'").run();
        const context={reason:"insufficient_script_evidence_for_duration" as const,objective:"additional evidence",sourceScriptGenerationStageRunId:"script-8",sourceResearchValidationStageRunId:"validation-1",priorValidatedEvidence:[]};
        assert.equal(semanticallyDuplicateResearchClaim("QR codes have error correction capability to restore data if the code is dirty or damaged.",["QR Code has error correction capability to restore data if the code is dirty or damaged."]),true);
        assert.equal(countReworkFindingsSinceValidation(db,"job",context),1);
    }finally{db.close();}
});

test("numerical and stale blockers produce targeted original-source and recent queries",async()=>{
    const db=database();try{
        const source=await fetchSource(db,"job","https://en.wikipedia.org/wiki/Numbers");await extract(db,"job",source.id);
        const verification=await verify(db,"job");
        const group=verification.groups[0]!;
        group.canonical="QR codes restore 50 percent of damaged bytes.";
        group.factors.numericalRequired=true;group.factors.numericalPassed=false;
        group.factors.current=true;group.factors.freshnessPassed=false;
        const queries=planResearchQueries("Why QR codes survive damage",verification,[],1,6);
        const original=queries.find(q=>q.query_kind==="original_source")!;
        assert.match(original.query,/specification.*dataset.*denominator/);
        assert.equal(original.target_claim_group_id,group.id);assert.deepEqual(original.preferred_source_tiers,["A"]);
        assert.equal(queries.find(q=>q.query_kind==="recent")!.freshness_requirement,"changing");
    }finally{db.close();}
});

test("candidate normalization collapses fragments, tracking, path encoding and query order",()=>{
    assert.equal(normalizeDiscoveryUrl("https://EN.wikipedia.org/wiki/%54est/?b=2&utm_source=x&a=1#section"),
        normalizeDiscoveryUrl("https://en.wikipedia.org/wiki/Test?a=1&b=2"));
    assert.notEqual(normalizeDiscoveryUrl("https://en.wikipedia.org/wiki/Test"),normalizeDiscoveryUrl("https://en.wikipedia.org/wiki/test"));
});

test("candidate diagnostics preserve ranking relevance separately from metadata relevance compatibly",()=>{
    const rankingFactors={authority:50,relevance:13.8,providerRank:9};
    const diagnostics=discoveryCandidateDiagnosticFactors(rankingFactors,100,{reviewedSeedId:"seed"});
    assert.deepEqual(diagnostics,{authority:50,relevance:100,providerRank:9,reviewedSeedId:"seed",rankingRelevance:13.8,metadataRelevance:100});
    assert.equal(rankingFactors.relevance,13.8,"diagnostic serialization does not mutate the score inputs");
});

test("registry authority ranks relevant primary above explainers, with circular-source penalties",async()=>{
    const db=database();try{
        const query=planResearchQueries("QR Code technical error correction",await verify(db,"job"),[],1,6).find(q=>q.query_kind==="primary_source")!;
        const primary=rankDiscoveryCandidate(result("https://qrcode.com/en/about/error_correction.html",5),query,"QR Code technical error correction",[]);
        const secondary=rankDiscoveryCandidate(result("https://en.wikipedia.org/wiki/QR_code"),query,"QR Code technical error correction",[]);
        assert.equal(primary.authority_hint,"A");assert.ok(primary.score>secondary.score);
        assert.equal(primary.discovery_status,"approval_required","authority never grants network permission");
        const circular=rankDiscoveryCandidate(result("https://en.wikipedia.org/wiki/QR_code"),query,"QR Code technical error correction",[],true);
        assert.ok(circular.score<secondary.score);assert.equal(circular.factors.circular,-25);
        assert.ok(rankDiscoveryCandidate(result("https://en.wikipedia.org/wiki/QR_code"),query,"QR Code technical error correction",["en.wikipedia.org"]).score<secondary.score);
    }finally{db.close();}
});

test("social and document-sharing candidates rank below comparable technical sources without gaining authority",async()=>{
    const db=database();try{
        const query=planResearchQueries("Why airplane windows have a tiny hole",await verify(db,"job"),[],1,6)
            .find(item=>item.query_kind==="technical")!;
        const metadata="Airplane window pressure engineering technical explanation";
        const community=rankDiscoveryCandidate(result("https://www.facebook.com/groups/aviation/post/1",1,metadata),query,"Why airplane windows have a tiny hole",[]);
        const documentHost=rankDiscoveryCandidate(result("https://www.scribd.com/document/123/aircraft-window",1,metadata),query,"Why airplane windows have a tiny hole",[]);
        const technical=rankDiscoveryCandidate(result("https://aerospace.example.edu/aircraft-window-pressure",1,metadata),query,"Why airplane windows have a tiny hole",[]);
        assert.ok(community.score<technical.score);assert.ok(documentHost.score<technical.score);
        assert.equal(community.authority_hint,null);assert.equal(documentHost.authority_hint,null);
        assert.equal(community.discovery_status,"approval_required","ranking does not override network permission");
    }finally{db.close();}
});

test("unknown domains require approval and unsafe URLs remain blocked",()=>{
    assert.equal(researchUrlPermission("https://unknown.example/page").status,"approval_required");
    for(const url of ["http://google.com/test","https://127.0.0.1","https://user:secret@google.com/test"])
        assert.equal(researchUrlPermission(url).status,"blocked_by_policy");
    assert.equal(researchUrlPermission("https://google.com.attacker.test/test").status,"approval_required");
    assert.equal(researchUrlPermission("https://developers.google.com/docs/networking").status,"allowed");
});

test("reviewed QR research hosts are narrowly allowlisted",()=>{
    assert.equal(researchUrlPermission("https://www.qrcode.com/en/about/error_correction.html").status,"allowed");
    assert.equal(researchUrlPermission("https://www.qrcode.com/en/about/").status,"approval_required");
    assert.equal(researchUrlPermission("https://qrcode.com/en/about/error_correction.html").status,"approval_required");
    assert.equal(researchUrlPermission("https://pmc.ncbi.nlm.nih.gov/articles/PMC12192636").status,"allowed");
    assert.equal(researchUrlPermission("https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp").status,"allowed");
    assert.equal(researchUrlPermission("https://pmc.ncbi.nl.attacker.test/articles/PMC12192636").status,"approval_required");
    assert.equal(researchUrlPermission("https://www.keyence.com.attacker.test/qr").status,"approval_required");
    assert.equal(researchUrlPermission("http://pmc.ncbi.nlm.nih.gov/articles/PMC12192636").status,"blocked_by_policy");
    assert.equal(researchUrlPermission("https://www.ncbi.nlm.nih.gov/pmc/articles/PMC12192636").status,"approval_required");
    assert.equal(researchUrlPermission("https://unrelated.example/qr").status,"approval_required");
    assert.equal(researchUrlPermission("https://link.springer.com/chapter/10.1007/978-3-319-40253-6_25").status,"allowed");
    assert.equal(researchUrlPermission("https://www.mdpi.com/2073-8994/10/4/95").status,"allowed");
    assert.equal(researchUrlPermission("https://www.ece.unb.ca/cgi-bin/tervo/qrcode3.pl").status,"allowed");
    for(const url of [
        "https://link.springer.com/chapter/10.1007/other",
        "https://link.springer.com/article/10.1007/example",
        "https://doi.org/10.1007/978-3-319-40253-6_25",
        "https://www.researchgate.net/publication/304614728_Exploiting_the_Error_Correction_Mechanism_in_QR_Codes_for_Secret_Sharing",
        "https://link.springer.com.attacker.example/chapter/10.1007/978-3-319-40253-6_25",
        "https://www.mdpi.com/",
        "https://www.mdpi.com/2073-8994/10/4/96",
        "https://www.mdpi.com/2073-8994/11/1/1",
        "https://doi.org/10.3390/sym10040095",
        "https://www.mdpi.com/pdf/example",
        "https://mdpi.com.attacker.example/2073-8994/10/4/95",
        "https://www.ece.unb.ca/",
        "https://www.ece.unb.ca/cgi-bin/tervo/other.pl",
        "https://www.ece.unb.ca/other/page.html",
        "http://www.ece.unb.ca/cgi-bin/tervo/qrcode3.pl",
        "https://www.ece.unb.ca.attacker.example/cgi-bin/tervo/qrcode3.pl",
    ]) assert.equal(researchUrlPermission(url).status,url.startsWith("http://")?"blocked_by_policy":"approval_required",url);
});

test("reviewed canonical seed enters the normal discovery candidate and fetch path",async()=>{
    const db=database();try{
        db.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at)
            VALUES('research-1','job','research','running',1,'2026-09-09 12:00:00')`).run();
        const seed=seedReviewedCanonicalSource(db,"job","https://www.iso.org/standard/83389.html","reviewed_canonical_source");
        assert.equal(seed.researchStageRunId,"research-1");
        const run=await discoverJobResearch(db,"job",{config:{...loadDiscoveryConfig(),max_rounds:1,max_queries_per_round:6,max_results_per_query:1,max_sources_per_round:1},provider:fake([]),verify,fetchSource,extract});
        assert.equal(run.rounds[0]!.fetched,1);
        const candidate=db.prepare("SELECT provider,discovery_status,factors_json FROM research_discovery_candidates WHERE research_run_id=? AND url=?").get(run.runId,"https://www.iso.org/standard/83389.html") as {provider:string;discovery_status:string;factors_json:string};
        assert.equal(candidate.provider,"reviewed_seed");assert.equal(candidate.discovery_status,"allowed");assert.match(candidate.factors_json,/reviewedSeedId/);
    }finally{db.close();}
});

test("new approved source URLs are exact-only, and seeded fetch preserves their canonical slash",async()=>{
    const dynamsoft="https://www.dynamsoft.com/blog/insights/read-damaged-barcodes/";
    const scandit="https://www.scandit.com/products/barcode-scanning/symbologies/qr-code/";
    for(const exact of [dynamsoft,scandit]) assert.deepEqual(researchUrlPermission(exact),{status:"allowed",reason:"trusted_exact_url_policy"});
    for(const variant of [
        "https://www.dynamsoft.com/blog/insights/read-damaged-barcodes",
        "https://www.dynamsoft.com/blog/insights/read-damaged-barcodes/child",
        "https://dynamsoft.com/blog/insights/read-damaged-barcodes/",
        "https://x.www.dynamsoft.com/blog/insights/read-damaged-barcodes/",
        "https://www.dynamsoft.com/blog/insights/read-damaged-barcodes/?source=search",
        "https://www.scandit.com/products/barcode-scanning/symbologies/qr-code/child",
        "https://x.www.scandit.com/products/barcode-scanning/symbologies/qr-code/",
        "https://www.scandit.com/products/barcode-scanning/symbologies/qr-code/?source=search",
    ]) assert.equal(researchUrlPermission(variant).status,"approval_required",variant);
    assert.equal(researchUrlPermission("http://www.dynamsoft.com/blog/insights/read-damaged-barcodes/").status,"blocked_by_policy");
    const db=database();const fetched:string[]=[];let searchCalls=0;
    try{
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run("Why QR codes can still work when part of the code is damaged");
        db.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at)
            VALUES('research-exact','job','research','running',1,'2026-09-09 12:00:00')`).run();
        seedReviewedCanonicalSource(db,"job",dynamsoft,"explicitly approved exact URL");
        seedReviewedCanonicalSource(db,"job",scandit,"explicitly approved exact URL");
        const run=await discoverJobResearch(db,"job",{
            config:{...loadDiscoveryConfig(),max_rounds:1,max_queries_per_round:6,max_results_per_query:1,max_sources_per_round:2},
            provider:{name:"test",search:async()=>{searchCalls++;return [];}},
            verify,
            fetchSource:async(database,id,url)=>{fetched.push(url);return fetchResearchSource(database,id,url,safeNetwork);},
            extract:async()=>({claims:[]}),
        });
        assert.equal(searchCalls,6,"normal search discovery must still run within its configured bounded query count");
        assert.deepEqual(fetched,[dynamsoft,scandit]);
        assert.equal(run.rounds[0]!.fetched,2);
    }finally{db.close();}
});

test("seeded fetch re-verification keeps redundant rework groups suppressed",async()=>{
    const db=database();try{
        db.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('research-1','job','research','running',1,'2026-09-09 12:00:00')`).run();
        seedReviewedCanonicalSource(db,"job","https://www.iso.org/standard/83389.html","reviewed_canonical_source");
        const duplicate={id:"duplicate-group",canonical:"QR codes have error correction capability to restore data if the code is dirty or damaged.",status:"unverified",confidence:30,coreReasons:["high_importance_topic_relevant"],factors:{materialContradiction:false,unresolvedMaterialPotentialContradiction:false,importance:5,sensitive:false,numericalRequired:false,current:false,freshnessPassed:false,humanReviewRequired:true}};
        const raw=()=>({runId:null,groups:[duplicate],gate:{coreGroupIds:[duplicate.id],nonCoreGroupIds:[],coreGroupReasons:{[duplicate.id]:["high_importance_topic_relevant"]},gateBlockers:[`core_group_review_required:${duplicate.id}`,`core_group_stale:${duplicate.id}`,`core_group_unverified:${duplicate.id}`],enoughEvidenceForScript:false}} as any);
        const run:any=await discoverJobResearch(db,"job",{config:{...loadDiscoveryConfig(),max_rounds:1,max_queries_per_round:6,max_results_per_query:1,max_sources_per_round:1},provider:fake([]),verify:async()=>raw(),fetchSource,extract,reworkContext:{reason:"insufficient_script_evidence_for_duration",objective:"additional evidence",sourceScriptGenerationStageRunId:"script",sourceResearchValidationStageRunId:"validation",priorValidatedEvidence:[{claimId:"baseline",groupId:"baseline-group",evidence:"QR Code has error correction capability to restore data if the code is dirty or damaged."}]}});
        assert.equal(run.rounds[0]!.fetched,1);
        assert.deepEqual(run.rounds[0]!.blockers,[]);
        assert.equal(run.gate?.gateBlockers?.length,0);
    }finally{db.close();}
});

test("reviewed canonical seed accepts reviewed sources and rejects unapproved or attacker URLs before persistence",()=>{
    const accepted=database();try{
        accepted.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('research-1','job','research','running',1,'2026-09-09 12:00:00')`).run();
        const seed=seedReviewedCanonicalSource(accepted,"job","https://link.springer.com/chapter/10.1007/978-3-319-40253-6_25","reviewed_canonical_source");
        assert.equal(seed.permissionStatus,"allowed");
        const mdpi=seedReviewedCanonicalSource(accepted,"job","https://www.mdpi.com/2073-8994/10/4/95","reviewed_canonical_source");
        assert.equal(mdpi.permissionStatus,"allowed");
    }finally{accepted.close();}
    for(const url of ["https://link.springer.com/chapter/10.1007/other","https://doi.org/10.1007/978-3-319-40253-6_25","https://www.researchgate.net/publication/304614728","https://www.iso.org.attacker.example/standard/83389.html","https://www.mdpi.com/2073-8994/10/4/96","https://www.mdpi.com/","https://mdpi.com.attacker.example/2073-8994/10/4/95"]){
        const db=database();try{
            db.prepare(`INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('research-1','job','research','running',1,'2026-09-09 12:00:00')`).run();
            assert.throws(()=>seedReviewedCanonicalSource(db,"job",url,"reviewed_canonical_source"),/not allowed/);
            assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_reviewed_source_seeds").get() as {n:number}).n,0);
        }finally{db.close();}
    }
});

test("candidate review is exact-url and attempt scoped, with append-only decisions",()=>{
    const db=database();try{
        db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('research-1','job','research','running',6,'2026-09-09 12:00:00')").run();
        db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json) VALUES('run','job','research-1','running','{}')").run();
        db.prepare("INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,preferred_source_tiers,freshness_requirement) VALUES('query','run','job',1,'x','topic','x','[]','evergreen')").run();
        db.prepare("INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,provider,provider_rank,discovered_at,discovery_status,score,reason,factors_json) VALUES('candidate','run','query','https://unknown.example/qr','https://unknown.example/qr','unknown.example','QR','test',1,'2026-09-09T12:00:00Z','approval_required',1,'domain_not_allowed','{}')").run();
        assert.equal(researchEffectiveUrlPermission(db,"job","research-1","https://unknown.example/qr").status,"approval_required");
        const result=decideResearchCandidate(db,"candidate","approved","reviewed exact URL");
        assert.ok(result.seed);assert.equal(result.seed!.researchStageRunId,"research-1");
        assert.deepEqual(researchEffectiveUrlPermission(db,"job","research-1","https://unknown.example/qr"),{status:"allowed",reason:"reviewed_candidate_exact_url"});
        assert.equal(researchEffectiveUrlPermission(db,"job","research-1","https://unknown.example/other").status,"approval_required");
        assert.equal(researchEffectiveUrlPermission(db,"job","research-2","https://unknown.example/qr").status,"approval_required");
        assert.throws(()=>db.prepare("UPDATE research_candidate_reviews SET note='x'").run(),/append-only/);
        assert.throws(()=>db.prepare("DELETE FROM research_candidate_reviews").run(),/append-only/);
    }finally{db.close();}
});

test("hard URL security cannot be overridden by a candidate review",()=>{
    const db=database();try{
        db.prepare("INSERT INTO stage_runs(id,job_id,stage,status,attempt,started_at) VALUES('research-1','job','research','running',6,'2026-09-09 12:00:00')").run();
        db.prepare("INSERT INTO research_discovery_runs(id,job_id,research_stage_run_id,status,config_json) VALUES('run','job','research-1','running','{}')").run();
        db.prepare("INSERT INTO research_queries(id,research_run_id,job_id,round,query,query_kind,purpose,preferred_source_tiers,freshness_requirement) VALUES('query','run','job',1,'x','topic','x','[]','evergreen')").run();
        db.prepare("INSERT INTO research_discovery_candidates(id,research_run_id,query_id,url,normalized_url,domain,title,provider,provider_rank,discovered_at,discovery_status,score,reason,factors_json) VALUES('candidate','run','query','https://127.0.0.1/qr','https://127.0.0.1/qr','127.0.0.1','QR','test',1,'2026-09-09T12:00:00Z','approval_required',1,'unsafe_host','{}')").run();
        db.prepare("INSERT INTO research_candidate_reviews(id,job_id,research_stage_run_id,research_run_id,candidate_id,normalized_url,decision) VALUES('review','job','research-1','run','candidate','https://127.0.0.1/qr','approved')").run();
        assert.equal(researchEffectiveUrlPermission(db,"job","research-1","https://127.0.0.1/qr").status,"blocked_by_policy");
        assert.equal(researchEffectiveUrlPermission(db,"job","research-1","http://127.0.0.1/qr").status,"blocked_by_policy");
        assert.equal(researchEffectiveUrlPermission(db,"job","research-1","https://user:pass@unknown.example/qr").status,"blocked_by_policy");
    }finally{db.close();}
});

test("ISO 18004 permission is limited to the reviewed standard path",()=>{
    assert.equal(researchUrlPermission("https://www.iso.org/standard/83389.html").status,"allowed");
    for(const url of [
        "https://www.iso.org/standard/99999.html",
        "https://www.iso.org/publication/83389.html",
        "https://cdn.standards.iteh.ai/samples/83389/standard.pdf",
        "https://doi.org/10.1007/978-3-319-40253-6_25",
        "https://www.iso.org.attacker.example/standard/83389.html",
    ]) assert.equal(researchUrlPermission(url).status,"approval_required",url);
});

test("allowlisting does not bypass rework relevance",()=>{
    const query={query:"qr damaged error correction restore recovery",retrievalQuery:"qr damaged error correction restore recovery",query_kind:"exact_topic" as const,purpose:"topic",target_claim_group_id:null,preferred_source_tiers:["A","B"] as ("A"|"B")[],freshness_requirement:"evergreen" as const};
    const irrelevant=discoveryResultRelevance({url:"https://pmc.ncbi.nlm.nih.gov/articles/PMC12192636",title:"Pesticide labeling questions and answers",snippet:"Agricultural regulatory guidance",rank:1,provider:"fake",discovered_at:new Date().toISOString()},query,"Why QR codes survive damage");
    const relevant=discoveryResultRelevance({url:"https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp",title:"QR code error correction technical documentation",snippet:"Damaged QR recovery",rank:1,provider:"fake",discovered_at:new Date().toISOString()},query,"Why QR codes survive damage");
    assert.equal(irrelevant.relevant,false);assert.equal(irrelevant.reason,"irrelevant_to_research_objective");
    assert.equal(relevant.relevant,true);assert.equal(researchUrlPermission("https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp").status,"allowed");
});

test("rework query objects separate concise retrieval text from planner context",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const queries=planResearchQueries("Why QR codes survive damage",verification,[],1,3,{
            reason:"insufficient_script_evidence_for_duration",objective:"Seek additional QR-specific evidence without treating targets as facts.",
            sourceScriptGenerationStageRunId:"script-7",sourceResearchValidationStageRunId:"validation-1",
            priorValidatedEvidence:[{claimId:"claim-1",groupId:"group-1",evidence:"QR codes restore data when damaged."}],
        });
        assert.ok(queries.every(q=>q.retrievalQuery.length<400));
        assert.ok(queries.every(q=>q.plannerContext?.includes("Previously validated coverage")));
        assert.ok(queries.every(q=>!q.retrievalQuery.includes("Previously validated coverage")));
    }finally{db.close();}
});

test("rework retrieval queries strip conversational title framing and stay orthogonal",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const context={reason:"insufficient_script_evidence_for_duration" as const,objective:"Seek additional independently sourced evidence about damage limits and error correction without treating targets as facts.",sourceScriptGenerationStageRunId:"script-7",sourceResearchValidationStageRunId:"validation-1",priorValidatedEvidence:[{claimId:"claim-1",groupId:"group-1",evidence:"QR codes have error correction capability to restore data when dirty or damaged."}]};
        const kernel=compactRetrievalTopic("Why QR codes can still work when part of the code is damaged",context);
        assert.match(kernel,/\bqr\b/);assert.match(kernel,/error|correction/);assert.match(kernel,/damaged?/);
        const queries=planResearchQueries("Why QR codes can still work when part of the code is damaged",verification,[],1,3,context);
        assert.equal(queries.length,3);
        assert.ok(queries.every(q=>!q.retrievalQuery.startsWith("Why QR codes can still work")));
        assert.ok(queries.every(q=>!q.retrievalQuery.includes("Previously validated coverage")&&!q.retrievalQuery.includes("Additional evidence objective")));
        assert.ok(new Set(queries.map(q=>q.retrievalQuery)).size===3);
        assert.ok(queries.some(q=>q.query_kind==="primary_source"&&/official|specification|documentation/i.test(q.retrievalQuery)));
        assert.ok(queries.some(q=>q.query_kind==="technical"&&/levels|limits|mechanism|technical/i.test(q.retrievalQuery)));
    }finally{db.close();}
});

test("lane-aware ranking prefers official metadata for primary sources",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const query=planResearchQueries("QR code error correction",verification,[],1,6).find(q=>q.query_kind==="primary_source")!;
        const official=rankDiscoveryCandidate(result("https://standards.example/qr-code-specification",1,"Official QR Code error correction specification standard"),query,"QR code error correction",[]);
        const vendor=rankDiscoveryCandidate(result("https://vendor.example/blog/qr-code-error-correction",1,"QR code error correction explained for marketers"),query,"QR code error correction",[]);
        const forum=rankDiscoveryCandidate(result("https://forum.example/qr",1,"Community discussion about QR codes"),query,"QR code error correction",[]);
        assert.ok(official.score>vendor.score);assert.ok(official.score>forum.score);
        assert.equal(official.discovery_status,"approval_required");
    }finally{db.close();}
});

test("lane-aware ranking prefers engineering metadata for technical sources",async()=>{
    const db=database();try{
        const verification=await verify(db,"job");
        const query=planResearchQueries("QR code error correction",verification,[],1,6).find(q=>q.query_kind==="technical")!;
        const engineering=rankDiscoveryCandidate(result("https://research.example/qr-error-correction-paper",1,"Engineering research paper on QR error correction implementation and limits"),query,"QR code error correction",[]);
        const explainer=rankDiscoveryCandidate(result("https://marketing.example/blog/qr-code-error-correction",1,"Simple QR code error correction explained"),query,"QR code error correction",[]);
        assert.ok(engineering.score>explainer.score);
    }finally{db.close();}
});

test("rework relevance is evaluated before network approval",()=>{
    const db=database();try{
        const verificationQuery={query:"QR code error correction damaged code",retrievalQuery:"QR code error correction damaged code",query_kind:"exact_topic" as const,purpose:"topic",target_claim_group_id:null,preferred_source_tiers:["A","B"] as ("A"|"B")[],freshness_requirement:"evergreen" as const};
        const irrelevant=discoveryResultRelevance({url:"https://www.epa.gov/pesticide-labels/pesticide-labeling-questions-answers",title:"Pesticide Labeling Questions & Answers",snippet:"Regulatory guidance",rank:1,provider:"fake",discovered_at:new Date().toISOString()},verificationQuery,"Why QR codes survive damage");
        const relevant=discoveryResultRelevance({url:"https://unknown.example/qr-error-correction",title:"QR Code Error Correction and Damaged Symbols",snippet:"Technical QR recovery information",rank:1,provider:"fake",discovered_at:new Date().toISOString()},verificationQuery,"Why QR codes survive damage");
        assert.equal(irrelevant.relevant,false);assert.equal(irrelevant.reason,"irrelevant_to_research_objective");assert.equal(relevant.relevant,true);
    }finally{db.close();}
});

test("rework relevance recognizes technical synonyms in directly relevant QR results",()=>{
    const query={query:"qr damaged error correction restore recovery",retrievalQuery:"qr damaged error correction restore recovery",query_kind:"technical" as const,purpose:"topic",target_claim_group_id:null,preferred_source_tiers:["A","B"] as ("A"|"B")[],freshness_requirement:"evergreen" as const};
    const result=discoveryResultRelevance({url:"https://pmc.ncbi.nlm.nih.gov/articles/PMC12192636",title:"Reconstructing unreadable QR codes: a deep learning based study",snippet:"Accuracy and readability of QR codes can be compromised by scanning limitations and damage.",rank:1,provider:"fake",discovered_at:new Date().toISOString()},query,"Why QR codes can still work when part of the code is damaged");
    assert.equal(result.relevant,true);
});

test("allowed sources fetch, snippets never become evidence, verification stops collection immediately",async()=>{
    const db=database();try{
        let fetched=0;
        const deps=dependencies(fake([result("https://developers.google.com/docs/networking",1,"SNIPPET_ONLY_FALSE_ASSERTION"),result("https://en.wikipedia.org/wiki/Networking",2)]));
        deps.fetchSource=async(...args)=>{fetched++;return fetchSource(...args);};
        const run=await discoverJobResearch(db,"job",deps);
        assert.equal(run.stopReason,"gate_passed");assert.equal(fetched,1);assert.equal(run.rounds[0]!.claims,1);
        assert.equal(run.gate!.enoughEvidenceForScript,true);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_claims WHERE evidence_text LIKE '%SNIPPET_ONLY%'"),0);
        assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as {current_stage:string}).current_stage,"research");
        assert.equal((db.prepare("SELECT verification_run_id FROM research_discovery_rounds WHERE research_run_id=?").get(run.runId) as {verification_run_id:string}).verification_run_id,run.verificationRunId);
        assert.ok(!JSON.stringify(db.prepare("SELECT payload_json FROM events").all()).includes("SNIPPET_ONLY_FALSE_ASSERTION"));
        assert.throws(()=>db.exec("UPDATE research_queries SET query='changed'"),/append-only/);
        assert.throws(()=>db.exec("DELETE FROM research_discovery_candidates"),/append-only/);
        assert.throws(()=>db.exec("UPDATE research_discovery_runs SET status='running'"),/immutable/);
    }finally{db.close();}
});

test("duplicate search URLs collapse and already fetched pages are skipped",async()=>{
    const db=database();try{
        const old=await fetchSource(db,"job","https://en.wikipedia.org/wiki/Old");await extract(db,"job",old.id);
        let fetched=0;
        const deps=dependencies(fake([result("https://en.wikipedia.org/wiki/Old#section"),result("https://en.wikipedia.org/wiki/New?utm_source=test"),result("https://en.wikipedia.org/wiki/New")]));
        deps.config={...loadDiscoveryConfig(),max_rounds:1};deps.fetchSource=async(...args)=>{fetched++;return fetchSource(...args);};
        const run=await discoverJobResearch(db,"job",deps);
        assert.equal(fetched,1);assert.ok(run.rounds[0]!.duplicates>=2);
        assert.ok(scalar(db,"SELECT count(*) AS n FROM research_discovery_candidates WHERE research_run_id=? AND duplicate_of IS NOT NULL",run.runId)>=2);
    }finally{db.close();}
});

test("a failed fetch is retryable in a later append-only discovery run",async()=>{
    const db=database();try{
        let fetchAttempts=0;
        const failingFetch:NonNullable<DiscoveryDependencies["fetchSource"]>=async()=>{fetchAttempts++;throw new Error("temporary fetch failure");};
        const deps=dependencies(fake([result("https://en.wikipedia.org/wiki/Retryable")])) as DiscoveryDependencies;
        deps.fetchSource=failingFetch;deps.config={...loadDiscoveryConfig(),max_rounds:1};
        const first=await discoverJobResearch(db,"job",deps);
        const second=await discoverJobResearch(db,"job",deps);
        assert.equal(fetchAttempts,2);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_candidates WHERE research_run_id=? AND discovery_status='allowed'",first.runId),1);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_candidates WHERE research_run_id=? AND discovery_status='allowed'",second.runId),1);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_candidates WHERE research_run_id=? AND discovery_status='duplicate' AND duplicate_of IN (SELECT id FROM research_discovery_candidates WHERE research_run_id<>?)",second.runId,second.runId),0);
    }finally{db.close();}
});

test("unknown candidates are retained for approval and cannot reach the fetch dependency",async()=>{
    const db=database();try{
        const run=await discoverJobResearch(db,"job",{...dependencies(fake([result("https://unknown.example/page")])),
            config:{...loadDiscoveryConfig(),max_rounds:1,max_queries_per_round:6,max_results_per_query:1},fetchSource:async()=>{assert.fail("Policy bypass");}});
        assert.equal(run.stopReason,"approval_required");
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_candidates WHERE research_run_id=? AND discovery_status='approval_required'",run.runId),1);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_sources"),0);
    }finally{db.close();}
});

test("approval-required search hits do not stop bounded fallback discovery",async()=>{
    const db=database();try{
        let searches=0;
        const provider:DiscoveryProvider={name:"fallback-test",search:async()=>{
            searches++;
            if(searches===1)return [result("https://restricted.example/plane-window")];
            if(searches===7)return [result("https://en.wikipedia.org/wiki/Networking")];
            return [];
        }};
        const run=await discoverJobResearch(db,"job",{...dependencies(provider),config:{...loadDiscoveryConfig(),max_rounds:2,max_queries_per_round:6,max_results_per_query:1,max_sources_per_round:1}});
        assert.equal(run.stopReason,"insufficient_verified_evidence");
        assert.equal(searches,10,"the next bounded round runs after an approval hold and uses only the planner's selected fallback queries");
        assert.equal(run.usage.llm,0,"this selection/fallback fixture does not spend an LLM call");
        assert.equal(run.usage.network,11,"ten bounded searches plus one selected-source fetch are accounted");
        assert.equal(run.rounds.length,2);assert.equal(run.rounds[0]!.approvalRequired,1);assert.equal(run.rounds[1]!.fetched,1);
        assert.equal(scalar(db,"SELECT COUNT(*) AS n FROM research_sources WHERE status='fetched'"),1);
    }finally{db.close();}
});

test("an already passing gate stops without searching or requiring a provider",async()=>{
    const db=database();try{
        const source=await fetchSource(db,"job","https://developers.google.com/docs/networking");await extract(db,"job",source.id);
        const run=await discoverJobResearch(db,"job",{verify,provider:{name:"must-not-search",search:async()=>{assert.fail("Unnecessary discovery");}}});
        assert.equal(run.stopReason,"gate_passed");assert.equal(run.rounds.length,0);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_queries"),0);
    }finally{db.close();}
});

test("remaining blockers cause bounded additional rounds, including deferred useful candidates",async()=>{
    const db=database();try{
        const run=await discoverJobResearch(db,"job",{...dependencies(fake([1,2,3,4].map(i=>result(`https://en.wikipedia.org/wiki/Test${i}`,i)))),
            config:{...loadDiscoveryConfig(),max_rounds:3,max_sources_per_round:1}});
        assert.equal(run.rounds.length,3);assert.ok(run.rounds.every(r=>r.fetched===1));
        assert.equal(run.stopReason,"insufficient_verified_evidence");
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_rounds WHERE research_run_id=?",run.runId),3);
    }finally{db.close();}
});

test("total source budget includes existing fetched pages",async()=>{
    const db=database();try{
        const source=await fetchSource(db,"job","https://en.wikipedia.org/wiki/Old");await extract(db,"job",source.id);
        const run=await discoverJobResearch(db,"job",{...dependencies(fake([1,2,3].map(i=>result(`https://en.wikipedia.org/wiki/New${i}`)))),config:{...loadDiscoveryConfig(),max_total_sources:2}});
        assert.equal(run.stopReason,"source_budget_exhausted");assert.equal(scalar(db,"SELECT count(*) AS n FROM research_sources WHERE status='fetched'"),2);
        assert.equal(run.rounds[0]!.fetched,1);
    }finally{db.close();}
});

test("no provider configured fails clearly and stores a terminal failure",async()=>{
    const db=database();try{
        await assert.rejects(discoverJobResearch(db,"job",{verify,config:{...loadDiscoveryConfig(),provider:{kind:"none"}}}),/provider is not configured/);
        assert.equal((db.prepare("SELECT status FROM research_discovery_runs").get() as {status:string}).status,"failed");
        assert.throws(()=>configuredDiscoveryProvider({...loadDiscoveryConfig(),provider:{kind:"json_endpoint",endpoint:"https://unknown.example/search"}}),/approval/);
    }finally{db.close();}
});

test("network and LLM budgets reject work before transport",async()=>{
    const budget:ResearchBudget={llm:0,network:0,maxLlm:1,maxNetwork:1};
    researchBudget.run(budget,()=>{
        spendResearchBudget("llm");assert.throws(()=>spendResearchBudget("llm"),/llm_budget_exhausted/);
        spendResearchBudget("network");assert.throws(()=>spendResearchBudget("network"),/network_budget_exhausted/);
    });
    const db=database();try{
        const run=await discoverJobResearch(db,"job",{...dependencies(fake([result("https://en.wikipedia.org/wiki/New")])),config:{...loadDiscoveryConfig(),max_network_requests:0}});
        assert.equal(run.stopReason,"network_budget_exhausted");assert.equal(run.usage.network,0);
    }finally{db.close();}
    assert.equal(DiscoveryConfigSchema.safeParse({...loadDiscoveryConfig(),max_rounds:0}).success,false);
    assert.equal(DiscoveryConfigSchema.safeParse({...loadDiscoveryConfig(),max_llm_calls_by_operation:{model_readiness:-1}}).success,false);
});

test("the active source-extraction ceiling remains eight until a versioned budget amendment is activated",()=>{
    const config=loadDiscoveryConfig();
    assert.equal(config.max_llm_calls_by_operation?.source_extraction,8);
    assert.equal(config.max_llm_calls,64);
    assert.equal(config.version,"1");
});

test("approved Tier A policy source wins equal-score tie over Tier B source",()=>{
    const tierA={score:50,owner:"Airbus",authorityHint:"A",url:"https://safetyfirst.airbus.com/exact"};
    const tierB={score:1000,owner:"Smithsonian",authorityHint:"B",url:"https://howthingsfly.si.edu/exact"};
    assert.ok(compareSelectedResearchCandidates(tierA,tierB,new Set())<0);
});

test("unclassified fetch-only sources do not trigger claim-extraction inference",()=>{
    assert.equal(sourceEligibleForClaimExtraction({classificationStatus:"needs_review",sourceTier:null}),false);
    assert.equal(sourceEligibleForClaimExtraction({classificationStatus:"classified",sourceTier:"B"}),true);
    assert.equal(sourceEligibleForClaimExtraction({classificationStatus:"classified",sourceTier:"E"}),true,"community sources may be extracted but cannot pass authority gates");
});

test("research LLM budgets enforce both the global and per-operation caps for readiness probes",()=>{
    const budget:ResearchBudget={llm:0,network:0,maxLlm:10,maxNetwork:0,maxLlmCallsByOperation:{model_readiness:1},llmAttemptsByOperation:{}};
    researchBudget.run(budget,()=>withResearchBudgetOperation("model_readiness",()=>{
        spendResearchBudget("llm");assert.throws(()=>spendResearchBudget("llm"),/llm_budget_exhausted/);
    }));
    assert.equal(budget.llm,1,"readiness is separately attributed but still counts against the global provider-request ceiling");assert.equal(budget.exhaustedOperation,"model_readiness");
    assert.equal(budget.llmAttemptsByOperation?.model_readiness?.attempts,1);
});

test("research telemetry records retries, latency, tokens, failures and structured-output failures by operation",()=>{
    const budget:ResearchBudget={llm:0,network:0,maxLlm:4,maxNetwork:0,llmAttemptsByOperation:{}};
    researchBudget.run(budget,()=>withResearchBudgetOperation("source_extraction",()=>{
        spendResearchBudget("llm");recordResearchBudgetOutcome({status:"failed",latencyMs:31});recordResearchBudgetRetry();spendResearchBudget("llm");
        recordResearchBudgetOutcome({status:"succeeded",latencyMs:87,promptTokens:500,completionTokens:90});recordResearchBudgetStructuredOutputFailure();
    }));
    assert.deepEqual(budget.llmAttemptsByOperation?.source_extraction,{attempts:2,sourceIds:[],failed:1,retries:1,succeeded:1,totalLatencyMs:118,maxLatencyMs:87,promptTokens:500,completionTokens:90,structuredOutputFailures:1});
});

test("research LLM telemetry counts outbound attempts by operation and source without exceeding the budget",async()=>{
    const usage:ResearchBudget={llm:0,network:0,maxLlm:2,maxNetwork:1,llmAttemptsByOperation:{}};
    await researchBudget.run(usage,async()=>{
        await withResearchBudgetOperation("targeted_extraction",async()=>{
            spendResearchBudget("llm");spendResearchBudget("llm");
        },"source-a");
        await assert.rejects(withResearchBudgetOperation("source_extraction",async()=>spendResearchBudget("llm"),"source-b"),/llm_budget_exhausted/);
    });
    assert.equal(usage.llm,2);
    assert.deepEqual(usage.llmAttemptsByOperation,{targeted_extraction:{attempts:2,sourceIds:["source-a"]}});
    assert.equal(usage.exhausted,"llm");
});

test("bounded local blocker review performs one full verification after multiple target extractions",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic='Why QR codes can still work when damaged' WHERE id='job'").run();
        const source=await fetchResearchSource(db,"job","https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp",{
            lookup:safeNetwork.lookup,fetch:async()=>new Response(`<main>QR codes use error correction. A QR code can still be read when part of the code is damaged. Reed-Solomon coding can restore missing data codewords. ${"QR code damage error correction. ".repeat(20)}</main>`,{headers:{"content-type":"text/html"}}),
        });
        let verifyCalls=0,targetCalls=0;
        const groups=["QR code error correction","QR code damage recovery","Reed-Solomon restores missing QR code data"].map((canonical,index)=>({
            id:`group-${index}`,canonical,status:"unverified",factors:{numericalRequired:false},resolution:null,
        }));
        const mockedVerification:any={runId:"verification",gate:{enoughEvidenceForScript:false,gateBlockers:groups.map(g=>`core_group_unverified:${g.id}`),coreGroupIds:groups.map(g=>g.id)},
            groups,sourceClassifications:[{sourceId:source.id,sourceTier:"B",confidence:95,reasoning:"registry"}]};
        const run=await discoverJobResearch(db,"job",{
            config:{...loadDiscoveryConfig(),max_rounds:1,max_sources_per_round:1,max_queries_per_round:6,max_llm_calls:64},
            provider:fake([]),fetchSource,extract,
            verify:async()=>{verifyCalls++;return verifyCalls===1?mockedVerification:{...mockedVerification,gate:{...mockedVerification.gate,enoughEvidenceForScript:true,gateBlockers:[]}};},
            targetedExtract:async()=>{targetCalls++;return {extractionId:`target-${targetCalls}`,observations:1};},
        });
        assert.equal(targetCalls,3);
        assert.equal(verifyCalls,2,"initial snapshot plus one post-batch verification");
        assert.equal(run.usage.llm,0);
        assert.equal(run.stopReason,"gate_passed");
    }finally{db.close();}
});

test("discovery finalization performs one bounded recheck when evidence changes after a completed verification",async()=>{
    const db=database();try{
        const source=await fetchResearchSource(db,"job","https://www.nist.gov/networking",{...safeNetwork,permission:()=>({status:"allowed",reason:"isolated test fixture"})});
        await extract(db,"job",source.id);
        let calls=0;
        const lateMutation:NonNullable<DiscoveryDependencies["verify"]>=async(database,jobId)=>{
            const result=await verify(database,jobId);calls++;
            if(calls===1)database.prepare("UPDATE research_sources SET title='Metadata changed after snapshot' WHERE id=?").run(source.id);
            return result;
        };
        const run=await discoverJobResearch(db,"job",{config:{...loadDiscoveryConfig(),max_rounds:1},verify:lateMutation,provider:fake([])});
        assert.equal(calls,2,"stale completed snapshot triggers exactly one final verification");
        assert.equal(run.stopReason,"gate_passed");assert.equal(run.verificationSnapshotCurrent,true);
        assert.equal(run.genericResearchGatePassed,true);
        const completed=db.prepare("SELECT input_sha256,status FROM research_verification_runs ORDER BY rowid DESC LIMIT 1").get() as {input_sha256:string;status:string};
        assert.equal(completed.status,"completed");
    }finally{db.close();}
});

test("v9 migration through authority v10 to discovery v11 preserves research history",async()=>{
    const db=database();try{
        const source=await fetchSource(db,"job","https://developers.google.com/docs/networking");await extract(db,"job",source.id);await verify(db,"job");
        for(const table of ["research_targeted_conflicts","research_claim_group_resolutions","research_targeted_evidence","research_targeted_extractions","research_discovery_rounds","research_discovery_actions","research_discovery_candidates","research_queries","research_discovery_runs"])db.exec(`DROP TABLE ${table}`);
        db.exec("PRAGMA user_version=9; UPDATE harness_meta SET value='9' WHERE key='schema_version'");
        const tables=["research_sources","research_claims","research_claim_extractions","research_verification_runs","research_source_classifications","research_claim_group_verifications","research_claim_group_members","research_claim_group_sources","research_claim_relations","research_contradictions"];
        const before=tables.map(t=>db.prepare(`SELECT * FROM ${t}`).all());
        initializeSchema(db);
        assert.equal(SCHEMA_VERSION,14);assert.equal(db.pragma("user_version",{simple:true}),14);
        tables.forEach((t,i)=>assert.deepEqual(db.prepare(`SELECT * FROM ${t}`).all(),before[i]));
        assert.deepEqual(db.pragma("foreign_key_check"),[]);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_queries"),0);
    }finally{db.close();}
});


test("allowed domain resolving to a private address is blocked and audited",async()=>{
    const db=database();try{
        const run=await discoverJobResearch(db,"job",{...dependencies(fake([result("https://en.wikipedia.org/wiki/Private")])),
            fetchSource:(db,id,url)=>fetchResearchSource(db,id,url,{lookup:async()=>[{address:"127.0.0.1",family:4}],fetch:async()=>{assert.fail("SSRF transport bypass");}})});
        assert.equal(run.rounds[0]!.fetched,0);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_actions WHERE research_run_id=? AND outcome='blocked_by_policy'",run.runId),1);
        assert.equal(run.gate!.enoughEvidenceForScript,false);
    }finally{db.close();}
});

test("empty and unavailable providers stop without fabricated candidates",async()=>{
    for(const provider of [fake([]),{name:"failed",search:async()=>{throw new Error("secret provider response");}}]){
        const db=database();try{
            const run=await discoverJobResearch(db,"job",dependencies(provider));
            assert.ok(["no_results","provider_unavailable"].includes(run.stopReason));
            assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_candidates"),0);
            assert.ok(!JSON.stringify(db.prepare("SELECT payload_json FROM events").all()).includes("secret provider response"));
        }finally{db.close();}
    }
});

test("provider result bounds and deadlines are enforced",async()=>{
    for(const provider of [fake([result("https://en.wikipedia.org/a"),result("https://en.wikipedia.org/b")]),
        {name:"hung",search:async()=>new Promise<DiscoveryResult[]>(()=>{})}]){
        const db=database();try{
            const run=await discoverJobResearch(db,"job",{...dependencies(provider),config:{...loadDiscoveryConfig(),max_results_per_query:1,provider_timeout_ms:100}});
            assert.equal(run.stopReason,"provider_unavailable");
            assert.equal(run.rounds[0]!.candidates,0);
        }finally{db.close();}
    }
});

test("discovery LLM exhaustion stops the loop and does not report a passing gate",async()=>{
    const db=database();try{
        const run=await discoverJobResearch(db,"job",{...dependencies(fake([result("https://en.wikipedia.org/wiki/Example")])),
            config:{...loadDiscoveryConfig(),max_llm_calls:1},extract:async()=>{spendResearchBudget("llm");spendResearchBudget("llm");return {claims:[]};}});
        assert.equal(run.stopReason,"llm_budget_exhausted");assert.equal(run.usage.llm,1);
        assert.equal(run.gate!.enoughEvidenceForScript,false);assert.equal(run.rounds.length,1);
    }finally{db.close();}
});

test("interruption ends discovery without modifying the pipeline",async()=>{
    const db=database();try{
        const controller=new AbortController();
        await assert.rejects(discoverJobResearch(db,"job",{...dependencies({name:"interrupt",search:async()=>{controller.abort();return [];}}),signal:controller.signal}),/interrupted/);
        assert.equal((db.prepare("SELECT status FROM research_discovery_runs").get() as {status:string}).status,"failed");
        assert.equal((db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as {current_stage:string}).current_stage,"research");
    }finally{db.close();}
});

test("migration handles a genuine v9 non-null authority table with no classification-version columns",async()=>{
    const db=database();try{
        const source=await fetchSource(db,"job","https://developers.google.com/docs/networking");await extract(db,"job",source.id);await verify(db,"job");
        for(const table of ["research_targeted_conflicts","research_claim_group_resolutions","research_targeted_evidence","research_targeted_extractions","research_discovery_rounds","research_discovery_actions","research_discovery_candidates","research_queries","research_discovery_runs"])db.exec(`DROP TABLE ${table}`);
        db.pragma("foreign_keys=OFF");
        for(const column of ["classification_status","authority_kind","classification_rules_version"])db.exec(`ALTER TABLE research_source_classifications DROP COLUMN ${column}`);
        const ddl=(db.prepare("SELECT sql FROM sqlite_master WHERE name='research_source_classifications'").get() as {sql:string}).sql;
        db.exec(ddl.replace("research_source_classifications","source_classes_v9").replace("source_tier TEXT","source_tier TEXT NOT NULL"));
        db.exec("INSERT INTO source_classes_v9 SELECT * FROM research_source_classifications; DROP TABLE research_source_classifications; ALTER TABLE source_classes_v9 RENAME TO research_source_classifications;");
        db.pragma("foreign_keys=ON");
        db.exec("PRAGMA user_version=9; UPDATE harness_meta SET value='9' WHERE key='schema_version'");
        const columns=(db.prepare("PRAGMA table_info(research_source_classifications)").all() as {name:string;notnull:number}[]);
        assert.equal(columns.find(c=>c.name==='source_tier')!.notnull,1);
        const fields=columns.map(c=>c.name).join(",");
        const before=db.prepare(`SELECT ${fields} FROM research_source_classifications`).all();
        const groups=db.prepare("SELECT * FROM research_claim_group_verifications").all();
        initializeSchema(db);
        assert.equal(db.pragma("user_version",{simple:true}),14);
        assert.deepEqual(db.prepare(`SELECT ${fields} FROM research_source_classifications`).all(),before);
        assert.deepEqual(db.prepare("SELECT * FROM research_claim_group_verifications").all(),groups);
        assert.deepEqual(db.pragma("foreign_key_check"),[]);
        assert.throws(()=>db.exec("UPDATE research_source_classifications SET source_tier='E'"),/append-only/);
    }finally{db.close();}
});


test("numerical-only blockers do not spend fetch budget on another generic explainer",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run("Why QR codes survive damage");
        const numeric="QR codes restore 30 percent of damaged data.";
        const source=await fetchResearchSource(db,"job","https://en.wikipedia.org/wiki/QR_code",{lookup:safeNetwork.lookup,
            fetch:async()=>new Response(`<main>${numeric} ${"Technical background. ".repeat(15)}</main>`,{headers:{"content-type":"text/html"}})});
        const stored=getFetchedResearchSource(db,"job",source.id)!;
        const extraction=startResearchClaimExtraction(db,stored,"test-numerical");
        saveResearchClaims(db,"job",source.id,extraction,[{claim:numeric,evidence:numeric,importance:4,confidence:99}]);
        const run=await discoverJobResearch(db,"job",{...dependencies(fake([result("https://en.wikipedia.org/wiki/QR_explainer"),result("https://qrcode.com/en/about/error_correction.html")])),
            fetchSource:async()=>{assert.fail("Generic explainer cannot resolve original numerical evidence requirement");}});
        assert.equal(run.stopReason,"no_eligible_sources");assert.equal(run.rounds[0]!.fetched,0);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_queries WHERE research_run_id=? AND query_kind='original_source'",run.runId),run.rounds.length,
            "the bounded planner retries the original-source lane in each fallback round");
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_actions WHERE research_run_id=? AND reason='original_evidence_required'",run.runId),2,
            "duplicate candidates are actioned once and cannot spend fetch budget");
    }finally{db.close();}
});

test("approved candidates left after a passing gate record why they were not fetched",async()=>{
    const db=database();try{
        const run=await discoverJobResearch(db,"job",dependencies(fake([result("https://developers.google.com/docs/networking"),result("https://en.wikipedia.org/wiki/Other")])));
        assert.equal(run.stopReason,"gate_passed");
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_discovery_actions WHERE research_run_id=? AND outcome='not_fetched' AND reason='gate_passed'",run.runId),1);
    }finally{db.close();}
});


test("SearXNG snippets stay navigation-only throughout discovery and extraction",async()=>{
    const db=database();try{
        const provider=searxngProvider("http://127.0.0.1:8888",{fetch:async()=>new Response(JSON.stringify({results:[{
            url:"https://developers.google.com/docs/networking",title:"Basic networking",content:"SNIPPET_ONLY_FALSE_ASSERTION",
        }]}),{headers:{"content-type":"application/json"}})});
        const run=await discoverJobResearch(db,"job",dependencies(provider));
        assert.equal(run.stopReason,"gate_passed");
        assert.ok(run.usage.network>=run.rounds[0]!.queries+1);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_claims WHERE evidence_text LIKE '%SNIPPET_ONLY%'"),0);
        assert.equal(scalar(db,"SELECT count(*) AS n FROM research_sources WHERE content_text LIKE '%SNIPPET_ONLY%'"),0);
        assert.ok(scalar(db,"SELECT count(*) AS n FROM research_discovery_candidates WHERE provider='searxng' AND snippet='SNIPPET_ONLY_FALSE_ASSERTION'")>0);
    }finally{db.close();}
});

test("SearXNG availability and empty-result stop reasons remain distinct",async()=>{
    for(const fail of [false,true]){
        const db=database();try{
            const provider=searxngProvider("http://127.0.0.1:8888",{fetch:async()=>{
                if(fail)throw new Error("ECONNREFUSED");return new Response('{"results":[]}',{headers:{"content-type":"application/json"}});
            }});
            const run=await discoverJobResearch(db,"job",dependencies(provider));
            assert.equal(run.stopReason,fail ? "provider_unavailable" : "no_results");
            if(fail)assert.match(run.rounds[0]!.providerError!,/Local SearXNG is unavailable/);
            else assert.equal(run.rounds[0]!.providerError,undefined);
            assert.equal(scalar(db,"SELECT count(*) AS n FROM research_sources"),0);
        }finally{db.close();}
    }
});

