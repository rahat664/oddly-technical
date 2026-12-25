import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { z } from "zod";
import { initializeSchema } from "../db/schema.js";
import { getFetchedResearchSource, startResearchClaimExtraction, saveResearchClaims } from "../db/research-claims.js";
import { classifyResearchSource, classifyResearchClaim, classifyFreshness, classifyClaimFreshness, sourceIsFresh, SOURCE_CLASSIFICATION_RULES_VERSION, type VerificationSource, type VerificationClaim } from "../core/research-classification.js";
import { AuthorityRegistrySchema, loadAuthorityRegistry } from "../core/source-authority-registry.js";
import { verifyJobResearch, getLatestResearchVerification, isResearchVerificationRunCurrent, verificationClassificationCacheKey, createResearchVerificationSemanticCache, estimateResearchVerificationWorkload } from "../core/verify-research.js";
import { loadResearchVerificationPolicy, loadVerificationRuntimePolicy } from "../core/research-policy.js";
import { modelReadinessCacheTtlMs, checkLlmHealth, requestStructuredJson } from "../providers/llm/client.js";
import { assessResearchEvidence, CLAIM_BOUNDED_DIRECTNESS_INSTRUCTION, RESEARCH_VERIFICATION_PROMPT_VERSION, type ClaimRelation } from "../core/research-semantics.js";
import { dropVerificationTables } from "./helpers/research-fixtures.js";
import { failResearchClaimExtraction } from "../db/research-claims.js";
import { failVerificationRun, recoverStaleVerifications } from "../db/research-verification-v9.js";
import { plausibleVerificationPair, verificationRepresentatives } from "../core/verification-work.js";
import { extractTechnicalPercentages } from "../core/research-quantities.js";
import { matchesSourceEvidence, normalizeSourceAttestedFootnoteMarkers } from "../core/research-claim.js";
import { buildSourceIndependence,evaluateClaimGroup } from "../core/research-verification-rules.js";
import { extendAuthorityRegistryWithAutonomousRules } from "../core/autonomous-research-source-policy.js";
import { createResearchSourceCaptureSchemaV15 } from "../db/research-source-captures-v15.js";

const now=()=>new Date("2026-09-08T12:00:00Z");

test("research call budgets accept bounded explicit overrides and reject values above hard caps",()=>{
 const defaults=loadVerificationRuntimePolicy({});
 assert.equal(loadVerificationRuntimePolicy({HARNESS_RESEARCH_VERIFY_MAX_TOTAL_LLM_CALLS:"48"}).max_total_llm_calls,48);
 assert.equal(loadVerificationRuntimePolicy({HARNESS_RESEARCH_VERIFY_MAX_GROUPING_CALLS:"24"}).max_grouping_calls,24);
 assert.equal(loadVerificationRuntimePolicy({HARNESS_RESEARCH_VERIFY_MAX_CONTRADICTION_CALLS:"12"}).max_contradiction_calls,12);
 assert.throws(()=>loadVerificationRuntimePolicy({HARNESS_RESEARCH_VERIFY_MAX_TOTAL_LLM_CALLS:"65"}),/hard_limit/u);
 assert.throws(()=>loadVerificationRuntimePolicy({HARNESS_RESEARCH_VERIFY_MAX_GROUPING_CALLS:"-1"}),/invalid/u);
 assert.ok(defaults.max_total_llm_calls<=128);
});

test("LLM readiness cache TTL is configurable within finite bounds",()=>{
 assert.equal(modelReadinessCacheTtlMs(undefined),300_000);
 assert.equal(modelReadinessCacheTtlMs("300000"),300_000);
 assert.throws(()=>modelReadinessCacheTtlMs("29999"),/out_of_bounds/u);
 assert.throws(()=>modelReadinessCacheTtlMs("300001"),/out_of_bounds/u);
});

test("successful model readiness is reused for bounded inference without skipping provider health",async()=>{
    const originalFetch=globalThis.fetch;const paths:string[]=[];
    globalThis.fetch=async(input)=>{
        const path=new URL(String(input)).pathname;paths.push(path);
        if(path==="/health")return new Response("ok");
        if(path==="/v1/models")return new Response(JSON.stringify({data:[{id:"oddly-qwen3-4b"}]}),{headers:{"content-type":"application/json"}});
        if(path==="/v1/chat/completions")return new Response(JSON.stringify({choices:[{message:{content:'{"ok":true}'}}]}),{headers:{"content-type":"application/json"}});
        assert.fail(`unexpected local model request: ${path}`);
    };
    try{
        assert.equal((await checkLlmHealth()).healthy,true);
        const result=await requestStructuredJson({system:"test",user:"test",schema:{type:"object"},singleAttempt:true},
            z.object({ok:z.boolean()}));
        assert.deepEqual(result.data,{ok:true});
        assert.deepEqual(paths,["/health","/v1/models","/v1/chat/completions"]);
    }finally{globalThis.fetch=originalFetch;}
});
const proposition="Basic networking packets carry destination addresses.";
const relation=(kind:ClaimRelation["relation"]):ClaimRelation=>({relation:kind,sameScope:true,confidence:95,reasoning:"Controlled semantic comparison.",sameOrigin:false,originEvidenceFirst:"",originEvidenceSecond:""});
const dependencies={now,assess:async()=>({directness:"direct" as const,reasoning:"The excerpt directly states the same proposition."}),
    compare:async()=>relation("unrelated")};

test("aircraft-window freshness distinguishes stable physics, design claims, current claims, and incidents",()=>{
    assert.equal(classifyFreshness("Pressure is force per unit area."),"evergreen");
    assert.equal(classifyFreshness("The vent hole balances pressure between aircraft window panes."),"slowly_changing");
    assert.equal(classifyFreshness("The latest aircraft window model currently costs more."),"changing");
    assert.equal(classifyFreshness("An aircraft window crack incident caused a cabin emergency."),"fast_moving");
    assert.equal(classifyClaimFreshness("Pressure is force per unit area.","Why Airplane Windows Have a Tiny Hole"),"evergreen",
        "a stable physical law stays evergreen even in a design-specific topic");
    assert.equal(classifyClaimFreshness("The vent hole balances pressure between cabin and window panes.","Why Airplane Windows Have a Tiny Hole"),"slowly_changing");
    assert.equal(classifyClaimFreshness("The current airplane window model has a revised vent design.","Why Airplane Windows Have a Tiny Hole"),"changing");
    assert.equal(classifyClaimFreshness("A particular aircraft-window crack incident triggered an inspection.","Why Airplane Windows Have a Tiny Hole"),"fast_moving");
    const policy=loadResearchVerificationPolicy();
    const undated:VerificationSource={id:"undated",job_id:"job",url:"https://howthingsfly.si.edu/ask-an-explainer/test",canonical_url:null,title:null,publisher:"Smithsonian",
        publication_date:null,content_text:"Stable aircraft-window technical explanation",content_sha256:"a".repeat(64),fetched_at:null,metadata_json:null};
    const source=classifyResearchSource(undated,"Why airplane windows have a tiny hole");
    assert.equal(source.freshnessClass,"slowly_changing");
    assert.equal(sourceIsFresh(source,"slowly_changing",new Date("2026-11-06T00:00:00Z"),policy),false,"undated design evidence fails closed");
    const dated={...undated,publication_date:"2016-12-02"};
    const old=classifyResearchSource(dated,"Why airplane windows have a tiny hole");
    assert.equal(sourceIsFresh(old,"slowly_changing",new Date("2026-11-06T00:00:00Z"),policy),false,"explicitly old publication is stale");
});

test("thermos heat-transfer physics is separated from design and current-product freshness",()=>{
    assert.equal(classifyClaimFreshness("Heat transfer occurs by conduction, convection, and radiation.","How heat moves"),"evergreen");
    assert.equal(classifyClaimFreshness("The thermos flask's vacuum insulation minimizes heat transfer through conduction and convection.","Why a Thermos Keeps Drinks Hot and Cold"),"slowly_changing");
    assert.equal(classifyClaimFreshness("The current Thermos model uses a new vacuum-wall construction.","Why a Thermos Keeps Drinks Hot and Cold"),"changing");
    const undated=classifyResearchSource({id:"uq",job_id:"job",url:"https://physicsmuseum.uq.edu.au/vacuum-flask",canonical_url:null,title:null,
        publisher:"University of Queensland",publication_date:null,content_text:"Vacuum flask mechanism",content_sha256:"a".repeat(64),fetched_at:null,
        metadata_json:JSON.stringify({source_update_date:{date:"2026-03-27",kind:"visible_label:last_updated",sourceContentSha256:"b".repeat(64),sourceResponseSha256:"c".repeat(64)}})},"Why a Thermos Keeps Drinks Hot and Cold");
    assert.equal(undated.updateDate,null,"date provenance bound to a different source hash is ignored");
    assert.equal(sourceIsFresh(undated,"slowly_changing",new Date("2026-11-06T00:00:00Z"),loadResearchVerificationPolicy()),false);
    const dated=classifyResearchSource({id:"colorado",job_id:"job",url:"https://physicslabs.colorado.edu/demos/thermos-set",canonical_url:null,title:null,
        publisher:"University of Colorado Boulder",publication_date:"2020-01-01",content_text:"Thermos experiment",content_sha256:"d".repeat(64),fetched_at:null,
        metadata_json:JSON.stringify({source_update_date:{date:"2026-03-27",kind:"visible_label:last_updated",sourceContentSha256:"d".repeat(64),sourceResponseSha256:"e".repeat(64)}})},"Why a Thermos Keeps Drinks Hot and Cold");
    assert.equal(dated.publicationDate,"2020-01-01","original publication date remains distinct");
    assert.equal(dated.updateDate,"2026-03-27");
    assert.deepEqual(dated.factors.sourceUpdateDateProvenance,{kind:"visible_label:last_updated",sourceContentSha256:"d".repeat(64),sourceResponseSha256:"e".repeat(64)});
    assert.equal(sourceIsFresh(dated,"slowly_changing",new Date("2026-11-06T00:00:00Z"),loadResearchVerificationPolicy()),true,
        "the explicit update date falls within the existing 18-month window");
});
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
for (const [url,tier] of [["https://www.nist.gov/networking","A"],["https://developers.google.com/docs/networking","A"],
    ["https://mit.edu/research/networking","B"],["https://nature.com/articles/networking","B"],
    ["https://reuters.com/technology/test","C"],["https://en.wikipedia.org/wiki/Networking","D"],
    ["https://reddit.com/r/networking","E"],["https://community.google.com/test","E"],["https://unknown.example/test",null]] as const) {
    test(`trusted source classification: ${tier} ${url}`,()=>{
        const db=database(); try {
            const source=addSource(db,"source",url,{publisher:"Publisher from fetched metadata"});
            const result=classifyResearchSource(source,"Basic networking");
            assert.equal(result.sourceTier,tier); assert.ok(result.publisher);
            assert.equal(result.publicationDate,null); assert.ok(result.reasoning); assert.ok(result.confidence>0);
            assert.equal(result.freshnessClass,"evergreen");
        } finally { db.close(); }
    });
}

test("registered supplier documentation adds no corroboration without direct evidence and same-publisher pages share one origin",()=>{
    const policyRule={id:"trelleborg-bleed-hole",host:"www.trelleborg.com",pathMatch:"exact" as const,
        pathPrefix:"/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf",
        queryParameters:{openpdf:"1",rev:"543f427fa3464f968117953004383f8d?"},sourceType:"supplier_technical" as const,tier:"B" as const,
        publisher:"Trelleborg Aerospace",appliesTo:["Trelleborg's center-pane bleed-hole description; excludes universal aircraft construction and pane-load claims"],
        topicTerms:["airplane windows"],topicContextTerms:["airplane windows"],claimTerms:["bleed hole","center pane","pressure differential"]};
    const registry=extendAuthorityRegistryWithAutonomousRules(loadAuthorityRegistry(),[policyRule]);
    const url="https://www.trelleborg.com/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf?openpdf=1&rev=543f427fa3464f968117953004383f8d%3F";
    const body="Trelleborg's brochure describes a center-pane bleed hole for the named extrusion profile.";
    const source:VerificationSource={id:"supplier-doc",job_id:"job",url,canonical_url:url,title:"Trelleborg aerospace extrusion brochure",
        publisher:"Trelleborg Aerospace",publication_date:null,content_text:body,content_sha256:createHash("sha256").update(body).digest("hex"),
        fetched_at:"2026-09-08T10:00:00Z",metadata_json:null};
    const classification=classifyResearchSource(source,"Why airplane windows have a tiny hole",registry);
    assert.equal(classification.sourceTier,"B");assert.equal(classification.authorityKind,"supplier_technical");assert.equal(classification.factors.primaryScope,false);
    const claim:VerificationClaim={id:"supplier-claim",source_id:source.id,job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,
        claim_text:"Trelleborg describes a center-pane bleed hole.",evidence_text:"Trelleborg's brochure describes a center-pane bleed hole for the named extrusion profile.",importance:4,evidence_verified:1};
    const claimClass=classifyResearchClaim(claim,classification,loadResearchVerificationPolicy(),"Why airplane windows have a tiny hole");
    assert.equal(claimClass.authorityScopeMatched,true);
    const assessed={claim,classification:claimClass,assessment:{directness:"unsupported" as const,reasoning:"No direct evidence match was established."},
        source,sourceClassification:classification,evidenceMatch:false};
    const independence=buildSourceIndependence([source],new Map([[source.id,classification]]));
    const result=evaluateClaimGroup([assessed],[],{contradictionRecordIds:[],groupingUncertain:false,semanticComparisonRequired:false,
        semanticComparisonResolved:true,unresolvedPotentialContradiction:false,materialContradiction:false,unresolvedMaterialPotentialContradiction:false},
        independence,loadResearchVerificationPolicy(),now());
    assert.notEqual(result.status,"verified");assert.deepEqual(result.factors.independentIds,[]);
    const second={...source,id:"supplier-doc-second",url:"https://www.trelleborg.com/seals/another-technical-page",canonical_url:"https://www.trelleborg.com/seals/another-technical-page",content_sha256:"e".repeat(64)};
    const sameSupplierOrigins=buildSourceIndependence([source,second],new Map([[source.id,classification],[second.id,classification]]));
    assert.equal(sameSupplierOrigins.find(source.id),sameSupplierOrigins.find(second.id),"two pages from the same supplier are not independent origins");
});

test("ISO/IEC 18004 authority is scoped to the reviewed QR standard page",()=>{
    const db=database(); try {
        const source=addSource(db,"iso","https://www.iso.org/standard/83389.html",{title:"ISO/IEC 18004:2024 QR Code specification",publisher:"ISO"});
        const classified=classifyResearchSource(source,"Why QR codes can still work when part of the code is damaged");
        assert.equal(classified.sourceTier,"A");
        assert.equal(classified.confidence,95);
        assert.equal(classified.classificationStatus,"classified");
        assert.equal(classified.factors.primaryScope,true);
        for(const claim of [
            "QR error correction codewords are organized into blocks.",
            "QR codewords are interleaved for error correction decoding.",
            "The QR decoding structure defines error-correction redundancy.",
        ]) {
            const result=classifyResearchClaim({id:"claim",source_id:"iso",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,
                claim_text:claim,evidence_text:claim,importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),"Why QR codes can still work when part of the code is damaged");
            assert.equal(result.authorityScopeMatched,true,claim);
        }
        for(const url of ["https://www.iso.org/standard/99999.html","https://www.iso.org/other/83389.html","https://eviliso.org/standard/83389.html","https://www.iso.org.attacker.example/standard/83389.html"]) {
            const outside={...source,url,canonical_url:url};
            const result=classifyResearchSource(outside,"Why QR codes can still work when part of the code is damaged");
            assert.equal(result.sourceTier,null,url);
            assert.equal(result.classificationStatus,"needs_review",url);
        }
        const unrelated=classifyResearchClaim({id:"claim-unrelated",source_id:"iso",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,
            claim_text:"ISO publishes unrelated medical standards.",evidence_text:"ISO publishes unrelated medical standards.",importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),"Why QR codes can still work when part of the code is damaged");
        assert.equal(unrelated.authorityScopeMatched,false);
    } finally { db.close(); }
});

test("Springer ACISP authority is scoped to the reviewed QR chapter",()=>{
    const db=database(); try {
        const source=addSource(db,"springer","https://link.springer.com/chapter/10.1007/978-3-319-40253-6_25",{title:"Exploiting the Error Correction Mechanism in QR Codes for Secret Sharing",publisher:"Springer"});
        const topic="Why QR codes can still work when part of the code is damaged";
        const classified=classifyResearchSource(source,topic);
        assert.equal(classified.sourceTier,"B");assert.equal(classified.confidence,90);assert.equal(classified.classificationStatus,"classified");
        for(const claim of ["QR error-correction codewords are organized into blocks.","QR codewords are interleaved for decoding.","QR error correction uses structured redundancy."]) {
            const scope=classifyResearchClaim({id:"claim",source_id:"springer",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,claim_text:claim,evidence_text:claim,importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),topic);
            assert.equal(scope.authorityScopeMatched,true,claim);
        }
        for(const [url,claim] of [
            ["https://link.springer.com/chapter/10.1007/other","QR error-correction codewords are organized into blocks."],
            ["https://link.springer.com/article/10.1007/example","QR error-correction codewords are organized into blocks."],
            ["https://link.springer.com/chapter/10.1007/978-3-319-40253-6_25","Springer announces unrelated financial results."],
            ["https://www.researchgate.net/publication/304614728","QR error-correction codewords are organized into blocks."],
            ["https://link.springer.com.attacker.example/chapter/10.1007/978-3-319-40253-6_25","QR error-correction codewords are organized into blocks."],
        ] as const) {
            const outside={...source,url,canonical_url:url};
            const scoped=classifyResearchSource(outside,topic);
            if(url.startsWith("https://link.springer.com/chapter/10.1007/978-3-319-40253-6_25")) {
                assert.equal(scoped.sourceTier,"B",url);
                const result=classifyResearchClaim({id:"claim",source_id:"springer",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,claim_text:claim,evidence_text:claim,importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),topic);
                assert.equal(result.authorityScopeMatched,false,claim);
            } else assert.equal(scoped.sourceTier,null,url);
        }
    } finally { db.close(); }
});

test("MDPI Symmetry authority is scoped to the reviewed QR article",()=>{
    const db=database(); try {
        const source=addSource(db,"mdpi","https://www.mdpi.com/2073-8994/10/4/95",{title:"Cooperative Secret Sharing Using QR Codes and Symmetric Keys",publisher:"MDPI"});
        const topic="QR codes error-correction blocks and interleaving structure";
        const classified=classifyResearchSource(source,topic);
        assert.equal(classified.sourceTier,"B");assert.equal(classified.confidence,90);assert.equal(classified.classificationStatus,"classified");
        for(const claim of ["QR data and error-correction codewords are divided into blocks.","QR codewords are interleaved across blocks.","QR error-correction structure distributes redundancy across blocks."]) {
            const scope=classifyResearchClaim({id:"claim",source_id:"mdpi",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,claim_text:claim,evidence_text:claim,importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),topic);
            assert.equal(scope.authorityScopeMatched,true,claim);
        }
        for(const [url,claim] of [
            ["https://www.mdpi.com/2073-8994/10/4/96","QR data and error-correction codewords are divided into blocks."],
            ["https://www.mdpi.com/2073-8994/11/1/1","QR codewords are interleaved across blocks."],
            ["https://www.mdpi.com/2073-8994/10/4/95","MDPI publishes unrelated financial results."],
            ["https://doi.org/10.3390/sym10040095","QR codewords are interleaved across blocks."],
            ["https://www.researchgate.net/publication/304614728","QR codewords are interleaved across blocks."],
            ["https://www.mdpi.com.attacker.example/2073-8994/10/4/95","QR codewords are interleaved across blocks."],
        ] as const) {
            const outside={...source,url,canonical_url:url};
            const scoped=classifyResearchSource(outside,topic);
            if(url==="https://www.mdpi.com/2073-8994/10/4/95") {
                assert.equal(scoped.sourceTier,"B",url);
                const result=classifyResearchClaim({id:"claim",source_id:"mdpi",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,claim_text:claim,evidence_text:claim,importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),topic);
                assert.equal(result.authorityScopeMatched,false,claim);
            } else assert.equal(scoped.sourceTier,null,url);
        }
    } finally { db.close(); }
});

test("UNB ECE QR tool authority is narrowly scoped academic technical material",()=>{
    const db=database(); try {
        const source=addSource(db,"unb","https://www.ece.unb.ca/cgi-bin/tervo/qrcode3.pl",{title:"EE4253 QR Code Symbol Generating Tool (Version 3)",publisher:"University of New Brunswick ECE / Richard Tervo"});
        const topic="QR code encoding error correction blocks codewords interleaving";
        const classified=classifyResearchSource(source,topic);
        assert.equal(classified.sourceTier,"B"); assert.equal(classified.confidence,85);
        assert.equal(classified.authorityKind,"academic_institutional_technical");
        assert.equal(classified.classificationStatus,"classified");
        for(const claim of ["QR symbols use interleaving.","QR data is split into blocks with independent ECC bytes.","QR block results are interleaved."]) {
            const result=classifyResearchClaim({id:"claim",source_id:"unb",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,claim_text:claim,evidence_text:claim,importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),topic);
            assert.equal(result.authorityScopeMatched,true,claim);
        }
        for(const [url,claim] of [
            ["https://www.ece.unb.ca/","QR symbols use interleaving."],
            ["https://www.ece.unb.ca/cgi-bin/tervo/other.pl","QR symbols use interleaving."],
            ["https://www.ece.unb.ca/cgi-bin/tervo/qrcode3.pl","UNB electrical engineering enrollment increased."],
            ["https://www.ece.unb.ca.attacker.example/cgi-bin/tervo/qrcode3.pl","QR symbols use interleaving."],
        ] as const) {
            const outside={...source,url,canonical_url:url};
            const scoped=classifyResearchSource(outside,topic);
            if(url === "https://www.ece.unb.ca/cgi-bin/tervo/qrcode3.pl") {
                assert.equal(scoped.sourceTier,"B",url);
                const result=classifyResearchClaim({id:"claim",source_id:"unb",job_id:"job",extraction_id:"extraction",source_sha256:source.content_sha256,claim_text:claim,evidence_text:claim,importance:4,evidence_verified:1},classified,loadResearchVerificationPolicy(),topic);
                assert.equal(result.authorityScopeMatched,false,claim);
            } else assert.equal(scoped.sourceTier,null,url);
        }
    } finally { db.close(); }
});

test("two independent credible sources verify evergreen claims and persist a passing gate",async()=>{
    const db=database(); try {
        addSource(db,"one","https://reuters.com/technology/one"); addSource(db,"two","https://bbc.com/news/two");
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups.length,1); assert.equal(result.groups[0]!.status,"verified");
        assert.equal(result.groups[0]!.factors.independentIds.length,2); assert.equal(result.gate.enoughEvidenceForScript,true);
        assert.equal(result.gate.coreClaimsVerified,true); assert.equal(result.gate.humanReviewRequired,false);
        assert.equal(db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() && (db.prepare("SELECT current_stage FROM jobs WHERE id='job'").get() as {current_stage:string}).current_stage,"research");
        const persisted=getLatestResearchVerification(db,"job") as {summary_json:string};
        assert.deepEqual(JSON.parse(persisted.summary_json),result.gate);
        assert.deepEqual(db.prepare("SELECT verification_status FROM research_claims").all(),[{verification_status:"unverified"},{verification_status:"unverified"}]);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_claim_classifications").get() as {n:number}).n,2);
    } finally { db.close(); }
});

test("semantically equivalent paraphrases form one stable group without changing claims",async()=>{
    const db=database(); try {
        addSource(db,"one","https://reuters.com/one"); addSource(db,"two","https://bbc.com/two",{claim:"Destination addresses are included in basic networking packets."});
        const before=db.prepare("SELECT * FROM research_claims ORDER BY id").all();
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("equivalent")});
        assert.equal(result.groups.length,1); assert.equal(result.groups[0]!.memberClaimIds.length,2);
        assert.equal(result.groups[0]!.status,"verified"); assert.deepEqual(db.prepare("SELECT * FROM research_claims ORDER BY id").all(),before);
    } finally { db.close(); }
});

for (const circular of ["same publisher","same hash","shared origin","circular attribution"]) {
    test(`${circular} does not count as two independent credible sources`,async()=>{
        const db=database(); try {
            const origin="https://vendor.example/press-release";
            addSource(db,"one","https://reuters.com/one",{
                ...(circular==="same publisher"?{publisher:"Shared owner"}:{}),
                ...(circular==="same hash"?{body:proposition}:{}),
                origins:circular==="shared origin"?[origin]:circular==="circular attribution"?["https://bbc.com/two"]:[],
            });
            addSource(db,"two","https://bbc.com/two",{
                ...(circular==="same publisher"?{publisher:"Shared owner"}:{}),
                ...(circular==="same hash"?{body:proposition}:{}),
                origins:circular==="shared origin"?[origin]:circular==="circular attribution"?["https://reuters.com/one"]:[],
            });
            const result=await verifyJobResearch(db,"job",dependencies);
            assert.equal(result.groups[0]!.factors.independentIds.length,1);
            assert.equal(result.groups[0]!.status,"unverified"); assert.equal(result.gate.enoughEvidenceForScript,false);
        } finally { db.close(); }
    });
}

test("one Tier A source verifies an appropriate evergreen claim",async()=>{
    const db=database(); try {
        addSource(db,"one","https://nist.gov/networking");
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups[0]!.status,"verified"); assert.equal(result.gate.enoughEvidenceForScript,true);
    } finally { db.close(); }
});

for (const date of [null,"2025-01-01","2027-01-01"]) {
    test(`current claim with ${date ?? "missing date"} cannot pass freshness`,async()=>{
        const db=database(); try {
            addSource(db,"one","https://developers.google.com/docs/feature",{claim:"The service currently supports regional routing.",date});
            const result=await verifyJobResearch(db,"job",dependencies);
            assert.equal(result.groups[0]!.status,"unverified"); assert.equal(result.gate.freshnessRequirementsSatisfied,false);
            assert.equal(result.gate.enoughEvidenceForScript,false);
            const source=db.prepare("SELECT publication_date FROM research_sources WHERE id='one'").get() as {publication_date:string|null};
            assert.equal(source.publication_date,date);
        } finally { db.close(); }
    });
}

test("conflicting numerical sources become disputed and preserve incompatible numbers",async()=>{
    const db=database(); try {
        addSource(db,"one","https://nist.gov/one",{claim:"In 2026 the basic protocol transfers 10 bytes per second."});
        addSource(db,"two","https://example.gov/two",{claim:"In 2026 the basic protocol transfers 20 bytes per second."});
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups.length,2); assert.ok(result.groups.every((g)=>g.status==="disputed"));
        assert.equal(result.gate.materialContradictionsUnresolved,true); assert.equal(result.gate.humanReviewRequired,true);
        assert.equal(result.gate.enoughEvidenceForScript,false);
        const contradictions=db.prepare("SELECT * FROM research_contradictions").all() as {disagreement:string;resolution_status:string;human_review_required:number}[];
        assert.equal(contradictions.length,1); assert.match(contradictions[0]!.disagreement,/10 bytes/); assert.match(contradictions[0]!.disagreement,/20 bytes/);
        assert.doesNotMatch(contradictions[0]!.disagreement,/15 bytes/); assert.equal(contradictions[0]!.resolution_status,"unresolved");
        assert.equal(contradictions[0]!.human_review_required,1);
    } finally { db.close(); }
});

test("semantic contradictions produce explicit disputed groups",async()=>{
    const db=database(); try {
        addSource(db,"one","https://nist.gov/one"); addSource(db,"two","https://bbc.com/two",{claim:"Basic networking packets never contain destination addresses."});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("contradicts")});
        assert.ok(result.groups.every((g)=>g.status==="disputed")); assert.equal(result.gate.humanReviewRequired,true);
    } finally { db.close(); }
});

for (const primary of [false,true]) {
    test(`numerical verification requires primary traceability: primary=${primary}`,async()=>{
        const db=database(); try {
            const claim="In 2026 the basic protocol transfers 10 bytes per second.";
            addSource(db,"one",primary?"https://nist.gov/one":"https://reuters.com/one",{claim});
            if (!primary) addSource(db,"two","https://bbc.com/two",{claim});
            const result=await verifyJobResearch(db,"job",dependencies);
            assert.equal(result.groups[0]!.factors.numericalPassed,primary);
            assert.equal(result.groups[0]!.status,primary?"verified":"unverified");
            assert.equal(result.gate.enoughEvidenceForScript,primary);
        } finally { db.close(); }
    });
}

test("authoritative evergreen technical percentage uses explicit codeword denominator without empirical independence", async () => {
    const db=database(); try {
        const claim="Approx. 7% of codewords can be restored.";
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        addSource(db,"one","https://www.qrcode.com/en/about/standards.html",{claim,evidence:claim,title:"QR Code Standardization | QRcode.com | DENSO WAVE",body:`QR Code error correction data restoration. ${claim}`,importance:4});
        const result=await verifyJobResearch(db,"job",dependencies);
        const classification=result.groups[0]!.factors;
        assert.equal(classification.numericalRequired,true);
        assert.equal(classification.numericalPassed,true);
        assert.equal(result.groups[0]!.status,"verified");
        // The standalone numeric claim is classified without an independence
        // requirement; core-group selection is exercised by the gate fixtures.
        assert.equal(classification.independentRequired,false);
        const row=db.prepare("SELECT factors_json FROM research_claim_classifications").get() as {factors_json:string};
        const persisted=JSON.parse(row.factors_json);
        assert.equal(persisted.majorStatistic,false);
        assert.equal(persisted.technicalSpecificationQuantity,true);
    } finally { db.close(); }
});

test("technical percentage traceability requires an equivalent explicit denominator", async () => {
    const db=database(); try {
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        const claim="Approx. 7% of codewords can be restored.";
        addSource(db,"mismatch","https://www.qrcode.com/en/about/standards.html?case=mismatch",{claim,evidence:"Approx. 7% of data bytes can be restored.",importance:4});
        const missing="Approx. 7% can be restored.";
        addSource(db,"missing","https://www.qrcode.com/en/about/standards.html?case=missing",{claim:missing,evidence:missing,importance:4});
        const result=await verifyJobResearch(db,"job",dependencies);
        const mismatch=result.groups.find(g=>g.supportingSourceIds.includes("mismatch"))!;
        const missingGroup=result.groups.find(g=>g.supportingSourceIds.includes("missing"))!;
        assert.equal(mismatch.factors.numericalPassed,false);
        assert.equal(missingGroup.factors.numericalPassed,false);
    } finally { db.close(); }
});

test("DENSO's example-specific QR Code codeword percentage is traceable without borrowing the total-codeword percentage",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        const claim="In the example above, the error correction rate for QR Code codewords can be considered as 50%.";
        const body="For example, if there are 100 codewords of QR Code to be encoded, 50 of which need to be corrected, 100 codewords of Reed-Solomon Code are required. In this case, the total codewords are 200, 50 of which can be corrected. Thus, the error correction rate for the total codewords is 25%. In the example above, the error correction rate for QR Code codewords can be considered as 50%.";
        addSource(db,"denso-example","https://www.qrcode.com/en/about/error_correction.html",{claim,evidence:claim,title:"Error Correction Feature | DENSO WAVE",body,importance:5});
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups.length,1);
        assert.equal(result.groups[0]!.factors.numericalRequired,true);
        assert.equal(result.groups[0]!.factors.numericalPassed,true);
        assert.equal(result.groups[0]!.status,"verified");
        assert.equal(result.gate.enoughEvidenceForScript,true);
        const row=db.prepare("SELECT factors_json FROM research_claim_classifications WHERE run_id=?").get(result.runId) as {factors_json:string};
        assert.equal(JSON.parse(row.factors_json).technicalSpecificationQuantity,true);
    }finally{db.close();}
});

test("DENSO percentage quantities preserve their distinct codeword denominators",()=>{
    const passage="In this example, 50 of 100 original QR Code codewords need correction, while 50 of 200 total codewords need correction. The rate for total codewords is 25%. The rate for QR Code codewords is 50%.";
    assert.deepEqual(extractTechnicalPercentages(passage).map(({value,denominator})=>({value,denominator})),[
        {value:25,denominator:"total_codewords"},{value:50,denominator:"qr_data_codewords"},
    ]);
    assert.deepEqual(extractTechnicalPercentages("50% of data bytes were measured." ).map(({value,denominator})=>({value,denominator})),[
        {value:50,denominator:"data_bytes"},
    ]);
});

test("physical QR area and scanner outcomes do not qualify as technical codeword percentages",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        const claims=["50% of the physical QR Code area can be damaged.","50% of scans of a damaged QR Code will succeed.","50% of data bytes can be restored."] as const;
        for(let i=0;i<claims.length;i++){const claim=claims[i]!;addSource(db,`unsupported-${i}`,`https://www.qrcode.com/en/about/standards.html?case=${i}`,{claim,evidence:claim,body:claim,importance:4});}
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.gate.enoughEvidenceForScript,false);
        const physicalDamage=result.groups.find(group=>group.canonical===claims[0]);
        assert.equal(physicalDamage?.factors.numericalRequired,true);
        assert.equal(physicalDamage?.factors.numericalPassed,false);
        const bytes=result.groups.find(group=>group.canonical===claims[2]);
        assert.equal(bytes?.factors.numericalRequired,true);
        assert.equal(bytes?.factors.numericalPassed,false);
        const bytesClassification=db.prepare("SELECT factors_json FROM research_claim_classifications WHERE claim_id=(SELECT id FROM research_claims WHERE claim_text=?)").get(claims[2]) as {factors_json:string};
        assert.equal(JSON.parse(bytesClassification.factors_json).technicalSpecificationQuantity,false);
        assert.ok(result.groups.every(group=>group.status!=="verified"));
    }finally{db.close();}
});

test("empirical and first-party marketing percentages remain major statistics", () => {
    const db=database(); try {
        const source=addSource(db,"one","https://www.qrcode.com/en/about/standards.html",{claim:qrClaim,importance:4});
        const classification=classifyResearchSource(source,qrTopic);
        const policy=loadResearchVerificationPolicy();
        const empirical=classifyResearchClaim({id:"empirical",source_id:"one",job_id:"job",extraction_id:"x",source_sha256:source.content_sha256,claim_text:"37% of surveyed users preferred the feature in 2026.",evidence_text:"37% of surveyed users preferred the feature in 2026.",importance:4,evidence_verified:1},classification,policy,qrTopic);
        const marketing=classifyResearchClaim({id:"marketing",source_id:"one",job_id:"job",extraction_id:"x",source_sha256:source.content_sha256,claim_text:"95% of customers prefer Product X.",evidence_text:"95% of customers prefer Product X.",importance:4,evidence_verified:1},classification,policy,qrTopic);
        assert.equal(empirical.majorStatistic,true); assert.equal(empirical.independentRequired,true);
        assert.equal(marketing.majorStatistic,true); assert.equal(marketing.technicalSpecificationQuantity,false);
    } finally { db.close(); }
});

test("evidence match alone and low-confidence core claim block the research gate",async()=>{
    const db=database(); try {
        addSource(db,"one","https://unknown.example/test");
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups[0]!.factors.evidenceMatchSourceIds.length,1);
        assert.equal(result.groups[0]!.status,"unverified"); assert.equal(result.gate.lowConfidenceCoreClaims,true);
        assert.equal(result.gate.humanReviewRequired,true); assert.equal(result.gate.enoughEvidenceForScript,false);
    } finally { db.close(); }
});

test("historical extraction from capture v1 cannot pass a new verification against refreshed capture v2",async()=>{
 const db=database();try{
  createResearchSourceCaptureSchemaV15(db);const source=addSource(db,"versioned","https://unknown.example/versioned");
  const oldText=source.content_text,oldHash=source.content_sha256;
  db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,content_bytes,content_text,content_sha256,metadata_json)
   VALUES('capture-v1','job','versioned',1,'legacy_snapshot',?,?,?,?,'{}')`).run(source.url,Buffer.byteLength(oldText),oldText,oldHash);
  const newText=`${oldText} Refreshed capture adds new source content.`;const newHash=createHash("sha256").update(newText,"utf8").digest("hex");
  db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,response_sha256,content_bytes,content_text,content_sha256,metadata_json)
   VALUES('capture-v2','job','versioned',2,'initial_fetch',?,? ,?,?,?,'{}')`).run(source.url,"a".repeat(64),Buffer.byteLength(newText),newText,newHash);
  db.prepare("UPDATE research_sources SET content_text=?,content_sha256=?,content_bytes=? WHERE id='versioned'").run(newText,newHash,Buffer.byteLength(newText));
  const result=await verifyJobResearch(db,"job",dependencies);
  assert.equal(result.groups[0]!.factors.evidenceMatchSourceIds.length,0);
  assert.equal(result.groups[0]!.status,"rejected","the stale excerpt is rejected against the current source bytes");assert.equal(result.gate.enoughEvidenceForScript,false);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM research_claim_group_sources WHERE run_id=? AND role='supporting'").get(result.runId) as any).n,0,
   "superseded source text cannot create a supporting relation");
 }finally{db.close();}
});

test("repeated verification preserves classification, grouping, extraction and run history",async()=>{
    const db=database(); try {
        addSource(db,"one","https://nist.gov/one",{publisher:"Deterministically extracted publisher"});
        const sourceBefore=db.prepare("SELECT * FROM research_sources").all(), claimsBefore=db.prepare("SELECT * FROM research_claims").all();
        const first=await verifyJobResearch(db,"job",dependencies), second=await verifyJobResearch(db,"job",dependencies);
        assert.notEqual(first.runId,second.runId); assert.equal(first.groups[0]!.id,second.groups[0]!.id);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_verification_runs").get() as {n:number}).n,2);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_source_classifications").get() as {n:number}).n,2);
        assert.deepEqual(db.prepare("SELECT * FROM research_sources").all(),sourceBefore); assert.deepEqual(db.prepare("SELECT * FROM research_claims").all(),claimsBefore);
        for (const table of ["research_source_classifications","research_claim_classifications","research_claim_group_verifications","research_claim_groups"])
            assert.throws(()=>db.exec(`DELETE FROM ${table}`),/append-only/);
        assert.throws(()=>db.exec("UPDATE research_verification_runs SET summary_json='{}'"),/immutable/);
        assert.deepEqual(db.pragma("foreign_key_check"),[]);
    } finally { db.close(); }
});

test("one discovery invocation reuses exact semantic pair judgments across verifier snapshots",async()=>{
    const db=database();let compareCalls=0;
    try{
        addSource(db,"one","https://www.nist.gov/one",{claim:"Network packets carry destination addresses."});
        addSource(db,"two","https://www.mit.edu/two",{claim:"Packets carry destination addresses in a network."});
        const semanticCache=createResearchVerificationSemanticCache();
        const shared={...dependencies,semanticCache,compare:async()=>{compareCalls++;return relation("unrelated");}};
        const first=await verifyJobResearch(db,"job",shared);const callsAfterFirst=compareCalls;
        const second=await verifyJobResearch(db,"job",shared);
        assert.ok(first.metrics.total_llm_calls>0);assert.ok(second.metrics.semantic_relation_cache_hits>0);
        assert.equal(compareCalls,callsAfterFirst,"unchanged pair comparisons are not called twice in a discovery execution");
        assert.equal(second.gate.enoughEvidenceForScript,false,"memoized semantics do not bypass authority or freshness policy");
        addSource(db,"three","https://www.doe.gov/three",{claim:"Network packets contain routing addresses for delivery."});
        const beforeEvidenceAddition=compareCalls;
        const third=await verifyJobResearch(db,"job",shared);
        assert.ok(third.metrics.semantic_relation_cache_hits>0,"the unchanged source pair remains reusable");
        assert.ok(compareCalls>beforeEvidenceAddition,"new evidence provenance is assessed rather than inheriting another pair's judgment");
        assert.equal(third.gate.enoughEvidenceForScript,false,"incremental reuse does not substitute for authority, independence, or freshness gates");
    }finally{db.close();}
});

test("v7 to v8 migration preserves all v7 research data",()=>{
    const db=database(); try {
        dropVerificationTables(db);
        db.exec("PRAGMA user_version=7; UPDATE harness_meta SET value='7' WHERE key='schema_version'");
        addSource(db,"one","https://nist.gov/one");
        const tables=["research_sources","research_claim_extractions","research_claims","events"];
        const before=tables.map((table)=>db.prepare(`SELECT * FROM ${table}`).all());
        initializeSchema(db); assert.equal(db.pragma("user_version",{simple:true}),14);
        tables.forEach((table,i)=>assert.deepEqual(db.prepare(`SELECT * FROM ${table}`).all(),before[i]));
        assert.deepEqual(db.prepare("SELECT * FROM research_verification_runs").all(),[]); assert.deepEqual(db.pragma("foreign_key_check"),[]);
    } finally { db.close(); }
});

function insertRunning(db:Database.Database,id:string,startedAt:string) {
    db.prepare(`INSERT INTO research_verification_runs(id,job_id,status,policy_version,policy_json,rules_version,prompt_version,as_of,input_sha256,started_at)
        VALUES(?,'job','running','test','{}','test','test',?,'test',?)`).run(id,startedAt,startedAt);
}

test("active snapshot selects latest successful extraction and records all exact inputs",async()=>{
    const db=database(); try {
        addSource(db,"one","https://nist.gov/one");
        const source=getFetchedResearchSource(db,"job","one")!;
        const latest=startResearchClaimExtraction(db,source,"latest");
        saveResearchClaims(db,"job","one",latest,[{claim:proposition,evidence:proposition,importance:4,confidence:99}]);
        const failed=startResearchClaimExtraction(db,source,"failed");
        failResearchClaimExtraction(db,failed,"claim_extraction_request_failed:timeout");
        const before=db.prepare("SELECT * FROM research_claim_extractions ORDER BY rowid").all();
        const result=await verifyJobResearch(db,"job",dependencies);
        const run=db.prepare("SELECT snapshot_json FROM research_verification_runs WHERE id=?").get(result.runId) as {snapshot_json:string};
        const snapshot=JSON.parse(run.snapshot_json);
        assert.deepEqual(snapshot.sourceIds,["one"]);
        assert.deepEqual(snapshot.extractionIds,[latest]);
        assert.deepEqual(snapshot.claimIds,(db.prepare("SELECT id FROM research_claims WHERE extraction_id=?").all(latest) as {id:string}[]).map(c=>c.id));
        assert.equal(snapshot.claims.length,1);
        assert.equal(snapshot.sources[0].content_text,source.content_text);
        assert.equal(result.metrics.snapshot_claims,1);
        assert.deepEqual(db.prepare("SELECT * FROM research_claim_extractions ORDER BY rowid").all(),before);
        assert.throws(()=>db.prepare("UPDATE research_verification_runs SET snapshot_json='{}' WHERE id=?").run(result.runId),/immutable/);
    } finally {db.close();}
});

test("exact duplicates share comparison work without losing independent sources",async()=>{
    const db=database();try {
        addSource(db,"one","https://reuters.com/one");addSource(db,"two","https://bbc.com/two");
        let calls=0;
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>{calls++;return relation("equivalent");}});
        assert.equal(calls,0); assert.equal(result.metrics.total_llm_calls,0);
        assert.equal(result.metrics.snapshot_claims,2);assert.equal(result.metrics.claims_after_prededup,1);
        assert.equal(result.groups[0]!.memberClaimIds.length,2);
        assert.equal(result.groups[0]!.factors.independentIds.length,2);
        assert.equal(result.gate.enoughEvidenceForScript,true);
    }finally{db.close();}
});

test("lexical prefilter avoids unrelated comparisons but keeps plausible contradictions",async()=>{
    assert.equal(plausibleVerificationPair("Networking packets carry addresses.","Orchids bloom during spring."),false);
    assert.equal(plausibleVerificationPair(proposition,"Networking packets never contain destination addresses."),true);
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://mit.edu/two",{claim:"Orchids bloom during spring."});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>{throw new Error("Unrelated call");}});
        assert.equal(result.metrics.grouping_llm_calls,0);assert.equal(result.metrics.contradiction_llm_calls,0);
    }finally{db.close();}
});

test("aircraft topic words alone do not cause quadratic comparisons while scoped contradictions remain candidates",async()=>{
    assert.equal(plausibleVerificationPair("Aircraft windows have an inner pane and outer pane.","Aircraft windows have seals around the pane.","aircraft windows"),false);
    assert.equal(plausibleVerificationPair("Cabin pressure equalizes across the window pane.","Cabin pressure does not equalize across the window pane.","aircraft windows"),true);
    const db=database();try{
        db.prepare("UPDATE jobs SET topic='Why airplane windows have a tiny hole' WHERE id='job'").run();
        const claims=[
            "Aircraft windows contain inner and outer panes.",
            "A vent permits pressure equalization between cabin and inter-pane space.",
            "The outer pane bears the principal cabin pressure load.",
            "The inner pane protects passengers from contacting the outer pane.",
            "Moisture may enter the cavity between aircraft window panes.",
            "Frost can form on window surfaces in sufficiently cold conditions.",
            "A small opening provides a path for pressure communication.",
            "Fogging depends on moisture and temperature conditions.",
            "Pane damage requires inspection under applicable procedures.",
        ];
        claims.forEach((claim,index)=>addSource(db,`air-${index}`,`https://nist.gov/air-${index}`,{claim,evidence:claim,importance:4}));
        const rows=db.prepare("SELECT c.id,c.job_id,c.source_id,c.extraction_id,c.claim_text,c.evidence_text,c.importance,c.evidence_verified,e.source_sha256 FROM research_claims c JOIN research_claim_extractions e ON e.id=c.extraction_id ORDER BY c.id").all() as any[];
        const sources=db.prepare("SELECT id,job_id,url,canonical_url,title,publisher,publication_date,content_text,content_sha256,fetched_at,metadata_json FROM research_sources WHERE job_id='job'").all() as any[];
        const workload=estimateResearchVerificationWorkload({claims:rows,sources,topic:"Why airplane windows have a tiny hole",maxTotalCalls:32,maxGroupingCalls:12,maxContradictionCalls:12});
        const oldTokens=(text:string)=>new Set((text.toLowerCase().match(/[a-z0-9]+/g)??[]).filter(word=>!new Set("a an the and or is are was were has have in on at to of for with from by can could may will not never no".split(" ")).has(word)).map(word=>word.length>4?word.replace(/s$/u,""):word));
        let previousCandidatePairs=0;for(let i=0;i<claims.length;i++)for(let j=i+1;j<claims.length;j++){const a=oldTokens(claims[i]!),b=oldTokens(claims[j]!);const shared=[...a].filter(word=>b.has(word)).length;if(shared>=2||(shared>0&&shared/Math.min(a.size,b.size)>=0.4))previousCandidatePairs++;}
        assert.ok(workload.semanticPairCandidates<previousCandidatePairs,JSON.stringify({workload,previousCandidatePairs}));
        assert.equal(workload.assessmentCalls,0,"exact source-attested claim excerpts require no semantic directness call");
        assert.equal(workload.requiredCallsUpperBound,workload.semanticPairCandidates);
        let actualComparisons=0;
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>{actualComparisons++;return relation("unrelated");}});
        assert.ok(actualComparisons<previousCandidatePairs,JSON.stringify({previousCandidatePairs,actualComparisons,metrics:result.metrics}));
        assert.equal(actualComparisons,result.metrics.grouping_llm_calls+result.metrics.contradiction_llm_calls);
    }finally{db.close();}
});

test("unsupported fogging, frost, and generalized aircraft claims remain unverified and distinct",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic='Why airplane windows have a tiny hole' WHERE id='job'").run();
        const claims=[
            "The breather hole prevents fogging between window layers.",
            "The breather hole prevents frost formation in every aircraft window.",
            "The outer pane always carries the full cabin pressure load.",
            "Every aircraft uses the same window-pane construction.",
        ];
        claims.forEach((claim,index)=>addSource(db,`weak-air-${index}`,`https://unknown.example/aircraft/${index}`,{claim,evidence:claim,importance:5}));
        let comparisons=0;
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>{comparisons++;return relation("unrelated");}});
        assert.equal(result.groups.length,claims.length,"moisture, frost, pane-load and construction assertions must not be merged as one fact");
        assert.ok(result.groups.every(group=>group.status==="unverified"));
        assert.equal(result.gate.enoughEvidenceForScript,false);
        assert.ok(result.groups.filter(group=>group.coreReasons.length>0).every(group=>result.gate.gateBlockers.includes(`core_group_unverified:${group.id}`)));
        assert.ok(comparisons<claims.length*(claims.length-1)/2,"unrelated candidate pairs do not consume model calls");
    }finally{db.close();}
});

test("budget-exhaustion placeholders are never cached as semantic judgments",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one",{claim:proposition,evidence:"Destination addresses are included in networking packets."});
        const semanticCache=createResearchVerificationSemanticCache();
        const blocked=await verifyJobResearch(db,"job",{...dependencies,semanticCache,limits:{max_total_llm_calls:0}});
        assert.equal(blocked.gate.enoughEvidenceForScript,false);assert.equal(semanticCache.assessments.size,0);
        let calls=0;
        const retried=await verifyJobResearch(db,"job",{...dependencies,semanticCache,limits:{max_total_llm_calls:1},assess:async()=>{calls++;return {directness:"direct",reasoning:"Fresh deterministic test response."};}});
        assert.equal(calls,1);assert.equal(retried.metrics.semantic_assessment_cache_hits,0);
        assert.equal(retried.gate.enoughEvidenceForScript,true);
    }finally{db.close();}
});

test("grouping budget exhaustion alone does not invent factual blockers",async()=>{
    const db=database();try{
        for (const [i,word] of ["routing","addressing","delivery","transport","forwarding"].entries())
            addSource(db,`s${i}`,`https://nist.gov/${i}`,{claim:`Basic networking packets enable ${word}.`});
        let calls=0;
        const result=await verifyJobResearch(db,"job",{...dependencies,
            limits:{max_total_llm_calls:3,max_grouping_calls:1,max_contradiction_calls:1},
            compare:async()=>{calls++;return relation("unrelated");}});
        assert.ok(calls<=3);assert.equal(result.metrics.grouping_llm_calls,1);assert.equal(result.metrics.contradiction_llm_calls,1);
        assert.ok(result.metrics.grouping_candidate_pairs>1);assert.ok(result.metrics.contradiction_candidate_pairs>1);
        assert.equal(result.incomplete,true);assert.equal(result.gate.enoughEvidenceForScript,true);assert.equal(result.gate.humanReviewRequired,false);
        assert.ok(result.groups.every(g=>g.status==="verified"));
        const run=getLatestResearchVerification(db,"job") as {status:string;metrics_json:string};
        assert.equal(run.status,"completed");assert.deepEqual(JSON.parse(run.metrics_json),result.metrics);
        for(const ms of Object.values(result.metrics.elapsed_ms)) assert.ok(Number.isFinite(ms)&&ms>=0);
    }finally{db.close();}
});

test("assessment call budget cannot verify unresolved evidence",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one",{claim:proposition,evidence:"Destination addresses are included in networking packets."});
        const result=await verifyJobResearch(db,"job",{...dependencies,limits:{max_total_llm_calls:0},assess:async()=>{throw new Error("Budget bypass");}});
        assert.equal(result.metrics.total_llm_calls,0);assert.equal(result.gate.enoughEvidenceForScript,false);
        assert.equal(result.gate.humanReviewRequired,true);assert.equal(result.incomplete,true);
    }finally{db.close();}
});

test("classification reuse is bound to source snapshot, full policy and rules identity",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        const first=await verifyJobResearch(db,"job",dependencies);
        const second=await verifyJobResearch(db,"job",dependencies);
        assert.equal(first.metrics.source_classifications_reused,0);assert.equal(second.metrics.source_classifications_reused,1);
        assert.equal(second.metrics.source_classification_calls,0);
        const text=`Changed source. ${proposition}`;
        db.prepare("UPDATE research_sources SET content_text=?,content_sha256=? WHERE id='one'").run(text,createHash("sha256").update(text).digest("hex"));
        const third=await verifyJobResearch(db,"job",dependencies);
        assert.equal(third.metrics.source_classifications_reused,0);
        assert.equal(third.gate.enoughEvidenceForScript,false,"old extraction must not match changed content");
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_verification_runs WHERE status='completed'").get() as {n:number}).n,3);
    }finally{db.close();}
});

test("classification cache reuse retains hash-bound source update-date freshness",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic='Why a Thermos Keeps Drinks Hot and Cold' WHERE id='job'").run();
        const claim="The thermos flask vacuum reduces heat transfer through conduction and convection.";
        addSource(db,"colorado","https://physicslabs.colorado.edu/demos/thermos-set",{claim,evidence:claim,publisher:"University of Colorado Boulder",body:`Thermos demonstration. ${claim}`});
        const source=getFetchedResearchSource(db,"job","colorado")!;
        db.prepare("UPDATE research_sources SET metadata_json=? WHERE id='colorado'").run(JSON.stringify({source_update_date:{date:"2026-09-08",kind:"visible_label:last_updated",sourceContentSha256:source.content_sha256,sourceResponseSha256:"e".repeat(64)}}));
        const first=await verifyJobResearch(db,"job",dependencies);const second=await verifyJobResearch(db,"job",dependencies);
        assert.equal(second.metrics.source_classifications_reused,1);
        assert.ok(first.groups[0]?.factors.freshSourceIds.includes("colorado"));
        assert.ok(second.groups[0]?.factors.freshSourceIds.includes("colorado"),"cached classification must retain current hash-compatible update date");
        const classification=db.prepare("SELECT factors_json FROM research_source_classifications WHERE run_id=? AND source_id='colorado'").get(second.runId) as {factors_json:string};
        assert.deepEqual(JSON.parse(classification.factors_json).sourceUpdateDateProvenance,{kind:"visible_label:last_updated",sourceContentSha256:source.content_sha256,sourceResponseSha256:"e".repeat(64)});
    }finally{db.close();}
});

test("concurrent verification is blocked by application and database",async()=>{
    const db=database();try{
        insertRunning(db,"active",now().toISOString());
        await assert.rejects(verifyJobResearch(db,"job",dependencies),/already_running/);
        assert.throws(()=>insertRunning(db,"second",now().toISOString()),/UNIQUE/);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_verification_runs").get() as {n:number}).n,1);
    }finally{db.close();}
});

test("startup recovery preserves the abandoned run and completes a new run",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        const staleId="bb45a54e-42b9-4bdc-9bea-dc7f7c5e2a92";
        insertRunning(db,staleId,"2026-09-08T10:00:00Z");
        const result=await verifyJobResearch(db,"job",dependencies);
        const stale=db.prepare("SELECT status,error,finished_at FROM research_verification_runs WHERE id=?").get(staleId) as {status:string;error:string;finished_at:string};
        assert.equal(stale.status,"failed");assert.equal(stale.error,"verification_abandoned");assert.ok(stale.finished_at);
        assert.notEqual(result.runId,staleId);
        assert.match(JSON.stringify(db.prepare("SELECT payload_json FROM events WHERE type='research_verification_failed'").all()),/verification_abandoned/);
    }finally{db.close();}
});

for(const signal of ["SIGINT","SIGTERM"] as const) test(`${signal} fails active run and removes signal handlers`,async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one",{evidence:"Networking packets include destination addresses."});
        const listeners=process.listenerCount(signal);
        const pending=verifyJobResearch(db,"job",{...dependencies,assess:async()=>{
            queueMicrotask(()=>process.emit(signal));
            return new Promise<never>(()=>{});
        }});
        await assert.rejects(pending,/verification_interrupted/);
        const row=getLatestResearchVerification(db,"job") as {status:string;error:string;finished_at:string};
        assert.equal(row.status,"failed");assert.equal(row.error,"verification_interrupted");assert.ok(row.finished_at);
        assert.equal(process.listenerCount(signal),listeners);
        failVerificationRun(db,(getLatestResearchVerification(db,"job") as {id:string}).id,"verification_interrupted");
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='research_verification_failed'").get() as {n:number}).n,1);
    }finally{db.close();}
});

test("v8 to v9 migration preserves completed rows and adds snapshot/concurrency storage",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");await verifyJobResearch(db,"job",dependencies);
        db.exec(`DROP TRIGGER verification_snapshot_immutable; DROP INDEX idx_verification_one_running;
            ALTER TABLE research_verification_runs DROP COLUMN snapshot_json;
            ALTER TABLE research_verification_runs DROP COLUMN metrics_json;
            PRAGMA user_version=8; UPDATE harness_meta SET value='8' WHERE key='schema_version';`);
        const before=db.prepare("SELECT id,status,summary_json FROM research_verification_runs").all();
        initializeSchema(db);
        assert.equal(db.pragma("user_version",{simple:true}),14);
        assert.deepEqual(db.prepare("SELECT id,status,summary_json FROM research_verification_runs").all(),before);
        assert.deepEqual(db.pragma("foreign_key_check"),[]);
        insertRunning(db,"active",now().toISOString());
        assert.throws(()=>insertRunning(db,"other",now().toISOString()),/UNIQUE/);
    }finally{db.close();}
});

test("classification cache identity changes with policy, rules, content and metadata",()=>{
    const db=database();try{
        const source=addSource(db,"one","https://nist.gov/one");
        const policy=loadResearchVerificationPolicy();
        const key=verificationClassificationCacheKey(source,policy);
        assert.equal(key,verificationClassificationCacheKey({...source},{...policy}));
        assert.notEqual(key,verificationClassificationCacheKey(source,{...policy,version:"changed"}));
        assert.notEqual(key,verificationClassificationCacheKey(source,policy,"changed"));
        assert.notEqual(key,verificationClassificationCacheKey(source,policy,undefined,"changed"));
        assert.notEqual(key,verificationClassificationCacheKey({...source,content_sha256:"changed"},policy));
        assert.notEqual(key,verificationClassificationCacheKey({...source,publisher:"Different publisher"},policy));
        const changedPolicy=structuredClone(policy);
        changedPolicy.freshness_classes.changing.preferred_source_age={days:1};
        assert.notEqual(key,verificationClassificationCacheKey(source,changedPolicy),"same version with changed policy must also miss cache");
    }finally{db.close();}
});

test("obvious same-source same-evidence duplicates collapse without rewriting rows",()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        const source=getFetchedResearchSource(db,"job","one")!;
        const extraction=startResearchClaimExtraction(db,source,"duplicate-test");
        saveResearchClaims(db,"job","one",extraction,[
            {claim:proposition,evidence:proposition,importance:4,confidence:95},
            {claim:`The ${proposition.toLowerCase()}`,evidence:proposition,importance:4,confidence:95},
        ]);
        const claims=db.prepare("SELECT * FROM research_claims WHERE extraction_id=? ORDER BY rowid").all(extraction) as Parameters<typeof verificationRepresentatives>[0];
        assert.deepEqual(verificationRepresentatives(claims),[0,0]);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_claims WHERE extraction_id=?").get(extraction) as {n:number}).n,2);
    }finally{db.close();}
});

test("v8 migration failure rolls back schema and abandoned-run recovery",()=>{
    const db=database();try{
        db.exec(`DROP TRIGGER verification_snapshot_immutable; DROP INDEX idx_verification_one_running;
            ALTER TABLE research_verification_runs DROP COLUMN snapshot_json;
            ALTER TABLE research_verification_runs DROP COLUMN metrics_json;
            PRAGMA user_version=8; UPDATE harness_meta SET value='8' WHERE key='schema_version';`);
        insertRunning(db,"first",now().toISOString());insertRunning(db,"second",now().toISOString());
        db.exec(`CREATE TRIGGER simulate_migration_failure BEFORE UPDATE ON research_verification_runs
            BEGIN SELECT RAISE(ABORT,'Simulated migration failure'); END;`);
        assert.throws(()=>initializeSchema(db),/Simulated migration failure/);
        assert.equal(db.pragma("user_version",{simple:true}),8);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_verification_runs WHERE status='running'").get() as {n:number}).n,2);
        assert.ok(!(db.prepare("PRAGMA table_info(research_verification_runs)").all() as {name:string}[]).some(c=>c.name==="snapshot_json"));
        db.exec("DROP TRIGGER simulate_migration_failure");initializeSchema(db);
        assert.deepEqual(db.prepare("SELECT id,status,error FROM research_verification_runs ORDER BY rowid").all(),[
            {id:"first",status:"failed",error:"verification_abandoned"},{id:"second",status:"running",error:null},
        ]);
    }finally{db.close();}
});

const qrTopic="Why QR codes can still work when part of the code is damaged";
const qrClaim="QR codes use error correction to restore damaged data.";

test("source-attested inline footnote marker is normalized only for directness while raw evidence remains exact",async()=>{
    const raw="The QR Code error correction feature is implemented by adding a Reed-Solomon Code*to the original data.";
    const claim="The QR Code error correction feature is implemented by adding a Reed-Solomon Code to the original data.";
    const footnote="*Reed-Solomon Code is a mathematical error correction method used for music CDs.";
    const source=`${raw} ${footnote}`;
    assert.equal(matchesSourceEvidence(source,raw),true);
    const normalized=normalizeSourceAttestedFootnoteMarkers(source,raw);
    assert.equal(normalized.text,claim);
    assert.deepEqual(normalized.removedMarkers,[{marker:"*",offset:raw.indexOf("*"),reference:"Reed-Solomon Code",definitionOffset:source.indexOf(footnote)}]);

    const db=database();
    try {
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        addSource(db,"denso","https://www.qrcode.com/en/about/error_correction.html",{
            claim,evidence:raw,body:source,publisher:"DENSO WAVE",title:"QR Code Error Correction",
        });
        let assessmentCalls=0;
        const result=await verifyJobResearch(db,"job",{...dependencies,assess:async()=>{assessmentCalls++;return {directness:"partial" as const,reasoning:"Would reflect prior inconsistent model outcome."};}});
        assert.equal(assessmentCalls,0,"source-attested normalized exact wording should use the deterministic directness path");
        assert.equal(result.groups[0]!.status,"verified");
        assert.equal(result.groups[0]!.confidence,95);
        assert.deepEqual(result.groups[0]!.factors.directSourceIds,["denso"]);
        const persisted=db.prepare("SELECT c.evidence_text,cc.factors_json FROM research_claims c JOIN research_claim_classifications cc ON cc.claim_id=c.id").get() as {evidence_text:string;factors_json:string};
        assert.equal(persisted.evidence_text,raw,"the persisted source excerpt must not be rewritten");
        assert.deepEqual(JSON.parse(persisted.factors_json).evidenceNormalization,normalized);
        assert.equal(result.gate.enoughEvidenceForScript,true);
    } finally { db.close(); }
});

test("asterisks without a matching source footnote definition remain untouched",()=>{
    const ambiguousSource="The QR Code error correction feature uses Reed-Solomon Code*to the original data.";
    const ambiguous=normalizeSourceAttestedFootnoteMarkers(ambiguousSource,ambiguousSource);
    assert.equal(ambiguous.text,ambiguousSource);
    assert.deepEqual(ambiguous.removedMarkers,[]);
    const math="The ratio is 50*2 in this notation. *A separate footnote explains the figure.";
    assert.equal(normalizeSourceAttestedFootnoteMarkers(math,math).text,math);
    const unrelatedFootnote="The expression is A*B in this formula. *QR Code is a product name.";
    assert.equal(normalizeSourceAttestedFootnoteMarkers(unrelatedFootnote,unrelatedFootnote).text,unrelatedFootnote);
    const ambiguousMath="The expression is A*B in this formula. *A is separately defined.";
    assert.equal(normalizeSourceAttestedFootnoteMarkers(ambiguousMath,ambiguousMath).text,ambiguousMath);
});

test("evidence assessment contract is bounded to propositions asserted by the claim", async (t) => {
    let system = "";
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (url.endsWith("/v1/models")) return Response.json({ data: [{ id: "oddly-qwen3-4b" }] });
        const body = JSON.parse(String(init?.body)); system = body.messages[0].content;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ directness: "direct", reasoning: "The evidence states the claim with the same scope." }) } }] });
    });
    const result = await assessResearchEvidence({
        id: "claim", source_id: "source", job_id: "job", extraction_id: "extraction", source_sha256: "hash",
        claim_text: "QR codes have error correction capability to restore data if the code is dirty or damaged.",
        evidence_text: "QR Code has error correction capability to restore data if the code is dirty or damaged.", importance: 4, evidence_verified: 1,
    });
    assert.equal(result.directness, "direct");
    assert.match(system, /Judge only propositions actually asserted by claim_text/);
    assert.match(system, /Never require mechanisms, categories, examples, subtypes, thresholds/);
    assert.match(system, /Missing related information that is not asserted by the claim must not downgrade directness/);
    assert.match(system, /Use partial only when a proposition/);
    assert.match(system, /grammatical number\/agreement variations/);
    assert.match(CLAIM_BOUNDED_DIRECTNESS_INSTRUCTION, /Judge only propositions actually asserted by claim_text/);
    assert.equal(RESEARCH_VERIFICATION_PROMPT_VERSION, "research-verification-v5-source-attested-footnotes");
});

test("a genuinely partial quantitative claim remains unsupported when evidence omits its asserted bound", async () => {
    const db=database(); try {
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        addSource(db,"partial","https://www.qrcode.com/en/about/standards.html",{
            claim:"QR codes can restore up to 30% of damaged codewords.",
            evidence:"QR codes have error correction capability.",
            body:"QR Code error correction capability. QR codes have error correction capability.",
            importance:4,
        });
        const result=await verifyJobResearch(db,"job",{...dependencies,assess:async()=>({directness:"partial" as const,reasoning:"The evidence omits the asserted bound and damage scope."})});
        assert.equal(result.groups[0]!.status,"unverified");
        assert.equal(result.groups[0]!.factors.directSourceIds.length,0);
    } finally { db.close(); }
});
for (const [url,tier,kind] of [
    ["https://www.qrcode.com/en/about/error_correction.html","A","official_first_party"],
    ["https://www.denso-wave.com/en/technology/qr/","A","official_first_party"],
    ["https://en.wikipedia.org/wiki/QR_code","D","secondary_explainer"],
    ["https://reddit.com/r/qrcode","E","community"],
    ["https://unknown.example/qr",null,"unknown"],
    ["https://unknown.example/users/qr",null,"unknown"],
    ["https://unknown.example/community/qr",null,"unknown"],
    ["https://forum.unknown.example/qr",null,"unknown"],
    ["https://qrcode.com.attacker.test/qr",null,"unknown"],
    ["https://patents.google.com/patent/US1234567A/en",null,"patent_repository"],
] as const) test(`registry source authority: ${url}`,()=>{
    const db=database();try{
        const source=addSource(db,"one",url,{claim:qrClaim,body:`Active outage and cyberattack elsewhere. ${qrClaim}`});
        const result=classifyResearchSource(source,qrTopic);
        assert.equal(result.sourceTier,tier);assert.equal(result.authorityKind,kind);
        assert.equal(result.classificationStatus,tier===null?"needs_review":"classified");
        assert.equal(result.freshnessClass,"evergreen","unrelated page keywords must not own freshness");
        if(tier==="A")assert.equal(result.publisher,"DENSO WAVE");
        if(tier===null)assert.ok(result.confidence<80);
    }finally{db.close();}
});

test("old classification rules are not reused and historical classifications stay immutable",async()=>{
    const db=database();try{
        addSource(db,"one","https://qrcode.com/en/",{claim:qrClaim});
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        await verifyJobResearch(db,"job",dependencies);
        // Simulate a pre-upgrade database. Keep the current cache key deliberately:
        // the explicit rules-version predicate must independently reject this row.
        db.exec("DROP TRIGGER research_source_classifications_update_blocked");
        db.prepare("UPDATE research_source_classifications SET classification_rules_version=?, source_tier='E'")
            .run("source-classification-v2-scoped-authority");
        initializeSchema(db);
        const historical=db.prepare("SELECT * FROM research_source_classifications").get();
        const next=await verifyJobResearch(db,"job",dependencies);
        assert.equal(next.metrics.source_classifications_reused,0);
        assert.equal(next.sourceClassifications[0]!.sourceTier,"A");
        assert.deepEqual(db.prepare("SELECT * FROM research_source_classifications ORDER BY rowid LIMIT 1").get(),historical);
        assert.throws(()=>db.exec("UPDATE research_source_classifications SET source_tier='A'"),/append-only/);
        const reused=await verifyJobResearch(db,"job",dependencies);
        assert.equal(reused.metrics.source_classifications_reused,1);
        assert.equal(reused.sourceClassifications[0]!.sourceTier,"A");
    }finally{db.close();}
});

test("authority scope applies to topic and individual claim",async()=>{
    const db=database();try{
        const source=addSource(db,"one","https://www.qrcode.com/en/",{claim:qrClaim});
        assert.equal(classifyResearchSource(source,"What investments are profitable?").sourceTier,null);
        assert.equal(classifyResearchSource(source,"Are QR codes profitable investments?").sourceTier,null);
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups[0]!.status,"verified");assert.equal(result.gate.enoughEvidenceForScript,true);
        assert.equal(result.groups[0]!.factors.independentIds.length,1);
        const row=db.prepare("SELECT source_tier,publisher,classification_status,classification_rules_version FROM research_source_classifications").get();
        assert.deepEqual(row,{source_tier:"A",publisher:"DENSO WAVE",classification_status:"classified",classification_rules_version:SOURCE_CLASSIFICATION_RULES_VERSION});
        const sc=classifyResearchSource(source,qrTopic);
        const unrelated={claim_text:"QR codes are profitable investments.",importance:4} as VerificationClaim;
        assert.equal(classifyResearchClaim(unrelated,sc,loadResearchVerificationPolicy(),qrTopic).authorityScopeMatched,false);
    }finally{db.close();}
});

test("KEYENCE QR technical documentation receives only its reviewed Tier-B scope",()=>{
    const db=database();try{
        const source=addSource(db,"keyence","https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp",{
            claim:"Reed-Solomon code is applied to restore the data when a part of QR code is missing or damaged.",
            title:"KEYENCE QR technical documentation",
        });
        const topic="Why QR codes can still work when part of the code is damaged";
        const classification=classifyResearchSource(source,topic);
        assert.equal(classification.sourceTier,"B");
        assert.equal(classification.classificationStatus,"classified");
        assert.equal(classification.confidence,90);
        assert.equal(classification.factors.primaryScope,false);
        const claim=source && db.prepare("SELECT claim_text,importance,evidence_verified FROM research_claims WHERE source_id='keyence'").get() as VerificationClaim & {importance:number;evidence_verified:number};
        const scope=classifyResearchClaim(claim,classification,loadResearchVerificationPolicy(),topic);
        assert.equal(scope.authorityScopeMatched,true);
    }finally{db.close();}
});

test("targeted evidence arriving after a verifier snapshot invalidates it and is bound in one incremental pass",async()=>{
    const db=database();let targetedAssessmentCalls=0;
    try{
        addSource(db,"nist","https://www.nist.gov/networking",{claim:proposition,body:`NIST technical note. ${proposition}`});
        const first=await verifyJobResearch(db,"job",dependencies);
        assert.equal(first.gate.enoughEvidenceForScript,true);
        assert.equal(isResearchVerificationRunCurrent(db,"job",first.runId,now()),true);
        const sourceText=`MIT networking guide. ${proposition} Routers use those addresses to forward packets.`;
        const sourceHash=createHash("sha256").update(sourceText).digest("hex");
        db.prepare(`INSERT INTO research_sources(id,job_id,url,canonical_url,title,publisher,publication_date,content_text,content_sha256,status,fetched_at,metadata_json)
            VALUES('mit-target','job','https://mit.edu/research/networking','https://mit.edu/research/networking','Networking guide','MIT',NULL,?,?,'fetched','2026-09-08T10:00:00Z','{}')`)
            .run(sourceText,sourceHash);
        db.prepare(`INSERT INTO research_discovery_runs(id,job_id,status,config_json) VALUES('target-run','job','running','{}')`).run();
        const targetSource=getFetchedResearchSource(db,"job","mit-target")!;
        const extractionId=startResearchClaimExtraction(db,targetSource,"targeted-test");
        const groupId=first.groups[0]!.id;
        db.prepare(`INSERT INTO research_targeted_extractions(extraction_id,research_run_id,target_verification_run_id,target_group_id,target_claim_text,purpose,source_id,source_sha256,trigger_kind)
            VALUES(?,'target-run',?,?,?,?,?,?, 'existing_source')`).run(extractionId,first.runId,groupId,proposition,"falsification","mit-target",sourceHash);
        const evidenceStart=sourceText.indexOf(proposition),evidenceEnd=evidenceStart+proposition.length;
        db.prepare(`INSERT INTO research_targeted_evidence(id,extraction_id,kind,evidence_text,evidence_start,evidence_end,detail_kind)
            VALUES('target-evidence',?,'support',?,?,?,'direct_support')`).run(extractionId,proposition,evidenceStart,evidenceEnd);
        db.prepare(`INSERT INTO research_targeted_evidence(id,extraction_id,kind,evidence_text,evidence_start,evidence_end,detail_kind)
            VALUES('target-evidence-copy',?,'support',?,?,?,'direct_support')`).run(extractionId,proposition,evidenceStart,evidenceEnd);
        db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(extractionId);
        db.prepare("UPDATE research_discovery_runs SET status='completed',result_json='{}',finished_at=CURRENT_TIMESTAMP WHERE id='target-run'").run();
        assert.equal(isResearchVerificationRunCurrent(db,"job",first.runId,now()),false,"late evidence makes the old result stale");
        const second=await verifyJobResearch(db,"job",{...dependencies,assess:async()=>{targetedAssessmentCalls++;return {directness:"direct" as const,reasoning:"Anchored targeted excerpt directly entails the proposition."};}});
        assert.equal(targetedAssessmentCalls,2);
        assert.equal(second.metrics.work_estimate.targetedAssessmentCalls,2,"preflight estimate includes each separately anchored excerpt arriving after the earlier snapshot");
        assert.equal(second.metrics.work_estimate.assessmentCalls,2);
        assert.equal(second.gate.enoughEvidenceForScript,true);
        assert.equal(second.groups[0]!.factors.directSourceIds.includes("mit-target"),true);
        assert.equal(second.groups[0]!.supportingSourceIds.includes("mit-target"),true);
        assert.equal(new Set(second.groups[0]!.factors.independentIds).size,2,"two excerpts from MIT remain one origin alongside the original NIST source");
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_claim_group_sources WHERE run_id=? AND group_id=? AND source_id='mit-target' AND role='supporting'")
            .get(second.runId,second.groups[0]!.id) as {n:number}).n,1,"source relations are deduplicated by source identity");
        assert.equal(isResearchVerificationRunCurrent(db,"job",second.runId,now()),true);
        const persisted=JSON.parse((db.prepare("SELECT factors_json FROM research_claim_group_verifications WHERE run_id=? AND group_id=?").get(second.runId,second.groups[0]!.id) as {factors_json:string}).factors_json);
        assert.equal(persisted.targetedEvidenceBindings.length,2);
        assert.equal(persisted.targetedEvidenceBindings.every((binding:any)=>binding.accepted),true);
        assert.equal(persisted.targetedEvidenceBindings[0].targetGroupId,groupId);
        assert.equal(persisted.targetedEvidenceBindings[0].targetVerificationRunId,first.runId);
        assert.deepEqual(db.prepare("SELECT source_id,role FROM research_claim_group_sources WHERE run_id=? AND group_id=? AND source_id='mit-target'")
            .all(second.runId,second.groups[0]!.id),[{source_id:"mit-target",role:"supporting"}]);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_claims WHERE source_id='mit-target'").get() as {n:number}).n,0,"target evidence was not forged into a normal claim");
    }finally{db.close();}
});

test("targeted evidence with a mismatched extraction hash or target claim cannot enter a group binding",async()=>{
    const db=database();
    try{
        const firstSource=addSource(db,"nist","https://www.nist.gov/networking",{claim:proposition});
        const first=await verifyJobResearch(db,"job",dependencies);
        const text=`MIT networking guide. ${proposition}`;const sourceHash=createHash("sha256").update(text).digest("hex");
        db.prepare(`INSERT INTO research_sources(id,job_id,url,canonical_url,title,publisher,publication_date,content_text,content_sha256,status,fetched_at,metadata_json)
            VALUES('target-bad','job','https://mit.edu/research/bad','https://mit.edu/research/bad','Guide','MIT',NULL,?,?,'fetched','2026-09-08T10:00:00Z','{}')`).run(text,sourceHash);
        db.prepare("INSERT INTO research_discovery_runs(id,job_id,status,config_json,result_json) VALUES('target-run','job','running','{}','{}')").run();
        const source=getFetchedResearchSource(db,"job","target-bad")!,extraction=startResearchClaimExtraction(db,source,"target-binding-negative-test");
        const groupId=first.groups[0]!.id;
        const insertTarget=db.prepare(`INSERT INTO research_targeted_extractions(extraction_id,research_run_id,target_verification_run_id,target_group_id,target_claim_text,purpose,source_id,source_sha256,trigger_kind)
            VALUES(?,'target-run',?,?,?,?,?,?, 'existing_source')`);
        assert.throws(()=>insertTarget.run(extraction,first.runId,groupId,proposition,"falsification","target-bad","f".repeat(64)),/active research and extraction/,
            "the database guard rejects a targeted row whose source hash differs from its extraction");
        insertTarget.run(extraction,first.runId,groupId,"A different networking claim not present in the group.","falsification","target-bad",sourceHash);
        const start=text.indexOf(proposition),end=start+proposition.length;
        db.prepare(`INSERT INTO research_targeted_evidence(id,extraction_id,kind,evidence_text,evidence_start,evidence_end,detail_kind)
            VALUES('bad-hash-evidence',?,'support',?,?,?,'direct_support')`).run(extraction,proposition,start,end);
        db.prepare("UPDATE research_claim_extractions SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(extraction);
        db.prepare("UPDATE research_discovery_runs SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id='target-run'").run();
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups[0]!.factors.targetedEvidenceBindings.some((binding:any)=>binding.sourceId==="target-bad"),false,
            "target evidence scoped to another claim is excluded from this group");
        assert.equal(result.groups[0]!.supportingSourceIds.includes("target-bad"),false);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_claim_group_sources WHERE run_id=? AND source_id='target-bad'").get(result.runId) as {n:number}).n,0);
        assert.equal(firstSource.content_sha256,db.prepare("SELECT content_sha256 FROM research_sources WHERE id='nist'").pluck().get());
    }finally{db.close();}
});

test("KEYENCE authority scope excludes other paths, attacker hosts, and unrelated claims",()=>{
    const db=database();try{
        const topic="Why QR codes can still work when part of the code is damaged";
        const inScope=addSource(db,"in","https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp",{claim:qrClaim});
        const outOfScope={...inScope,id:"out",url:"https://www.keyence.com/ss/products/other/qr.jsp",canonical_url:"https://www.keyence.com/ss/products/other/qr.jsp"};
        const attacker={...inScope,id:"attacker",url:"https://www.keyence.com.attacker.example/ss/products/auto_id/codereader/basic_2d/qr.jsp",canonical_url:"https://www.keyence.com.attacker.example/ss/products/auto_id/codereader/basic_2d/qr.jsp"};
        assert.equal(classifyResearchSource(inScope,topic).sourceTier,"B");
        assert.equal(classifyResearchSource(outOfScope,topic).sourceTier,null);
        assert.equal(classifyResearchSource(attacker,topic).sourceTier,null);
        const scoped=classifyResearchSource(inScope,topic);
        const unrelated={claim_text:"KEYENCE expanded its sales organization.",importance:5} as VerificationClaim;
        assert.equal(classifyResearchClaim(unrelated,scoped,loadResearchVerificationPolicy(),topic).authorityScopeMatched,false);
    }finally{db.close();}
});

test("one scoped Tier-B KEYENCE source satisfies the ordinary evergreen evidence minimum",async()=>{
    const db=database();try{
        const topic="Why QR codes can still work when part of the code is damaged";
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(topic);
        addSource(db,"keyence","https://www.keyence.com/ss/products/auto_id/codereader/basic_2d/qr.jsp",{
            claim:"Reed-Solomon code is applied to restore the data when a part of QR code is missing or damaged.",
            importance:5,
        });
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.sourceClassifications[0]!.sourceTier,"B");
        assert.equal(result.sourceClassifications[0]!.confidence,90);
        assert.equal(result.groups.length,1);
        assert.equal(result.groups[0]!.status,"verified");
        assert.equal(result.groups[0]!.factors.minimumEvidence,true);
        assert.equal(result.groups[0]!.factors.independentRequired,false);
        assert.equal(result.groups[0]!.factors.independentIds.length,1);
        assert.equal(result.gate.enoughEvidenceForScript,true);
    }finally{db.close();}
});

test("freshness belongs to claim/topic and explicit current signals win",()=>{
    const db=database();try{
        const source=addSource(db,"one","https://en.wikipedia.org/wiki/QR_code",{claim:qrClaim,body:`A current outage affects a version launch. ${qrClaim}`});
        const sc=classifyResearchSource(source,qrTopic);
        const classify=(text:string,topic:string)=>classifyResearchClaim({claim_text:text,importance:4} as VerificationClaim,sc,loadResearchVerificationPolicy(),topic);
        assert.equal(classify(qrClaim,qrTopic).freshnessClass,"evergreen");
        assert.equal(classify("The software currently supports QR scanning.","Current software features").freshnessClass,"changing");
        assert.equal(classify("An active outage affects QR scanning.","Active outage").freshnessClass,"fast_moving");
        assert.equal(classify("Today's outage was just announced.","Active outage").freshnessClass,"breaking");
    }finally{db.close();}
});

test("stored publication dates require an explicit source label and keep provenance; unrelated referenced dates stay undated",()=>{
    const smText=`${"Airplane windows use a vent hole to equalize pressure. ".repeat(18)}Posted on December 2, 2016 at 2:08 pm Categories: Structures & Materials`;
    const smHash=createHash("sha256").update(smText).digest("hex");
    const sm=classifyResearchSource({id:"smithsonian-stored",job_id:"job",url:"https://howthingsfly.si.edu/ask-an-explainer/why-dont-windows-planes-shatter-due-pressure-difference-inside-and-outside-cabin",canonical_url:null,title:"How Things Fly",publisher:null,publication_date:null,content_text:smText,content_sha256:smHash,fetched_at:"2026-11-05T12:00:00Z",metadata_json:"{}"},"Why Airplane Windows Have a Tiny Hole");
    assert.equal(sm.publicationDate,"2016-12-02");
    assert.deepEqual(sm.factors.publicationDateProvenance,{kind:"stored_body:dated_categories_footer",sourceContentSha256:smHash});
    const claim=classifyResearchClaim({id:"c",job_id:"job",source_id:sm.sourceId,extraction_id:"e",source_sha256:smHash,claim_text:"The vent hole equalizes pressure between the panes.",evidence_text:"vent hole to equalize pressure",importance:5,evidence_verified:1},sm,loadResearchVerificationPolicy(),"Why Airplane Windows Have a Tiny Hole");
    assert.equal(claim.freshnessClass,"slowly_changing");
    assert.equal(sourceIsFresh(sm,claim.freshnessClass,new Date("2026-11-06T00:00:00Z"),loadResearchVerificationPolicy()),false,"the captured date is authentic but outside the source-age window");
    const airText="The European Union Aviation Safety Agency published a Safety Information Bulletin related to this subject in March 2024.";
    const airHash=createHash("sha256").update(airText).digest("hex");
    const air=classifyResearchSource({id:"airbus-undated",job_id:"job",url:"https://safetyfirst.airbus.com/under-the-spotlights/?airbus-iframe=true&airbus-post=2055",canonical_url:null,title:null,publisher:null,publication_date:null,content_text:airText,content_sha256:airHash,fetched_at:"2026-11-05T12:00:00Z",metadata_json:"{}"},"Why Airplane Windows Have a Tiny Hole");
    assert.equal(air.publicationDate,null,"a referenced bulletin date is not the Airbus article publication date");
    assert.equal(sourceIsFresh(air,"slowly_changing",new Date("2026-11-06T00:00:00Z"),loadResearchVerificationPolicy()),false);
});

test("patent provenance is parsed without promoting a repository into factual authority",async()=>{
    const db=database();try{
        const source=addSource(db,"one","https://patents.google.com/patent/US1234567A/en",{
            claim:qrClaim,body:`Publication number\nUS1234567A\nAuthority\nUS\nApplicant\nExample Applicant\nOriginal Assignee\nExample Assignee\n${qrClaim}`,
        });
        db.prepare("UPDATE jobs SET topic=?").run(qrTopic);
        const result=await verifyJobResearch(db,"job",dependencies);
        const classification=result.sourceClassifications[0]!;
        assert.equal(classification.authorityKind,"patent_repository");assert.equal(classification.sourceTier,null);
        assert.deepEqual(classification.factors.documentProvenance,{publicationNumber:"US1234567A",jurisdiction:"US",applicant:"Example Applicant",
            assignee:"Example Assignee",documentType:"patent_publication",provenanceEstablished:true});
        assert.equal(result.gate.enoughEvidenceForScript,false);
        const row=db.prepare("SELECT authority_kind,classification_status,source_tier,factors_json FROM research_source_classifications").get() as {authority_kind:string;classification_status:string;source_tier:null;factors_json:string};
        assert.equal(row.authority_kind,"patent_repository");assert.equal(row.classification_status,"needs_review");assert.equal(row.source_tier,null);
        assert.deepEqual(JSON.parse(row.factors_json).documentProvenance,classification.factors.documentProvenance);
        assert.equal(classifyResearchSource({...source,content_text:qrClaim},qrTopic).factors.documentProvenance?.provenanceEstablished,false);
    }finally{db.close();}
});

test("registry validation and registry/topic changes invalidate classification cache",()=>{
    const db=database();try{
        const source=addSource(db,"one","https://qrcode.com/en/",{claim:qrClaim});
        const registry=loadAuthorityRegistry(),policy=loadResearchVerificationPolicy();
        const key=verificationClassificationCacheKey(source,policy,undefined,undefined,qrTopic,registry);
        assert.notEqual(key,verificationClassificationCacheKey(source,policy,undefined,"source-classification-v1",qrTopic,registry));
        assert.notEqual(key,verificationClassificationCacheKey(source,policy,undefined,undefined,"Unrelated topic",registry));
        const changed=structuredClone(registry);changed.domains["qrcode.com"]!.topic_terms=["different scope"];
        assert.notEqual(key,verificationClassificationCacheKey(source,policy,undefined,undefined,qrTopic,changed));
        assert.equal(AuthorityRegistrySchema.safeParse({version:"1",domains:{"qrcode.com.attacker.test/path":registry.domains["qrcode.com"]}}).success,false);
        assert.equal(AuthorityRegistrySchema.safeParse({version:"1",domains:{"unknown.example":{authority_kind:"patent_repository",tier:"A",applies_to:["Patents"]}}}).success,false);
    }finally{db.close();}
});


for (const [host,tier] of [["qrcode.com","A"],["mit.edu","B"]] as const)
    test(`standalone Tier ${tier} evergreen evidence verifies without comparisons`,async()=>{
        const db=database();try{
            db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
            addSource(db,"one",`https://${host}/qr`,{claim:qrClaim});
            const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>{throw new Error("Standalone comparison");}});
            assert.equal(result.groups[0]!.status,"verified");
            assert.ok(result.groups[0]!.confidence>=80);
            assert.equal(result.groups[0]!.factors.semanticComparisonRequired,false);
            assert.equal(result.metrics.grouping_llm_calls,0);
            assert.equal(result.gate.enoughEvidenceForScript,true);
            assert.deepEqual(result.gate.gateBlockers,[]);
        }finally{db.close();}
    });

test("compatible merge ambiguity leaves independent factual verification intact",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        addSource(db,"one","https://qrcode.com/qr",{claim:qrClaim});
        addSource(db,"two","https://mit.edu/qr",{claim:"QR codes restore damaged data using redundant symbols."});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>({...relation("uncertain"),potentialContradiction:false})});
        assert.equal(result.groups.length,2);
        for(const group of result.groups){
            assert.equal(group.status,"verified");assert.ok(group.confidence>=80);
            assert.equal(group.factors.groupingUncertain,true);
            assert.equal(group.factors.factualVerificationUncertain,false);
        }
        assert.equal(result.metrics.grouping_llm_calls,1);
        assert.equal(result.metrics.contradiction_llm_calls,0);
        assert.equal(result.gate.enoughEvidenceForScript,true);
    }finally{db.close();}
});

for (const proposal of [undefined,false] as const)
    test(`possible polarity conflict blocks despite compatibility proposal ${proposal}`,async()=>{
        const db=database();try{
            db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
            addSource(db,"one","https://qrcode.com/qr",{claim:qrClaim});
            addSource(db,"two","https://mit.edu/qr",{claim:"QR codes cannot restore damaged data using error correction."});
            const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>({...relation("uncertain"),...(proposal===undefined?{}:{potentialContradiction:proposal})})});
            for(const group of result.groups){
                assert.equal(group.status,"unverified");
                assert.equal(group.factors.unresolvedPotentialContradiction,true);
                assert.equal(group.factors.semanticComparisonRequired,true);
                assert.equal(group.factors.semanticComparisonResolved,false);
                assert.ok(result.gate.gateBlockers.includes(`unresolved_material_contradiction:${group.id}`));
            }
            assert.equal(result.gate.enoughEvidenceForScript,false);
        }finally{db.close();}
    });

test("required independence is not bypassed by standalone verification",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/routing",{claim:"Basic networking protocol safety depends on routing.",date:now().toISOString()});
        const result=await verifyJobResearch(db,"job",dependencies);
        assert.equal(result.groups[0]!.factors.independentRequired,true);
        assert.equal(result.groups[0]!.factors.corroborationPassed,false);
        assert.equal(result.groups[0]!.status,"unverified");
    }finally{db.close();}
});

test("stale current core group reports its exact blockers",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/routing",{claim:"Basic networking software currently supports routing.",date:"2020-01-01"});
        const result=await verifyJobResearch(db,"job",dependencies), id=result.groups[0]!.id;
        assert.deepEqual(result.gate.coreGroupIds,[id]);
        assert.ok(result.gate.gateBlockers.includes(`core_group_unverified:${id}`));
        assert.ok(result.gate.gateBlockers.includes(`core_group_stale:${id}`));
        assert.equal(result.gate.freshnessRequirementsSatisfied,false);
        assert.equal(result.gate.enoughEvidenceForScript,false);
    }finally{db.close();}
});

test("stale weak incidental group is removable and core selection is persisted and reproducible",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/routing");
        addSource(db,"two","https://unknown.example/software",{claim:"Current software offers a colorful toolbar.",date:"2020-01-01",importance:1});
        const first=await verifyJobResearch(db,"job",dependencies);
        const core=first.groups.find(g=>g.supportingSourceIds.includes("one"))!;
        const incidental=first.groups.find(g=>g.supportingSourceIds.includes("two"))!;
        assert.equal(incidental.status,"unverified");assert.ok(incidental.confidence<80);
        assert.equal(incidental.factors.freshnessPassed,false);
        assert.deepEqual(first.gate.coreGroupIds,[core.id]);
        assert.deepEqual(first.gate.nonCoreGroupIds,[incidental.id]);
        assert.equal(first.gate.coreClaimsVerified,true);
        assert.equal(first.gate.freshnessRequirementsSatisfied,true);
        assert.equal(first.gate.lowConfidenceCoreClaims,false);
        assert.equal(first.gate.enoughEvidenceForScript,true);
        assert.deepEqual(first.gate.gateBlockers,[]);
        const row=db.prepare("SELECT factors_json FROM research_claim_group_verifications WHERE run_id=? AND group_id=?").get(first.runId,core.id) as {factors_json:string};
        assert.deepEqual(JSON.parse(row.factors_json).coreReasons,first.gate.coreGroupReasons[core.id]);
        const summary=JSON.parse((getLatestResearchVerification(db,"job") as {summary_json:string}).summary_json);
        assert.deepEqual(summary.coreGroupIds,first.gate.coreGroupIds);
        const second=await verifyJobResearch(db,"job",dependencies);
        assert.deepEqual(second.gate.coreGroupIds,first.gate.coreGroupIds);
        assert.deepEqual(second.gate.coreGroupReasons,first.gate.coreGroupReasons);
    }finally{db.close();}
});

test("material conflict in non-core evidence still requires human review",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/routing");
        addSource(db,"two","https://mit.edu/other",{claim:"A software toolbar includes buttons.",importance:4});
        addSource(db,"three","https://nature.com/other",{claim:"A software toolbar never includes buttons.",importance:4});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("contradicts")});
        assert.equal(result.gate.coreClaimsVerified,true);
        assert.equal(result.gate.nonCoreGroupIds.length,2);
        assert.equal(result.gate.humanReviewRequired,true);
        assert.equal(result.gate.materialContradictionsUnresolved,true);
        assert.equal(result.gate.enoughEvidenceForScript,false);
        for(const id of result.gate.nonCoreGroupIds) assert.ok(result.gate.gateBlockers.includes(`unresolved_material_contradiction:${id}`));
    }finally{db.close();}
});


test("grouping uncertainty without opposing evidence creates no contradiction or review requirement",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://mit.edu/two",{claim:"Basic networking packets carry routing information."});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("uncertain")});
        assert.ok(result.groups.every(g=>g.status==="verified" && !g.factors.unresolvedPotentialContradiction &&
            !g.factors.semanticComparisonRequired && !g.factors.humanReviewRequired));
        assert.equal(result.gate.enoughEvidenceForScript,true);
        assert.equal(result.gate.materialContradictionsUnresolved,false);
        assert.deepEqual(result.gate.gateBlockers,[]);
        assert.deepEqual(db.prepare("SELECT id FROM research_contradictions WHERE run_id=?").all(result.runId),[]);
    }finally{db.close();}
});

test("incidental assessment budget exhaustion does not invalidate completed core verification",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://unknown.example/two",{claim:"A toolbar is colorful.",evidence:"The toolbar uses many colors.",importance:1});
        const result=await verifyJobResearch(db,"job",{...dependencies,limits:{max_total_llm_calls:0}});
        assert.equal(result.incomplete,true);
        assert.equal(result.gate.coreClaimsVerified,true);
        assert.equal(result.gate.enoughEvidenceForScript,true);
        assert.deepEqual(result.gate.gateBlockers,[]);
    }finally{db.close();}
});

test("required assessment budget exhaustion reports a gate blocker",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one",{evidence:"Destination addresses are included in basic networking packets."});
        const result=await verifyJobResearch(db,"job",{...dependencies,limits:{max_total_llm_calls:0}});
        assert.ok(result.gate.gateBlockers.includes("verification_budget_exhausted"));
        assert.ok(result.gate.gateBlockers.includes(`core_group_unverified:${result.groups[0]!.id}`));
    }finally{db.close();}
});

test("low-impact incidental disagreement stays disputed but is removable from the publication gate",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://mit.edu/two",{claim:"A toolbar includes buttons.",importance:1});
        addSource(db,"three","https://nature.com/three",{claim:"A toolbar never includes buttons.",importance:1});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("contradicts")});
        assert.equal(result.groups.filter(g=>g.status==="disputed").length,2);
        assert.equal(result.gate.materialContradictionsUnresolved,false);
        assert.equal(result.gate.enoughEvidenceForScript,true);
    }finally{db.close();}
});


for (const host of ["qrcode.com","mit.edu"])
    test(`standalone ${host} verification survives production-style merge ambiguity`,async()=>{
        const db=database();try{
            db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
            addSource(db,"one",`https://${host}/qr`,{claim:qrClaim});
            addSource(db,"two","https://unknown.example/qr",{claim:"QR code readers use multiple copies of the header.",importance:1});
            const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>({...relation("uncertain"),confidence:0})});
            const group=result.groups.find(g=>g.supportingSourceIds.includes("one"))!;
            assert.equal(group.status,"verified");assert.ok(group.confidence>=80);
            assert.equal(group.factors.groupingUncertain,true);
            assert.equal(group.factors.semanticComparisonRequired,false);
            assert.equal(group.factors.factualVerificationUncertain,false);
            assert.deepEqual(group.factors.contradictionRecordIds,[]);
            assert.equal(result.gate.humanReviewRequired,false);
            assert.equal(result.gate.enoughEvidenceForScript,true);
            assert.equal(result.gate.materialContradictionsUnresolved,false);
            const rows=db.prepare("SELECT factors_json,reasoning,verification_status FROM research_claim_group_verifications WHERE run_id=?").all(result.runId) as {factors_json:string;reasoning:string;verification_status:string}[];
            for(const row of rows){
                const factors=JSON.parse(row.factors_json);
                assert.equal(factors.contradiction,false);
                assert.equal(factors.unresolvedMaterialPotentialContradiction,false);
                assert.match(row.reasoning,/No detected contradiction or admitted contradiction candidate/);
            }
        }finally{db.close();}
    });

test("explicit opposing candidate is persisted before it can block the gate",async()=>{
    const db=database();try{
        const first="Basic networking packets carry destination addresses.";
        const second="Basic networking packets discard destination addresses.";
        addSource(db,"one","https://nist.gov/one",{claim:first});
        addSource(db,"two","https://mit.edu/two",{claim:second});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async(a,b)=>({...relation("uncertain"),
            potentialContradiction:true,conflictEvidenceFirst:a.claim_text,conflictEvidenceSecond:b.claim_text})});
        const records=db.prepare("SELECT id,disagreement,severity FROM research_contradictions WHERE run_id=? AND resolution_status='unresolved'").all(result.runId) as {id:string;disagreement:string;severity:string}[];
        assert.equal(records.length,1);assert.equal(records[0]!.severity,"material");
        assert.match(records[0]!.disagreement,/Potential contradiction candidate/);
        for(const g of result.groups){
            assert.equal(g.status,"unverified");
            assert.equal(g.factors.semanticComparisonRequired,true);
            assert.equal(g.factors.unresolvedPotentialContradiction,true);
            assert.deepEqual(g.factors.contradictionRecordIds,[records[0]!.id]);
            assert.match(g.reasoning,/Explicit opposing-claim candidate recorded/);
            assert.doesNotMatch(g.reasoning,/No detected contradiction/);
            assert.ok(result.gate.gateBlockers.includes(`unresolved_material_contradiction:${g.id}`));
        }
        assert.equal(result.gate.materialContradictionsUnresolved,true);
    }finally{db.close();}
});

test("an unsupported potential-conflict flag alone is only grouping ambiguity",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://mit.edu/two",{claim:"Basic networking packets carry routing information."});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>({...relation("uncertain"),potentialContradiction:true})});
        assert.equal(result.gate.enoughEvidenceForScript,true);
        assert.equal(result.gate.materialContradictionsUnresolved,false);
        assert.ok(result.groups.every(g=>!g.factors.semanticComparisonRequired));
    }finally{db.close();}
});

test("historical contradictions and opposing sources cannot leak into a new run",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://mit.edu/two",{claim:"Basic networking packets carry routing information."});
        const first=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("contradicts")});
        assert.equal(first.gate.materialContradictionsUnresolved,true);
        const tables=["research_contradictions","research_claim_relations","research_claim_group_members","research_claim_group_sources"];
        const history=tables.map(table=>db.prepare(`SELECT * FROM ${table} WHERE run_id=?`).all(first.runId));
        const second=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>({...relation("uncertain"),confidence:0})});
        assert.equal(second.gate.materialContradictionsUnresolved,false);
        assert.equal(second.gate.enoughEvidenceForScript,true);
        assert.deepEqual(db.prepare("SELECT id FROM research_contradictions WHERE run_id=?").all(second.runId),[]);
        assert.deepEqual(db.prepare("SELECT source_id FROM research_claim_group_sources WHERE run_id=? AND role='contradicting'").all(second.runId),[]);
        for(const g of second.groups){assert.equal(g.supportingSourceIds.length,1);assert.deepEqual(g.contradictingSourceIds,[]);}
        tables.forEach((table,i)=>assert.deepEqual(db.prepare(`SELECT * FROM ${table} WHERE run_id=?`).all(first.runId),history[i]));
    }finally{db.close();}
});

test("historical merged membership cannot choose the canonical identity of a current split group",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://mit.edu/two",{claim:"Basic networking packets contain destination addresses."});
        const first=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("equivalent")});
        assert.equal(first.groups.length,1);assert.equal(first.groups[0]!.memberClaimIds.length,2);
        const second=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("unrelated")});
        assert.equal(second.groups.length,2);
        for(const g of second.groups){
            assert.equal(g.memberClaimIds.length,1);assert.equal(g.supportingSourceIds.length,1);
            assert.equal(g.id,`claim-group:${createHash("sha256").update(`job:${g.canonical.toLowerCase().replace(/\.$/,"")}`).digest("hex")}`);
            assert.equal((db.prepare("SELECT count(*) AS n FROM research_claim_group_members WHERE run_id=? AND group_id=?").get(second.runId,g.id) as {n:number}).n,1);
        }
        assert.equal((db.prepare("SELECT count(*) AS n FROM research_claim_group_members WHERE run_id=?").get(first.runId) as {n:number}).n,2);
    }finally{db.close();}
});


test("quantities in a different proposition do not synthesize a contradiction candidate",async()=>{
    const db=database();try{
        db.prepare("UPDATE jobs SET topic=? WHERE id='job'").run(qrTopic);
        addSource(db,"one","https://qrcode.com/qr",{claim:qrClaim});
        addSource(db,"two","https://mit.edu/qr",{claim:"QR codes have 4 error correction levels.",importance:1});
        const result=await verifyJobResearch(db,"job",{...dependencies,compare:async()=>({...relation("uncertain"),confidence:0})});
        const core=result.groups.find(g=>g.supportingSourceIds.includes("one"))!;
        assert.equal(core.status,"verified");
        assert.equal(core.factors.unresolvedPotentialContradiction,false);
        assert.equal(result.gate.materialContradictionsUnresolved,false);
        assert.equal(result.gate.enoughEvidenceForScript,true);
    }finally{db.close();}
});

test("contradiction persistence invariant prevents a gate with missing conflict records",async()=>{
    const db=database();try{
        addSource(db,"one","https://nist.gov/one");
        addSource(db,"two","https://mit.edu/two",{claim:"Basic networking packets never carry destination addresses."});
        // Simulate an unexpected persistence defect, without modifying audit history.
        db.exec("CREATE TRIGGER test_drop_conflict BEFORE INSERT ON research_contradictions BEGIN SELECT RAISE(IGNORE); END;");
        await assert.rejects(verifyJobResearch(db,"job",{...dependencies,compare:async()=>relation("contradicts")}),/verification_contradiction_invariant_failed/);
        const run=getLatestResearchVerification(db,"job") as {id:string;status:string;summary_json:string|null};
        assert.equal(run.status,"failed");assert.equal(run.summary_json,null);
        assert.deepEqual(db.prepare("SELECT group_id FROM research_claim_group_verifications WHERE run_id=?").all(run.id),[]);
    }finally{db.close();}
});

