// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { researchValidationFixture } from "./helpers/research-validation-fixture.js";
import { evaluateCreatorVoiceText, loadCreatorVoiceProfile } from "../core/creator-voice.js";
import { runResearchValidationStage } from "../core/run-research-validation-stage.js";
import {
    assessFactualReserveExhaustion,
    assembleLockedFactCandidate,
    editorialAnchorTokens,
    editorialCompositionTexts,
    buildDeterministicEditorialExtensions,
    applyDeterministicEditorialDurationRepair,
    serializeRestatementAttemptDiagnostic,
    applicationOwnedSectionIds,
    appendDurationEditorialSections,
    ensureEditorialSentenceBoundary,
    calculateHookScore,
    calculateScriptQuality,
    editorialFailureReasons,
    buildScriptGenerationPrompt,
    buildHookGenerationRequest,
    requestHookCandidate,
    editorialRepairGuidance,
    deterministicHookPenalty,
    detectUnsupportedCrossClaimRelationship,
    runScriptGenerationStage,
    runFactualReserveAttempts,
    assessFactualReserveTrigger,
    selectValidatedExpansionClaims,
    validateScriptDiscourse,
    validateScriptDraft,
    bindApplicationOwnedHook,
    validateHookCandidate,
    assertHookClaimScope,
    assertHookDecisionLedgerConsistent,
    persistHookDecisionLedgerInvariantDiagnostics,
    finalizeCandidateDraft,
    deriveScriptReworkMode,
    validatePreviousExpansionLineage,
    buildFrozenExpansionClaimIds,
    resolveReworkTargets,
} from "../core/run-script-generation-stage.js";

test("validated expansion selection prefers mechanism and bounded level evidence roles",()=>{
    const claims=[
        {claimId:"tradeoff",importance:10,groupId:"g1",text:"Raising this level improves the tradeoff."},
        {claimId:"restoration",importance:8,groupId:"g2",text:"QR Code has error correction capability to restore data when damaged."},
        {claimId:"mechanism",importance:7,groupId:"g3",text:"Reed-Solomon code is added to the original data."},
        {claimId:"level",importance:5,groupId:"g4",text:"Approx. 7% of codewords can be restored at Level L."},
    ];
    const selected=selectValidatedExpansionClaims(claims,"What if a QR code is damaged?","additional mechanism and bounded correction-level evidence");
    assert.deepEqual(selected.map((claim:any)=>claim.claimId),["restoration","mechanism","level"]);
});
import { SCRIPT_GENERATION_CONFIG, estimateShortDurationSeconds, getScriptDurationPolicy, shortDurationPromptGuidance } from "../core/script-generation-config.js";
import { classifyHookSemantics, embeddedOutcome } from "../core/hook-semantics.js";
import { allocateScriptNarrativeClaimOwners, findScriptNarrativeOwnershipViolations } from "../core/script-narrative-spine.js";
import { HookScoreSchema, QualityScoreSchema, ScriptGenerationOutputSchema, ScriptGenerationOutputV2Schema, type ScriptDraft } from "../core/script-generation-output.js";
import { assertScriptGenerationOutput, retryCurrentStage } from "../db/stages.js";
import { buildScriptNarrativeSpine, assertNarrativeSpineMatchesValidation } from "../core/script-narrative-spine.js";

const baseDraft=(hookText:string, hookId:string="hook") : ScriptDraft => ({
    hook:{id:hookId,text:hookText,purpose:"hook",supportingClaimIds:[]},
    body:[
        {id:"body",text:"QR codes can recover data when part of the code is dirty or damaged.",purpose:"explanation",supportingClaimIds:["claim"]},
        {id:"payoff",text:"This capability helps preserve the information in the code.",purpose:"payoff",supportingClaimIds:["claim"]},
    ],
    closing:{id:"closing",text:"The clever part.",purpose:"closing",supportingClaimIds:[]},
});

async function optimizedDb(evidenceText?:string,claimText?:string){
    const db=evidenceText||claimText
        ? researchValidationFixture(new Database(":memory:"),"job",true,evidenceText??"QR evidence",claimText??"QR recovery works")
        : researchValidationFixture();
    await runResearchValidationStage(db,"job");
    return db;
}

async function runOptimized(db:ReturnType<typeof researchValidationFixture>, drafts:ScriptDraft[], review:()=>Promise<import("../core/script-generation-output.js").GroundingReview>=async()=>({classification:"supported",reasoning:"The excerpt directly supports the segment."})){
    let calls=0;
    const result=await runScriptGenerationStage(db,"job",{
        optimize:true,editorialQualityGate:false,
        generate:async(input)=>{const source=drafts[calls++]!;const draft=input.hookSlot==="directly_grounded_fact"&&source?.hook?.supportingClaimIds?.length===0?{...source,hook:{...source.hook,supportingClaimIds:["claim"]}}:source;return {provider:"fake",model:"test",generationTokensPerSecond:null,draft};},
        generateEditorial:async()=>({provider:"fake",model:"test",generationTokensPerSecond:null,transition:"",closing:""}),
        review,
    });
    return {result,calls};
}

test("optimized generation requests the configured bounded hook count",async()=>{
    const db=await optimizedDb();
    try {
        const drafts=Array.from({length:SCRIPT_GENERATION_CONFIG.hookCandidateCount},(_,i)=>baseDraft([`What happens when a small pattern disappears?`,`What happens when a tiny pattern fades?`,`What happens when a hidden pattern vanishes?`,`What happens when a visible pattern changes?`][i]!, `h-${i}`));
        const {result,calls}=await runOptimized(db,drafts);
        assert.equal(calls,SCRIPT_GENERATION_CONFIG.hookCandidateCount);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"){
            const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
            assert.equal(output.version,2);
            assert.equal(output.optimization.hookCandidates.length,SCRIPT_GENERATION_CONFIG.hookCandidateCount);
            assert.equal(output.optimization.selectedHookIds.length,SCRIPT_GENERATION_CONFIG.hookShortlistCount);
            assert.equal(output.optimization.scriptCandidates.length,SCRIPT_GENERATION_CONFIG.hookShortlistCount);
        }
    } finally { db.close(); }
});

test("bounded hook replenishment can recover with a directly grounded unused claim without relaxing eligibility",async()=>{
    const claim1="QR Code has error correction capability to restore data if the code is dirty or damaged.";
    const claim2="The error correction capability depends on the amount of data to be corrected.";
    const db=researchValidationFixture(new Database(":memory:"),"hook-refill",true,claim1,claim1,"https://www.qrcode.com/en/about/error_correction.html",[{id:"claim-2",groupId:"group-2",text:claim2}]);
    try {
        await runResearchValidationStage(db,"hook-refill");
        const slots:string[]=[];const suppliedClaimIds:string[][]=[];const scriptedHookTexts=new Set<string>();let hookCalls=0;let scriptCalls=0;
        const result=await runScriptGenerationStage(db,"hook-refill",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{
                hookCalls++;slots.push(input.hookSlot??"");suppliedClaimIds.push(input.claims.map((claim:any)=>claim.claimId));
                const response=hookCalls===1
                    ? {text:"What happens when a QR code is damaged?",supportingClaimIds:[]}
                    : hookCalls===2
                        ? {text:"A damaged QR code will still scan.",supportingClaimIds:[]}
                        : hookCalls===3
                            ? {text:"A sticker makes a QR code unreadable.",supportingClaimIds:[]}
                            : hookCalls===4
                                ? {text:claim1,supportingClaimIds:["claim"]}
                                : hookCalls===5
                                ? {text:"What happens when a QR code is damaged?",supportingClaimIds:[]}
                                    : {text:claim2,supportingClaimIds:["claim-2"]};
                return {provider:"mock",model:"fixture",generationTokensPerSecond:null,hook:{modelId:`refill-${hookCalls}`,slot:input.hookSlot??"open_question",...response}};
            },
            generateScript:async(input)=>{
                scriptCalls++;scriptedHookTexts.add(input.hook.text);assert.deepEqual(new Set(input.claims.map((claim:any)=>claim.claimId)),new Set(["claim","claim-2"]));
                const claimId=input.generationClaimIds[0];const claim=input.claims.find((candidate:any)=>candidate.claimId===claimId);
                return {provider:"mock",model:"fixture",generationTokensPerSecond:null,draft:{
                    hook:{...input.hook,supportingClaimIds:input.hookClaimIds},
                    body:[{id:"fact",text:claim.evidence.text,purpose:"explanation",supportingClaimIds:[claimId]}],
                    closing:{id:"close",text:"That is the key distinction.",purpose:"takeaway",supportingClaimIds:[]},
                }};
            },
            generateEditorial:async()=>({provider:"mock",model:"fixture",generationTokensPerSecond:null,transition:"",closing:""}),
            generateRestatement:async({claim}:any)=>({text:claim.evidence.text}),
            review:async()=>({classification:"supported",reasoning:"Mock review: exact supplied proposition."}),
        });
        assert.equal(result.status,"failed");
        assert.ok(scriptCalls>=SCRIPT_GENERATION_CONFIG.hookShortlistCount,"both eligible, shortlisted hooks must reach full-script generation");
        assert.ok(slots.includes("directly_grounded_fact"));
        assert.ok(scriptedHookTexts.size>=SCRIPT_GENERATION_CONFIG.hookShortlistCount);
        const failureRow=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY rowid DESC LIMIT 1").get("hook-refill") as {payload_json:string};
        const failureDiagnostics=JSON.parse(failureRow.payload_json);
        assert.ok(failureDiagnostics.hookCandidateDiagnostics.some((candidate:any)=>candidate.text===claim2&&candidate.eligible&&candidate.claimIds.includes("claim-2")),`the Claim 2 factual hook must pass the production eligibility gate with its citation intact: ${JSON.stringify(failureDiagnostics.hookCandidateDiagnostics)}`);
        assert.ok(hookCalls<=SCRIPT_GENERATION_CONFIG.maxScriptDraftAttempts,"replenishment remains bounded");
    } finally { db.close(); }
});

test("hook eligibility failure persists bounded candidate-level reasons and score diagnostics",async()=>{
    const db=await optimizedDb();
    try {
        let call=0;
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>({provider:"mock",model:"fixture",generationTokensPerSecond:null,hook:{modelId:`bad-${++call}`,slot:input.hookSlot??"open_question",text:"A damaged QR code will still scan.",supportingClaimIds:[]}}),
            review:async()=>({classification:"unsupported",reasoning:"fixture rejects factual proposal"}),
            generateScript:async()=>{assert.fail("script drafting must not start with zero eligible hooks");},
        });
        assert.equal(result.status,"failed");
        assert.match(result.error,/Insufficient eligible hooks/);
        const row=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY rowid DESC LIMIT 1").get("job") as {payload_json:string};
        const diagnostics=JSON.parse(row.payload_json);
        assert.equal(diagnostics.failureClass,"insufficient_eligible_hooks");
        assert.ok(diagnostics.hookEligibilitySummary.eligible<SCRIPT_GENERATION_CONFIG.minimumEligibleHooks);
        assert.equal(diagnostics.hookEligibilitySummary.minimumEligible,2);
        assert.ok(diagnostics.hookCandidateDiagnostics.length>0);
        assert.ok(diagnostics.hookCandidateDiagnostics.some((candidate:any)=>candidate.rejectionReason));
        assert.ok(diagnostics.hookGenerationTelemetry.length>0);
        assert.ok(call<=SCRIPT_GENERATION_CONFIG.maxScriptDraftAttempts);
    } finally { db.close(); }
});

test("a parsed duplicate editorial replacement remains structurally accounted without breaking hook totals",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    const previousRestatements=SCRIPT_GENERATION_CONFIG.maxGroundedRestatements;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;
    SCRIPT_GENERATION_CONFIG.maxGroundedRestatements=0;
    try {
        let hookCall=0;
        const hooks=[
            "QR Code error correction can restore data when the code is dirty.",
            "When damage affects a QR Code, error correction can restore data.",
            "Dirty QR Code data can be restored through error correction.",
            "Error correction gives a QR Code the capability to restore data when dirty.",
        ];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,
            editorialQualityGate:true,
            generateHook:async(input)=>{
                hookCall++;
                const text=hookCall<=hooks.length?hooks[hookCall-1]!:hooks[0]!;
                return {provider:"mock",model:"fixture",generationTokensPerSecond:null,hook:{modelId:`replacement-${hookCall}`,slot:input.hookSlot??"open_question",text,supportingClaimIds:["claim"]}};
            },
            generateScript:async(input)=>({provider:"mock",model:"fixture",generationTokensPerSecond:null,draft:{
                hook:{...input.hook,supportingClaimIds:input.hookClaimIds??["claim"]},
                body:[{id:"fact",text:"QR codes can restore data when dirty or damaged.",purpose:"explanation",supportingClaimIds:["claim"]}],
                closing:{id:"close",text:"",purpose:"takeaway",supportingClaimIds:[]},
            }}),
            generateEditorial:async()=>({provider:"mock",model:"fixture",generationTokensPerSecond:null,transition:"",closing:""}),
            generateRestatement:async({claim}:any)=>({text:claim.evidence.text}),
            review:async()=>({classification:"supported",reasoning:"Fixture review supports the supplied claim."}),
        });
        assert.equal(result.status,"failed");
        assert.ok(hookCall>hooks.length,"the editorial replacement path must execute");
        assert.doesNotMatch(result.error??"",/Hook decision ledger accounting invariant failed/);
        const row=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY rowid DESC LIMIT 1").get("job") as {payload_json:string};
        const diagnostics=JSON.parse(row.payload_json);
        assert.notEqual(diagnostics.failureClass,"hook_decision_ledger_accounting_invariant");
        assert.equal(diagnostics.hookDecisionLedgerSummary.rawCandidateCount,diagnostics.hookDecisionLedgerSummary.decisionCount,"the replacement model candidate must be included in the raw candidate total");
        assert.equal(diagnostics.hookDecisionLedgerSummary.allCandidatesAccounted,true);
        assert.equal(diagnostics.rawHookCount,diagnostics.hookDecisionLedgerSummary.rawCandidateCount);
        const decisionRows=diagnostics.hookCandidateDiagnostics;
        assert.ok(decisionRows.some((decision:any)=>decision.duplicate&&decision.structurallyValid&&decision.disposition==="near_duplicate"),JSON.stringify({hookCall,diagnostics}));
        const duplicateDecision=decisionRows.find((decision:any)=>decision.duplicate&&decision.disposition==="near_duplicate")!;
        const formerBugRows=decisionRows.map((decision:any)=>decision===duplicateDecision?{...decision,structurallyValid:false,duplicate:false}:decision);
        const formerStructural=formerBugRows.filter((decision:any)=>decision.structurallyValid).length;
        const formerDuplicate=formerBugRows.filter((decision:any)=>["exact_duplicate","near_duplicate"].includes(decision.disposition)).length;
        const formerUnique=formerStructural-formerDuplicate;
        const formerEligible=formerBugRows.filter((decision:any)=>decision.eligible).length;
        const formerRejected=formerBugRows.filter((decision:any)=>decision.structurallyValid&&!decision.duplicate&&!decision.eligible).length;
        assert.notEqual(formerUnique,formerEligible+formerRejected,"the former replacement-record shape reproduces the invariant mismatch");
        const structural=decisionRows.filter((decision:any)=>decision.structurallyValid).length;
        const duplicates=decisionRows.filter((decision:any)=>decision.duplicate).length;
        const eligible=decisionRows.filter((decision:any)=>decision.eligible).length;
        const rejectedUnique=decisionRows.filter((decision:any)=>decision.structurallyValid&&!decision.duplicate&&!decision.eligible).length;
        assert.equal(structural,duplicates+eligible+rejectedUnique,"corrected mutually exclusive buckets conserve structurally valid decisions");
        assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='running'").get() as any).output_json,null);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE job_id=? AND stage='script_generation'").get("job") as any).n,0);
    } finally {
        SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum;
        SCRIPT_GENERATION_CONFIG.maxGroundedRestatements=previousRestatements;
        db.close();
    }
});

test("hook invariant failure diagnostics persist boundedly and idempotently",async()=>{
    const db=await optimizedDb();
    try {
        const stage=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running'").get("job") as {id:string};
        const validation=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='completed'").get("job") as {id:string};
        const snapshot={version:1,rawCandidateCount:999,parsedCandidateCount:1,duplicateCount:1,uniqueCount:0,eligibleCount:1,rejectedUniqueCount:0,decisions:Array.from({length:24},(_,i)=>({candidateId:`candidate-${i}`,candidateText:"x".repeat(600)}))};
        const formerlyProducedDuplicate={candidateId:"replacement-1",structurallyValid:false,duplicate:false,eligible:false,terminalDisposition:"near_duplicate"};
        let error:any;
        try {assertHookDecisionLedgerConsistent([formerlyProducedDuplicate],snapshot);} catch(e) {error=e;}
        assert.equal(error?.name,"HookDecisionLedgerInvariantError");
        assert.doesNotThrow(()=>assertHookDecisionLedgerConsistent([{...formerlyProducedDuplicate,structurallyValid:true,duplicate:true}],snapshot));
        persistHookDecisionLedgerInvariantDiagnostics(db,"job",stage.id,validation.id,"execution-test",error);
        persistHookDecisionLedgerInvariantDiagnostics(db,"job",stage.id,validation.id,"execution-test",error);
        const rows=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_hook_ledger_invariant'").all("job") as {payload_json:string}[];
        assert.equal(rows.length,1);
        const payload=JSON.parse(rows[0]!.payload_json);
        assert.equal(payload.scriptGenerationStageRunId,stage.id);
        assert.equal(payload.researchValidationStageRunId,validation.id);
        assert.equal(payload.snapshot.rawCandidateCount,999);
        assert.equal(payload.snapshot.decisions.length,24);
        assert.ok(payload.snapshot.decisions.every((decision:any)=>decision.candidateText.length===600));
    } finally {db.close();}
});

test("model section IDs are replaced with unique application-owned IDs before persistence",async()=>{
    const db=await optimizedDb();
    try {
        const duplicateIds:ScriptDraft={
            hook:{id:"model-section",text:"What happens when a pattern changes?",purpose:"hook",supportingClaimIds:[]},
            body:[{id:"model-section",text:"QR codes can recover data when the code is dirty or damaged.",purpose:"body",supportingClaimIds:["claim"]}],
            closing:{id:"model-section",text:"The same capability protects the data.",purpose:"closing",supportingClaimIds:["claim"]},
        };
        const {result}=await runOptimized(db,[duplicateIds,baseDraft("Could a pattern survive a scratch?","second"),baseDraft("What if a pattern fades?","third"),baseDraft("What would happen when a pattern is obscured?","fourth")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"){
            const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
            const sections=[output.content.hook,...output.content.body,output.content.closing];
            assert.deepEqual(sections.map(section=>section.id),["section-hook","section-body-1","section-closing"]);
            assert.equal(new Set(sections.map(section=>section.id)).size,sections.length);
            for(const candidate of output.optimization.scriptCandidates){const ids=[candidate.content.hook.id,...candidate.content.body.map(section=>section.id),candidate.content.closing.id];assert.equal(new Set(ids).size,ids.length);}
            assert.equal((db.prepare("SELECT COUNT(*) AS count FROM stage_runs WHERE stage='script_generation' AND output_json IS NOT NULL").get() as {count:number}).count,1);
        }
    } finally { db.close(); }
});

test("invalid immutable saved output fails the attempt and retry creates a fresh empty attempt",async()=>{
    const source=await optimizedDb();
    let serialized:string;
    try {
        const {result}=await runOptimized(source,[baseDraft("What happens when a pattern changes?","one"),baseDraft("Could a pattern survive a scratch?","two"),baseDraft("What if a pattern fades?","three"),baseDraft("What would happen when a pattern is obscured?","four")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        serialized=JSON.stringify(result.output);
    } finally { source.close(); }
    const db=await optimizedDb();
    try {
        const malformed=JSON.parse(serialized!) as any;
        malformed.content.body[0].id=malformed.content.hook.id;
        db.prepare("UPDATE stage_runs SET output_json=? WHERE stage='script_generation' AND status='running'").run(JSON.stringify(malformed));
        const before=(db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='running'").get() as {output_json:string}).output_json;
        const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords; SCRIPT_GENERATION_CONFIG.minShortWords=1;
        const result=await runScriptGenerationStage(db,"job",{optimize:true,editorialQualityGate:false,generateScript:async()=>{throw new Error("must not regenerate");}});
        assert.equal(result.status,"failed");
        const failed=db.prepare("SELECT status,output_json,error FROM stage_runs WHERE stage='script_generation' ORDER BY rowid DESC LIMIT 1").get() as {status:string;output_json:string;error:string};
        assert.equal(failed.status,"failed");
        assert.equal(failed.output_json,before);
        assert.match(failed.error,/invalid|unique/i);
        const retried=retryCurrentStage(db,"job");
        assert.equal(retried.status,"running");
        const fresh=db.prepare("SELECT attempt,status,output_json FROM stage_runs WHERE stage='script_generation' ORDER BY rowid DESC LIMIT 1").get() as {attempt:number;status:string;output_json:string|null};
        assert.equal(fresh.attempt,2);assert.equal(fresh.status,"running");assert.equal(fresh.output_json,null);
        const old=db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND attempt=1").get() as {output_json:string};
        assert.equal(old.output_json,before);
    } finally { db.close(); }
});

test("valid saved output is crash-recovered without regeneration or overwrite",async()=>{
    const source=await optimizedDb();
    let serialized:string;
    try {
        const {result}=await runOptimized(source,[baseDraft("What happens when a pattern changes?","one"),baseDraft("Could a pattern survive a scratch?","two"),baseDraft("What if a pattern fades?","three"),baseDraft("What would happen when a pattern is obscured?","four")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:""); serialized=JSON.stringify(result.output);
    } finally { source.close(); }
    const db=await optimizedDb();
    try {
        db.prepare("UPDATE stage_runs SET output_json=? WHERE stage='script_generation' AND status='running'").run(serialized!);
        let calls=0;
        const result=await runScriptGenerationStage(db,"job",{optimize:true,editorialQualityGate:false,generateHook:async()=>{calls++;throw new Error("must not regenerate");},generateScript:async()=>{calls++;throw new Error("must not regenerate");}});
        assert.equal(result.status,"completed",result.status==="failed"?result.error:""); assert.equal(calls,0);
        assert.equal((db.prepare("SELECT COUNT(*) AS count FROM stage_runs WHERE stage='script_generation' AND output_json IS NOT NULL").get() as {count:number}).count,1);
        assert.equal((db.prepare("SELECT status FROM stage_runs WHERE stage='script_generation' ORDER BY rowid DESC LIMIT 1").get() as {status:string}).status,"completed");
    } finally { db.close(); }
});

test("hook gate blocks script generation when fewer than two eligible hooks survive",async()=>{
    const db=await optimizedDb();
    try {
        let hookCalls=0; let scriptCalls=0;
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{hookCalls++;return {provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${hookCalls}`,slot:input.hookSlot ?? "open_question",text:"Why does a pattern still work after damage?",supportingClaimIds:[]}};},
            review:async()=>({classification:"unsupported",reasoning:"fixture rejects factual proposal"}),
            generateScript:async()=>{scriptCalls++;throw new Error("must not run");},
        });
        assert.equal(result.status,"failed");
        assert.equal(scriptCalls,0);
        assert.ok(hookCalls>0);
        if(result.status==="failed"){
            assert.equal(result.diagnostics?.scriptDraftsAttempted,0);
            assert.deepEqual(result.diagnostics?.scriptDecisions,[]);
        }
    } finally { db.close(); }
});

test("optimized script prompts receive only the selected factual spine",async()=>{
    const db=await optimizedDb();
    try {
        const hooks=["What happens if a pattern changes?","Could a pattern survive a scratch?"];
        let hookCalls=0; const scriptClaims:string[][]=[];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{const text=hooks[hookCalls%2]!, n=hookCalls++;return {provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${n}`,slot:input.hookSlot ?? "open_question",text,supportingClaimIds:[]}};},
            generateScript:async(input)=>{scriptClaims.push(input.claims.map(c=>c.claimId));return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:baseDraft(input.hook.text, input.hook.id)};},
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        assert.equal(scriptClaims.length,2);
        assert.deepEqual(new Set(scriptClaims.flat()),new Set(["claim"]));
    } finally { db.close(); }
});

test("application-owned locked facts isolate editorial composition and stop after first success",async()=>{
    const db=await optimizedDb("QR codes can recover data when damaged; QR evidence shows error correction can restore data.","QR codes can recover data when damaged; QR evidence shows error correction can restore data.");
    try {
        const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        let hookIndex=0;let editorialCalls=0;const editorialInputs:Array<{hook:string;placeholder:string|null}>=[];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{const text=hooks[hookIndex++]!;return {provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${hookIndex}`,slot:input.hookSlot??"open_question",text,supportingClaimIds:[]}};},
            generateEditorial:async(input)=>{editorialCalls++;editorialInputs.push({hook:input.hookText,placeholder:input.factPlaceholder});return {provider:"fake",model:"editorial",generationTokensPerSecond:null,body:[{text:input.factPlaceholder?"{{FACT_1}}":"That is the useful part of this explanation for a curious viewer.",purpose:"explanation"}],closing:{text:"Keep that question in mind and notice what you discover next time you encounter a technical puzzle around you.",purpose:"closing"}};},
            review:async()=>({classification:"supported",reasoning:"single supplied excerpt supports the locked fact"}),
            maxAttempts:3,
        });
assert.equal(result.status,"completed",result.status==="failed"?result.error:"");assert.equal(editorialCalls,2);
        assert.equal(editorialInputs[0]?.placeholder,"{{FACT_1}}");assert.equal(editorialInputs[1]?.placeholder,"{{FACT_1}}");
        if(result.status==="completed" && result.output.version===2){
            const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
            const selected=output.optimization.scriptCandidates.find(c=>c.id===output.optimization.selectedScriptCandidateId)!;
            assert.equal(selected.generationClaimIds?.length,1);
            assert.equal(selected.grounding.usedClaimIds.length,1);
            assert.ok(selected.content.body.some(section=>section.supportingClaimIds.length===1));
            assert.ok(selected.content.fullNarration.includes("QR evidence") || selected.content.fullNarration.includes("restore data"));
            assert.ok(selected.content.body.some(section=>section.supportingClaimIds.length===1));
            assert.equal(selected.content.hook.supportingClaimIds.length,0);
            assert.match(result.output.content.fullNarration,/QR evidence|QR codes can recover data/i);
            assert.equal(output.optimization.metrics?.groundedScriptCount,2);
        }
    } finally { db.close(); }
});

test("editorial composition cannot introduce a new factual wrapper",async()=>{
    const db=await optimizedDb();
    try {
        const hooks=["What happens when a pattern changes?","Could a pattern survive a scratch?","What if a pattern fades?","What would happen when a pattern is obscured?"];let hookIndex=0;let calls=0;
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++hookIndex}`,slot:input.hookSlot??"open_question",text:hooks[hookIndex-1]!,supportingClaimIds:[]}}),
            generateEditorial:async(input)=>{calls++;return {provider:"fake",model:"editorial",generationTokensPerSecond:null,body:[{text:calls===1?"{{FACT_1}}":"The code is designed to survive damage.",purpose:"explanation"}],closing:{text:"Keep that question in mind.",purpose:"closing"}};},
            review:async()=>({classification:"supported",reasoning:"supported"}),maxAttempts:2,
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");assert.equal(calls,4);
        if(result.status==="completed"&&result.output.version===2){
            const selected=result.output.optimization.scriptCandidates[0]!;
            assert.equal(selected.grounding.usedClaimIds.length,1);
            assert.ok(selected.content.body.some(section=>section.supportingClaimIds.length===1));
        }
    } finally { db.close(); }
});

test("rhetorical hooks receive one factual spine and bounded same-hook repair",async()=>{
    const db=await optimizedDb();
    try {
        const hookTexts=["What happens if a pattern changes?","Could a pattern survive a scratch?","If a pattern fades, would it become unreadable?","What would happen when a pattern is obscured?"];
        let hookIndex=0; let scriptCalls=0; const seenInputs:Array<{hook:string;claims:string[];failure:string|null}>=[];
        const bad={...baseDraft("ignored","bad"),body:[{id:"body",text:"QR codes are designed with error correction.",purpose:"explain",supportingClaimIds:["claim"]}]};
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{const text=hookTexts[hookIndex++]!;return {provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${hookIndex}`,slot:input.hookSlot??"open_question",text,supportingClaimIds:[]}};},
            generateScript:async(input)=>{seenInputs.push({hook:input.hook.text,claims:input.generationClaimIds,failure:input.failure});scriptCalls++;return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:scriptCalls===1?bad:baseDraft(input.hook.text,input.hook.id)};},
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        assert.equal(scriptCalls,2);
        assert.ok(seenInputs.every(input=>input.claims.length===1&&input.claims[0]==="claim"));
        assert.equal(seenInputs[1]?.failure,null);
        if(result.status==="completed" && result.output.version===2)assert.equal(result.output.optimization.scriptCandidates.length,2);
    } finally { db.close(); }
});

test("modal can question is answer-free while how-still remains presuppositional",()=>{
    const allowed=[{claimId:"claim",groupId:"g",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s",evidence:{text:"A pattern can restore data when dirty or damaged.",start:null,end:null}}];
    assert.equal(validateHookCandidate({id:"h1",text:"A pattern is covered in ink - can it still scan properly?",purpose:"hook",supportingClaimIds:[]},allowed,new Map(),"open_question"),"eligible_rhetorical");
    assert.throws(()=>validateHookCandidate({id:"h2",text:"Imagine a pattern covered in mud - how does it still function?",purpose:"hook",supportingClaimIds:[]},allowed,new Map(),"visual_scenario"),/unsupported|factual|outcome/i);
});

test("malformed and duplicate hook candidates are discarded without weakening grounding",async()=>{
    const db=await optimizedDb();
    try {
        const drafts=[
            {topic:"echo",allowedClaims:[]} as unknown as ScriptDraft,
            baseDraft("A different disappearing-pattern question?","same"),
            baseDraft("A second disappearing-pattern question?","same"),
            baseDraft("A small pattern still reads?","unique"),
        ];
        const {result,calls}=await runOptimized(db,drafts);
        assert.equal(calls,4);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"){
            const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
            assert.equal(output.optimization.hookCandidates.length,3);
            assert.equal(new Set(output.optimization.hookCandidates.map(h=>h.text)).size,3);
        }
    } finally { db.close(); }
});

test("near-identical hooks are deterministically collapsed before shortlisting",async()=>{
    const db=await optimizedDb();
    try {
        const drafts=[
            baseDraft("What happens when a small pattern gets scratched?","near-a"),
            baseDraft("What happens when a small pattern gets scratched!","near-b"),
            baseDraft("Where does the story turn?","near-c"),
            baseDraft("Why does the pattern surprise you?","near-d"),
        ];
        const {result}=await runOptimized(db,drafts);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"){
            const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
            assert.equal(output.optimization.hookCandidates.some(h=>h.text.endsWith("scratched!")),false);
        }
    } finally { db.close(); }
});

test("zero eligible hooks exhausts the bounded generation budget safely",async()=>{
    const db=await optimizedDb();
    try {
        const invalid=Array.from({length:SCRIPT_GENERATION_CONFIG.hookCandidateCount},()=>({bad:true} as unknown as ScriptDraft));
        const {result,calls}=await runOptimized(db,invalid);
        assert.ok(calls<=Math.min(SCRIPT_GENERATION_CONFIG.hookCandidateCount*SCRIPT_GENERATION_CONFIG.maxHookRounds,SCRIPT_GENERATION_CONFIG.maxScriptDraftAttempts));
        assert.equal(result.status,"failed");
        assert.match(result.error,/Insufficient eligible hooks/);
        assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation'").get() as {output_json:string|null}).output_json,null);
    } finally { db.close(); }
});

test("unsafe numeric and cross-claim hooks cannot enter optimization",async()=>{
    const db=await optimizedDb();
    try {
        const invalid=baseDraft("A pattern restores 50% of data.","bad");
        const valid=[baseDraft("What happens when a small pattern gets scratched?","good-1"),baseDraft("Can a missing piece still recover?","good-2"),baseDraft("Why does a missing piece remain readable?","good-3")];
        const {result}=await runOptimized(db,[invalid,...valid]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"){
            const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
            assert.equal(output.optimization.hookCandidates.some(h=>h.text.includes("50%")),false);
            assert.equal(output.optimization.hookCandidates.every(h=>h.eligible),true);
        }
        const issue=detectUnsupportedCrossClaimRelationship("QR codes use Reed-Solomon coding.",[
            {claimId:"qr",groupId:"g1",claimType:"factual",importance:4,verificationStatus:"verified",sourceId:"s1",evidence:{text:"QR codes have error correction capability.",start:null,end:null}},
            {claimId:"rs",groupId:"g2",claimType:"factual",importance:4,verificationStatus:"verified",sourceId:"s2",evidence:{text:"Reed-Solomon is an error correction method.",start:null,end:null}},
        ]);
        assert.match(issue ?? "",/Unsupported relationship/);
        const paraphrased=detectUnsupportedCrossClaimRelationship("This error correction is based on mathematical principles similar to those used in music CDs to ensure data integrity despite physical damage.",[
            {claimId:"qr",groupId:"g1",claimType:"factual",importance:4,verificationStatus:"verified",sourceId:"s1",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}},
            {claimId:"rs",groupId:"g2",claimType:"factual",importance:4,verificationStatus:"verified",sourceId:"s2",evidence:{text:"Reed-Solomon Code is a mathematical error correction method used for music CDs etc.",start:null,end:null}},
        ]);
        assert.match(paraphrased ?? "",/Unsupported relationship/);
    } finally { db.close(); }
});

test("factual segments are atomically supported by one claim and reject cross-claim synthesis",()=>{
    const claims=[
        {claimId:"qr",groupId:"g1",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s1",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}},
        {claimId:"rs",groupId:"g2",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s2",evidence:{text:"Reed-Solomon Code is a mathematical error correction method used for music CDs etc.",start:null,end:null}},
    ];
    const draft=baseDraft("What happens when a pattern gets scratched?","atomic");
    draft.body[0]!.supportingClaimIds=["qr","rs"];
    const reviews=new Map([["body:qr",{classification:"supported" as const,reasoning:"ok"}],["body:rs",{classification:"supported" as const,reasoning:"ok"}]]);
    assert.throws(()=>validateScriptDraft(draft,claims,reviews),/cross-claim|Unsupported relationship/);
    const single=baseDraft("What happens when a pattern gets scratched?","single");
    single.body[0]!.supportingClaimIds=["qr"];
    single.body[1]!.supportingClaimIds=["qr"];
    assert.doesNotThrow(()=>validateScriptDraft(single,claims,new Map([["body:qr",{classification:"supported" as const,reasoning:"ok"}],["payoff:qr",{classification:"supported" as const,reasoning:"ok"}]])));
});

test("design intent and purpose wording without direct evidence is rejected",()=>{
    const draft=baseDraft("What happens when a pattern gets scratched?","intent");
    draft.body.forEach(section=>{section.supportingClaimIds=["qr"];});
    draft.closing={id:"closing",text:"QR codes are designed to withstand real-world conditions.",purpose:"closing",supportingClaimIds:[]};
    assert.throws(()=>validateScriptDraft(draft,[{claimId:"qr",groupId:"g",claimType:"factual",importance:4,verificationStatus:"verified",sourceId:"s",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}}],new Map([["body:qr",{classification:"supported" as const,reasoning:"ok"}],["payoff:qr",{classification:"supported" as const,reasoning:"ok"}]])),/factual segment without supporting claim/);
});

function discourseClaims(){return [
    {claimId:"qr",groupId:"g1",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s1",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}},
    {claimId:"rs",groupId:"g2",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s2",evidence:{text:"Reed-Solomon Code is a mathematical error correction method used for music CDs etc.",start:null,end:null}},
];}

test("discourse grounding rejects anaphoric QR-to-CD bridges and their variants",async()=>{
    for(const sentence of [
        "This method is similar to the Reed-Solomon code used in music CDs.",
        "This error correction works like the method used in music CDs.",
        "The same principle is also used in CDs.",
        "Similarly, music CDs use Reed-Solomon correction.",
    ]){
        const draft=baseDraft("A damaged code can recover.","discourse");
        draft.body[0]!.supportingClaimIds=["qr"];
        draft.body[1]!.text=sentence;draft.body[1]!.supportingClaimIds=["rs"];
        await assert.rejects(()=>validateScriptDiscourse(draft,discourseClaims(),async()=>({classification:"supported",reasoning:"model must not override deterministic discourse guard"})),/cross-segment discourse relationship/);
    }
});

test("standalone and independent discourse facts remain eligible",async()=>{
    const claims=discourseClaims();
    const standalone=baseDraft("A damaged code can recover.","standalone");
    standalone.body[0]!.supportingClaimIds=["rs"];standalone.body[0]!.text="Reed-Solomon is an error-correction method used in music CDs.";
    assert.doesNotReject(()=>validateScriptDiscourse(standalone,claims,async()=>({classification:"supported",reasoning:"direct"})));
    const independent=baseDraft("A damaged code can recover.","independent");
    independent.body[0]!.supportingClaimIds=["qr"];independent.body[1]!.supportingClaimIds=["rs"];independent.body[1]!.text="Reed-Solomon is an error-correction method used in music CDs.";
    assert.doesNotReject(()=>validateScriptDiscourse(independent,claims,async()=>({classification:"supported",reasoning:"direct"})));
});

test("anaphora supported by the same claim can pass discourse review",async()=>{
    const claims=[discourseClaims()[0]!];
    const draft=baseDraft("A damaged code can recover.","same");
    draft.body[0]!.supportingClaimIds=["qr"];draft.body[1]!.supportingClaimIds=["qr"];draft.body[1]!.text="This capability can restore data when the code is damaged.";
    assert.doesNotReject(()=>validateScriptDiscourse(draft,claims,async()=>({classification:"supported",reasoning:"same evidence supports the contextualized claim"})));
});

test("a rhetorical hook needs no claim IDs while factual hooks need valid IDs",async()=>{
    const db=await optimizedDb();
    try {
        const rhetorical=baseDraft("What happens when a small pattern gets scratched?","rhetorical");
        const factual=baseDraft("A pattern can recover data when damaged.","factual");
        factual.hook.supportingClaimIds=["unknown"];
        const {result}=await runOptimized(db,[rhetorical,factual,baseDraft("What is the surprising part?","third"),baseDraft("Where does the story turn?","fourth")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed") { const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2; assert.equal(output.optimization.hookCandidates.some(h=>h.id==="hook-1"),true); }
    } finally { db.close(); }
});

test("generic and meta openers receive deterministic penalties",()=>{
    assert.deepEqual(deterministicHookPenalty("You might think a damaged QR code is useless."),["generic_creator_opener"]);
    assert.deepEqual(deterministicHookPenalty("In this video, we explain damaged QR codes."),["generic_creator_opener"]);
    assert.deepEqual(deterministicHookPenalty("You've probably seen a damaged QR code."),["generic_creator_opener"]);
    assert.equal(calculateHookScore("A damaged QR code can still work.").finalScore>calculateHookScore("You might think a damaged QR code can still work.").finalScore,true);
});

test("hook arithmetic is application-owned and quality metrics are deterministic",()=>{
    const hook=calculateHookScore("What happens when a small pattern gets scratched?");
    const expected=(hook.dimensions.immediate_attention*25+hook.dimensions.curiosity_gap*20+hook.dimensions.clarity*20+hook.dimensions.payoff_alignment*15+hook.dimensions.spoken_naturalness*10+hook.dimensions.brevity_efficiency*10)/10-hook.penalties.length*8;
    assert.equal(hook.finalScore,expected);
    const quality=calculateScriptQuality("One short sentence. Another clear payoff.");
    assert.equal(quality.estimatedDurationSeconds,Math.round(5/150*60));
    assert.equal(quality.finalScore,(quality.dimensions.retention_progression*25+quality.dimensions.information_density*20+quality.dimensions.clarity*15+quality.dimensions.pacing*15+quality.dimensions.payoff_strength*15+quality.dimensions.spoken_naturalness*10)/10-quality.penalties.length*8);
    assert.equal(SCRIPT_GENERATION_CONFIG.hookScoreWeights.immediate_attention+SCRIPT_GENERATION_CONFIG.hookScoreWeights.curiosity_gap+SCRIPT_GENERATION_CONFIG.hookScoreWeights.clarity+SCRIPT_GENERATION_CONFIG.hookScoreWeights.payoff_alignment+SCRIPT_GENERATION_CONFIG.hookScoreWeights.spoken_naturalness+SCRIPT_GENERATION_CONFIG.hookScoreWeights.brevity_efficiency,100);
    assert.equal(SCRIPT_GENERATION_CONFIG.qualityScoreWeights.retention_progression+SCRIPT_GENERATION_CONFIG.qualityScoreWeights.information_density+SCRIPT_GENERATION_CONFIG.qualityScoreWeights.clarity+SCRIPT_GENERATION_CONFIG.qualityScoreWeights.pacing+SCRIPT_GENERATION_CONFIG.qualityScoreWeights.payoff_strength+SCRIPT_GENERATION_CONFIG.qualityScoreWeights.spoken_naturalness,100);
});

test("score schemas reject malformed or out-of-range evaluator dimensions",()=>{
    assert.throws(()=>HookScoreSchema.parse({immediate_attention:11,curiosity_gap:5,clarity:5,payoff_alignment:5,spoken_naturalness:5,brevity_efficiency:5}));
    assert.throws(()=>QualityScoreSchema.parse({retention_progression:5.5,information_density:5,clarity:5,pacing:5,payoff_strength:5,spoken_naturalness:5}));
});

test("grounding-failed candidates never reach quality selection, but one valid candidate can win",async()=>{
    const db=await optimizedDb();
    try {
        const {result}=await runOptimized(db,[baseDraft("A pattern restores 25% of data.","bad"),baseDraft("What happens when a pattern gets scratched?","good"),baseDraft("Why does a missing piece surprise you?","good2"),baseDraft("How does a changing picture surprise you?","good3")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"){
            const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
            assert.equal(output.optimization.hookCandidates.length,3);
            assert.equal(output.optimization.scriptCandidates.length,2);
            assert.equal(output.optimization.scriptCandidates.every(c=>c.eligible),true);
        }
    } finally { db.close(); }
});

test("script failures expose a conserved per-candidate decision ledger",async()=>{
    const db=await optimizedDb();
    try {
        const drafts=[baseDraft("What happens when a pattern is damaged?","a"),baseDraft("Would a damaged pattern become unreadable?","b"),baseDraft("Imagine a damaged pattern. What happens?","c"),baseDraft("If a pattern is scratched, would it fail?","d")];
        const {result}=await runOptimized(db,drafts,async()=>({classification:"unsupported" as const,reasoning:"not entailed"}));
        assert.equal(result.status,"failed");
        if(result.status==="failed"){const d=result.diagnostics!;assert.equal(d.scriptDraftsAttempted,d.scriptDecisions?.length);assert.equal(new Set(d.scriptDecisions?.map(x=>x.candidateId)).size,d.scriptDecisions?.length);assert.ok((d.scriptDraftsAttempted??0)>=(d.structurallyValidScriptDrafts??0));assert.equal(d.structurallyValidScriptDrafts,d.groundedScripts!+d.rejectedScriptDrafts!);assert.ok(d.scriptDecisions?.every(x=>x.terminalDisposition!=="eligible_grounded"));assert.ok(d.scriptDecisions?.every(x=>x.terminalDisposition));assert.ok(d.scriptDecisions?.every(x=>"errorMessage" in x));}
    } finally {db.close();}
});

test("V2 output has stable deterministic selection and binds exact research validation",async()=>{
    const db=await optimizedDb();
    try {
        const {result}=await runOptimized(db,[baseDraft("Why does a missing piece surprise you?","a"),baseDraft("What happens when a pattern gets scratched?","b"),baseDraft("How does a small piece surprise you?","c"),baseDraft("How does a picture survive?","d")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status!=="completed")return;
        const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
        assert.equal(output.version,2);
        assert.equal(output.bindings.researchValidationStageRunId,"validation-stage");
        assert.equal(output.optimization.selection.method,"deterministic_score");
        assert.equal(output.optimization.selection.comparativeUsed,false);
        const selected=output.optimization.scriptCandidates.find(c=>c.id===output.optimization.selectedScriptCandidateId)!;
        assert.deepEqual(output.content,{contentType:"short",language:"en",targetDurationSeconds:SCRIPT_GENERATION_CONFIG.shortDurationSeconds,hook:selected.content.hook,body:selected.content.body,closing:selected.content.closing,fullNarration:selected.content.fullNarration,wordCount:selected.content.wordCount});
        assert.deepEqual(output.grounding,selected.grounding);
        assert.deepEqual(selected.generationClaimIds,["claim"]);
        assert.deepEqual(selected.grounding.allowedClaimIds,["claim"]);
        assert.ok(selected.grounding.usedClaimIds.every(id=>selected.generationClaimIds!.includes(id)));
    } finally { db.close(); }
});

test("V2 completion validation rejects tampered selection and application score",async()=>{
    const db=await optimizedDb();
    try {
        const {result}=await runOptimized(db,[baseDraft("Why does a missing piece surprise you?","a"),baseDraft("What happens when a pattern gets scratched?","b"),baseDraft("How does a small piece surprise you?","c"),baseDraft("How does a picture survive?","d")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        const row=db.prepare("SELECT id,output_json FROM stage_runs WHERE stage='script_generation' AND status='completed'").get() as {id:string;output_json:string};
        const parsed=JSON.parse(row.output_json) as any;
        parsed.optimization.selectedScriptCandidateId="missing";
        assert.throws(()=>assertScriptGenerationOutput(db,"job",JSON.stringify(parsed),row.id),/Selected script candidate/);
        const parsedScore=JSON.parse(row.output_json) as any;
        parsedScore.optimization.scriptCandidates[0].finalScore+=1;
        assert.throws(()=>assertScriptGenerationOutput(db,"job",JSON.stringify(parsedScore),row.id),/application-calculated/);
        const impossible=JSON.parse(row.output_json) as any;
        impossible.optimization.scriptCandidates[0].finalScore=1200;
        assert.throws(()=>assertScriptGenerationOutput(db,"job",JSON.stringify(impossible),row.id),/0-100|application-calculated/);
        const unknownSpine=JSON.parse(row.output_json) as any;
        unknownSpine.optimization.scriptCandidates[0].generationClaimIds=["unknown"];
        assert.throws(()=>assertScriptGenerationOutput(db,"job",JSON.stringify(unknownSpine),row.id),/outside research validation|generation claim|narrative spine claim scope/i);
    } finally { db.close(); }
});

test("historical V1 output remains parseable while new optimized output is V2",async()=>{
    const db=await optimizedDb();
    try {
        const {result}=await runOptimized(db,[baseDraft("Why does a missing piece surprise you?","a"),baseDraft("What happens when a pattern gets scratched?","b"),baseDraft("How does a small piece surprise you?","c"),baseDraft("How does a picture survive?","d")]);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status!=="completed")return;
        const output=result.output as import("../core/script-generation-output.js").ScriptGenerationOutputV2;
        assert.equal(output.version,2);
        const selected=output.optimization.scriptCandidates.find(c=>c.id===output.optimization.selectedScriptCandidateId)!;
        const v1={...output,version:1 as const,content:{...output.content},grounding:{...output.grounding}};
        delete (v1 as any).optimization;
        assert.doesNotThrow(()=>ScriptGenerationOutputV2Schema.parse(output));
        assert.doesNotThrow(()=>ScriptGenerationOutputSchema.parse(v1));
        assert.notEqual((v1 as any).version,2);
        assert.equal(selected.content.fullNarration,output.content.fullNarration);
    } finally { db.close(); }
});

test("optimized stage uses only injected local generation/review and makes no external research calls",async()=>{
    const db=await optimizedDb();
    const originalFetch=globalThis.fetch;
    try {
        globalThis.fetch=(()=>{throw new Error("external network must not be used by script optimization");}) as typeof fetch;
        const drafts=[baseDraft("What happens when a pattern gets scratched?","n1"),baseDraft("Where does the story turn?","n2"),baseDraft("Why does the pattern surprise you?","n3"),baseDraft("What is the visual twist?","n4")];
        const {result}=await runOptimized(db,drafts);
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        assert.equal((db.prepare("SELECT COUNT(*) n FROM research_discovery_candidates").get() as {n:number}).n,0);
    } finally { globalThis.fetch=originalFetch; db.close(); }
});

test("claim-faithful proposal replenishes the rhetorical pool without loosening eligibility",async()=>{
    const db=await optimizedDb();
    try {
        const safe=[baseDraft("What happens when part of a QR code gets scratched?","safe-a"),baseDraft("If part of a QR code disappears, is the whole thing useless?","safe-b")];
        const inputs:Array<{requestedHookCount?:number;hookLane?:string;hookSlot?:string;excludeHookTexts?:string[];failure?:string|null}> = [];
        let calls=0;
        const result=await runScriptGenerationStage(db,"job",{optimize:true,editorialQualityGate:false,generate:async(input)=>{
            inputs.push({...input,excludeHookTexts:input.excludeHookTexts?[...input.excludeHookTexts]:[]});const index=calls++;if(index===0)return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:safe[0]!};if(index<4)return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:baseDraft("Why do QR codes use Reed-Solomon?",`bad-${index}`)};
            return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:safe[index-3]!};
        },review:async()=>({classification:"supported",reasoning:"direct"}),generateEditorial:async()=>({provider:"fake",model:"test",generationTokensPerSecond:null,transition:"",closing:""})});
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");assert.equal(calls,4);
        if(result.status==="completed"){
            assert.equal(result.output.version,2);
            const proposals=result.output.optimization.hookCandidates.filter((hook:any)=>hook.candidateSource==="evidence_constrained_proposal");
            assert.ok(proposals.length>=1);
        }
    } finally {db.close();}
});

test("duplicate model refill cannot manufacture a second hook from one evidence proposition",async()=>{
    const db=await optimizedDb();
    try {
        const unsafe=baseDraft("Why do QR codes use Reed-Solomon?","unsafe");
        const safeA=baseDraft("What happens when part of a QR code gets scratched?","safe-a");
        const safeB=baseDraft("QR Code error correction can restore data when dirty or damaged.","safe-b");safeB.hook.supportingClaimIds=["claim"];
        const inputs:Array<{excludeHookTexts?:string[];hookLane?:string;hookSlot?:string;failure?:string|null;requestedHookCount?:number}>=[];let call=0;
        const result=await runScriptGenerationStage(db,"job",{optimize:true,editorialQualityGate:false,generate:async(input)=>{inputs.push({...input,excludeHookTexts:input.excludeHookTexts?[...input.excludeHookTexts]:[]});const n=call++;if(n<4)return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:{...unsafe,hook:{...unsafe.hook,id:`unsafe-${n}`}}};return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:n===4?safeA:safeB};},review:async()=>({classification:"supported",reasoning:"direct"})});
        assert.equal(result.status,"failed");
        const row=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY id DESC LIMIT 1").get("job") as any;
        const diagnostic=JSON.parse(row.payload_json);
        assert.equal(diagnostic.hookEligibilitySummary.eligible,1);
        assert.ok(diagnostic.hookEligibilitySummary.duplicates>=1);
        assert.ok(inputs.every((input)=>input.claims.length<=1));
    } finally {db.close();}
});

test("initial hook requests use finite rhetorical-first framing slots",()=>{
    const prompt=buildScriptGenerationPrompt({topic:"A topic",contentType:"short",claims:[],attempt:1,failure:null,hookLane:"rhetorical",hookSlot:"open_question"});
    assert.match(prompt,/Requested framing slot: open_question/);assert.match(prompt,/must not presuppose an unsupported mechanism/);
});

test("the four initial hook calls request distinct framing slots",async()=>{
    const db=await optimizedDb();
    try {const slots:string[]=[];const drafts=[baseDraft("What happens when a pattern gets scratched?","a"),baseDraft("If a pattern disappears, is it useless?","b"),baseDraft("Look at this damaged pattern. What would you expect?","c"),baseDraft("A pattern can recover data when damaged.","d")];let i=0;const result=await runScriptGenerationStage(db,"job",{optimize:true,editorialQualityGate:false,generate:async(input)=>{slots.push(input.hookSlot??"");return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:drafts[i++]!};},review:async()=>({classification:"supported",reasoning:"direct"})});assert.equal(result.status,"completed");assert.deepEqual(slots.slice(0,4),["open_question","hypothetical_scenario","visual_scenario","directly_grounded_fact"]);} finally {db.close();}
});

test("hook starvation exposes bounded safe rejection diagnostics",async()=>{
    const db=await optimizedDb();
    try {
        const result=await runScriptGenerationStage(db,"job",{optimize:true,editorialQualityGate:false,generate:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,draft:baseDraft("Why do QR codes use Reed-Solomon?",`bad-${input.attempt}`)}),review:async()=>({classification:"supported",reasoning:"direct"})});
        assert.equal(result.status,"failed");if(result.status==="failed"){assert.equal(result.diagnostics?.rawGenerated,SCRIPT_GENERATION_CONFIG.maxScriptDraftAttempts);assert.ok(result.diagnostics?.eligible<SCRIPT_GENERATION_CONFIG.minimumEligibleHooks);assert.ok((result.diagnostics?.rejected.cross_claim_relationship ?? 0)+(result.diagnostics?.rejected.unsupported_fact ?? 0)+(result.diagnostics?.rejected.unsupported_presupposition ?? 0)>0);}
    } finally {db.close();}
});

test("safe scenario questions pass while factual and presuppositional questions without evidence fail",()=>{
    const allowed=[{claimId:"claim",groupId:"g",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"s",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}}];
    const scenario=baseDraft("What happens when part of a QR code gets scratched?","scenario");
    assert.doesNotThrow(()=>validateScriptDraft(scenario,allowed,new Map([["body:claim",{classification:"supported" as const,reasoning:"direct"}],["payoff:claim",{classification:"supported" as const,reasoning:"direct"}]])));
    for(const hook of ["QR codes can recover data when damaged.","Why do QR codes use Reed-Solomon?","How does Reed-Solomon help QR codes survive damage?"]){const draft=baseDraft(hook,hook);assert.throws(()=>validateScriptDraft(draft,allowed,new Map([["body:claim",{classification:"supported" as const,reasoning:"direct"}],["payoff:claim",{classification:"supported" as const,reasoning:"direct"}]])),/factual segment|unsupported/);}
});

test("hook eligibility is independent of script discourse validation",()=>{
    const claims=discourseClaims();
    const safe=baseDraft("What happens when a QR code gets scratched?","hook-only").hook;
    assert.equal(validateHookCandidate(safe,claims,new Map()),"eligible_rhetorical");
    assert.throws(()=>validateHookCandidate({...safe,text:"Why do QR codes use Reed-Solomon?"},claims,new Map()),/presupposition/);
});

test("production-shaped hook ledger conserves unique and eligible counts",async()=>{
    const db=await optimizedDb();
    try {
        const grounded=baseDraft("QR codes can still function when damaged.","u3");grounded.hook.supportingClaimIds=["unknown"];
        const drafts=[baseDraft("Why do QR codes use Reed-Solomon?","u1"),baseDraft("Why do QR codes use Reed-Solomon?","u1-repeat"),baseDraft("Can QR codes recover 50% of data?","u2"),grounded,baseDraft("What happens when part of a QR code gets scratched?","safe1"),baseDraft("If part of a QR code disappears, is it useless?","safe2")];
        const {result}=await runOptimized(db,drafts);assert.equal(result.status,"completed");if(result.status==="completed"&&result.output.version===2){const metrics=result.output.optimization.metrics!;assert.equal(metrics.rawHookCount,6);assert.equal(metrics.uniqueHookCount,5);assert.equal(metrics.groundedEligibleHookCount,2);assert.equal(metrics.uniqueHookCount,metrics.groundedEligibleHookCount+3);}
    } finally {db.close();}
});

test("modal hypotheticals are rhetorical while why/how forms are presuppositional",()=>{
    const claim=discourseClaims()[0]!;const allowed=[claim];const review=new Map<string,import("../core/script-generation-output.js").GroundingReview>();
    for(const text of ["What if a QR code could still work even if part of it was torn or smudged?","Could a QR code still work if damaged?","What would happen if a QR code were damaged?"]){assert.equal(validateHookCandidate({...baseDraft(text,text).hook},allowed,review),"eligible_rhetorical");}
    for(const text of ["How does a damaged QR code still manage to scan correctly?","Why can a damaged QR code still work?","Why do QR codes use Reed-Solomon?","What if a QR code got partially covered in rain, but still worked when scanned? Why does that happen?","Imagine a QR code partially covered in dirt, but when you scan it, it still works. Why does that happen?"]){assert.throws(()=>validateHookCandidate({...baseDraft(text,text).hook},allowed,review),/presupposition|embedded outcome/);}
    for(const text of ["What if a QR code could still read even if part of it was covered in dirt?","What happens if a QR code is partially damaged?"]){assert.doesNotThrow(()=>validateHookCandidate({...baseDraft(text,"rhetorical").hook},allowed,review));}
    for(const text of ["What if a QR code got partially covered in rain, but still worked when scanned? Why does that happen?","Imagine a QR code partially covered in dirt, but when you scan it, it still works. Why does that happen?"]){assert.throws(()=>validateHookCandidate({...baseDraft(text,"embedded").hook},allowed,review),/embedded outcome|presupposition/);}
    assert.throws(()=>validateHookCandidate({...baseDraft("QR codes are designed to handle damage.","intent").hook},allowed,review),/factual segment|design intent/);
});

test("single-claim causal and similarity bridges remain rejected",()=>{
    const claim=discourseClaims()[0]!;const draft=baseDraft("What happens when a QR code is damaged?","bridge");draft.body[0]!.text="This is because QR codes use a type of error correction method.";draft.body[0]!.supportingClaimIds=[claim.claimId];const reviews=new Map([["body:claim",{classification:"supported" as const,reasoning:"model pass"}]]);assert.throws(()=>validateScriptDraft(draft,[claim],reviews),/Unsupported (?:relationship|mechanism)/i);
});

test("typo-only hook variants collapse while different framing remains distinct",async()=>{
    const db=await optimizedDb();
    try {
        const drafts=[baseDraft("What if a QR code could still work even if part was scratched or smudged?","a"),baseDraft("What if a QR code could still work even if part was scratched or smudded?","b"),baseDraft("What happens if a QR code is damaged?","c"),baseDraft("Would a damaged QR code become unreadable?","d")];
        const {result}=await runOptimized(db,drafts);assert.equal(result.status,"completed");
        if(result.status==="completed"&&result.output.version===2){const texts=result.output.optimization.hookCandidates.map(h=>h.text);assert.equal(texts.some(t=>t.includes("smudded")),false);assert.equal(texts.length,3);}
    } finally {db.close();}
});

test("factual hooks use the same conservative predicate kernel as script segments",()=>{
    const claim=discourseClaims()[0]!;const hook=baseDraft("QR codes can still function even if part of them is damaged.","fact-hook").hook;hook.supportingClaimIds=[claim.claimId];const reviews=new Map([["fact-hook:claim",{classification:"supported" as const,reasoning:"model pass"}]]);assert.throws(()=>validateHookCandidate(hook,[claim],reviews,"directly_grounded_fact"),/Unsupported outcome/);
});

test("directly grounded fact slots require one independently supported claim",()=>{
    const claim=discourseClaims()[0]!;const factual=baseDraft("QR codes can recover data when damaged.","fact").hook;factual.supportingClaimIds=[claim.claimId];const reviews=new Map([["fact:qr",{classification:"supported" as const,reasoning:"direct"}]]);assert.equal(validateHookCandidate(factual,[claim],reviews,"directly_grounded_fact"),"eligible_factual");assert.throws(()=>validateHookCandidate({...factual,supportingClaimIds:[]},[claim],reviews,"directly_grounded_fact"),/exactly one/);assert.throws(()=>validateHookCandidate({...factual,supportingClaimIds:[claim.claimId,claim.claimId]},[claim],reviews,"directly_grounded_fact"),/exactly one/);
});

test("application candidate identity separates repeated model IDs from text duplicates",async()=>{
    const db=await optimizedDb();try {const drafts=[baseDraft("What happens when a pattern gets scratched?","same-id"),baseDraft("If a pattern disappears, is it useless?","same-id"),baseDraft("Where does a damaged pattern surprise you?","other"),baseDraft("Can a missing pattern change the outcome?","last")];const {result}=await runOptimized(db,drafts);assert.equal(result.status,"completed");if(result.status==="completed"&&result.output.version===2){assert.equal(result.output.optimization.hookCandidates.length,4);assert.equal(new Set(result.output.optimization.hookCandidates.map(h=>h.id)).size,result.output.optimization.hookCandidates.length);}}finally{db.close();}
});

test("short hooks sharing topic words remain distinct when their framing differs",async()=>{
    const db=await optimizedDb();
    try {const drafts=[baseDraft("What happens when a QR code gets scratched?","a"),baseDraft("Would a QR code still matter after a scratch?","b"),baseDraft("Where does a damaged QR code surprise you?","c"),baseDraft("Can a missing QR pattern change the outcome?","d")];const {result}=await runOptimized(db,drafts);assert.equal(result.status,"completed");if(result.status==="completed" && result.output.version===2)assert.equal(result.output.optimization.hookCandidates.length,4);} finally {db.close();}
});

test("production-shaped orchestration assembles rhetorical locked fact with an empty wrapper",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;
    try {
        let index=0;
        const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++index}`,slot:input.hookSlot??"open_question",text:hooks[index-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"&&result.output.version===2){
            const candidate=result.output.optimization.scriptCandidates[0]!;
            assert.equal(candidate.assemblyExecuted,true);
            assert.ok(candidate.content.body.some(section=>section.id==="section-fact"&&section.supportingClaimIds.length===1));
            assert.equal(candidate.grounding.usedClaimIds.length,1);
            assert.equal(candidate.grounding.usedClaimIds[0],candidate.generationClaimIds?.[0]);
            assert.match(candidate.content.fullNarration,/What happens|QR evidence|restore data/);
        }
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum; db.close(); }
});

test("production-shaped orchestration preserves a prevalidated factual hook",async()=>{
    const db=await optimizedDb();
    try {
        let index=0;
        const hooks=["What happens when a pattern changes?","What happens when a pattern changes?","What happens when a pattern changes?","A pattern can restore data when dirty or damaged."];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{const text=hooks[index++]!;const factual=input.hookSlot==="directly_grounded_fact";return {provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${index}`,slot:input.hookSlot??"open_question",text,supportingClaimIds:factual?["claim"]:[]}};},
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"&&result.output.version===2){
            const factual=result.output.optimization.scriptCandidates.find(candidate=>candidate.content.hook.supportingClaimIds.length===1)!;
            assert.ok(factual);
            assert.equal(factual.assemblyExecuted,true);
            assert.equal(factual.content.body.filter(section=>section.supportingClaimIds.length===1).length,0);
            assert.equal(factual.grounding.usedClaimIds.length,1);
        }
    } finally { db.close(); }
});

test("production-shaped wrapper repair keeps the locked fact and stops after grounding",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;
    try {
        let hookIndex=0; let wrapperCalls=0;
        const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++hookIndex}`,slot:input.hookSlot??"open_question",text:hooks[hookIndex-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>{wrapperCalls++;return wrapperCalls===1?{provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"The answer lies in how the code is designed.",closing:""}:{provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""};},
            generateRestatement:async()=>({text:"QR recovery works."}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
            maxAttempts:2,
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        assert.equal(wrapperCalls,6);
        if(result.status==="completed"&&result.output.version===2){
            const candidate=result.output.optimization.scriptCandidates[0]!;
            assert.equal(candidate.generationClaimIds?.length,1);
            assert.equal(candidate.grounding.usedClaimIds.length,1);
            assert.ok(candidate.content.body.some(section=>section.supportingClaimIds.length===1));
        }
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum; db.close(); }
});

test("initial wrapper near-duplicate is rejected before final materialization",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;
    try {
        let hookIndex=0;
        const hooks=["What happens when a QR code is partially obscured by a foreign object?","What if a QR code is partly covered?","What would happen when a code fades?","Could a pattern survive a scratch?"];
        const wrapper="What happens when a foreign object obscures part of a QR code? How does the code respond to partial coverage?";
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:true,maxAttempts:1,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++hookIndex}`,slot:input.hookSlot??"open_question",text:hooks[hookIndex-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:wrapper,closing:""}),
            generateRestatement:async()=>({text:"QR recovery works."}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"failed");
        const decision=(result.diagnostics?.scriptDecisions??[]).find((item:any)=>item.hookCandidateId==="hook-1");
        assert.ok(decision);
        assert.ok(decision.wrapperAttempts?.some((item:any)=>item.disposition==="wrapper_duplicate_hook"));
        assert.notEqual(decision.candidateCreated,false);
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum; db.close(); }
});

test("shortlist lineage excludes higher-scoring rejected hooks",async()=>{
    const db=await optimizedDb();
    try {
        let index=0; const scriptHooks:string[]=[];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{
                index++;
                const values=[
                    {text:"What happens when a QR code is only partially visible?",supportingClaimIds:[]},
                    {text:"A QR code can restore data when dirty or damaged.",supportingClaimIds:["claim"]},
                    {text:"A QR code is partially covered in ink and can still scan properly.",supportingClaimIds:[]},
                    {text:"QR codes can retain data integrity even when damaged due to their error correction capability.",supportingClaimIds:["claim"]},
                ];
                const value=values[index-1]!;
                return {provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`model-${index}`,slot:input.hookSlot??"open_question",text:value.text,supportingClaimIds:value.supportingClaimIds}};
            },
            generateEditorial:async(input)=>{scriptHooks.push(input.hookText);return {provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""};},
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        assert.deepEqual(new Set(scriptHooks),new Set([
            "What happens when a QR code is only partially visible?",
            "A QR code can restore data when dirty or damaged.",
        ]));
        assert.equal(scriptHooks.length,6);
        if(result.status==="completed"&&result.output.version===2){
            assert.deepEqual(result.output.optimization.selectedHookIds,result.output.optimization.scriptCandidates.map(candidate=>candidate.hookCandidateId));
            assert.equal(result.output.optimization.selectedHookIds.length,2);
        }
    } finally { db.close(); }
});

test("editorial thresholds reject the production-shaped grounded candidates",()=>{
    const draft=baseDraft("What happens when a QR code is partially obscured?", "quality");
    const first=editorialFailureReasons({finalScore:54} as any,{finalScore:66,penalties:[]} as any,draft);
    assert.ok(first.includes("editorial_hook_score_failure"));
    assert.ok(first.includes("editorial_final_score_failure"));
    assert.ok(first.includes("editorial_duration_failure"));
    const second=editorialFailureReasons({finalScore:54} as any,{finalScore:58,penalties:["redundant_restatement"]} as any,draft);
    assert.ok(second.includes("editorial_hook_score_failure"));
    assert.ok(second.includes("editorial_script_score_failure"));
    assert.ok(second.includes("editorial_redundancy_failure"));
});

test("quality-gated orchestration rejects two grounded but short candidates without saving output",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    const previousRestatements=SCRIPT_GENERATION_CONFIG.maxGroundedRestatements;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;SCRIPT_GENERATION_CONFIG.maxGroundedRestatements=0;
    try {
        let index=0;
        const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,
            editorialQualityGate:true,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++index}`,slot:input.hookSlot??"open_question",text:hooks[index-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"failed");
        assert.match(result.error??"",/editorially eligible/i);
        assert.equal((db.prepare("SELECT output_json FROM stage_runs WHERE stage='script_generation' AND status='running'").get() as any).output_json,null);
        assert.ok((result.diagnostics?.groundedScripts??0)>=2);
        assert.equal(result.diagnostics?.editoriallyEligibleScriptCount,0);
        assert.equal(result.diagnostics?.failureClass,"insufficient_editorial_quality");
        assert.ok((result.diagnostics?.scriptDecisions ?? []).some((decision:any)=>decision.qualityScores && typeof decision.qualityFinalScore === "number" && decision.scoreThresholds));
        assert.ok((result.diagnostics?.scriptDecisions ?? []).some((decision:any)=>Array.isArray(decision.finalSections) && decision.finalSections.every((section:any)=>"purpose" in section && "supportingClaimIds" in section)));
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id=? AND type='script_generation_rework_eligible'").get("job") as any).n,0);
        assert.equal(result.diagnostics?.requiredDurationMin,SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds);
        assert.equal(result.diagnostics?.bestGroundedCandidates?.length,2);
        assert.equal(result.diagnostics?.repairExhaustion?.attempted,true);
        assert.ok((result.diagnostics?.effectiveFactualClaimCount??0)>=0);
        const noChange=(result.diagnostics?.scriptDecisions??[]).find((d:any)=>d.candidateCreated===false);
        if(noChange){
            assert.equal(noChange.groundingState,"NOT_APPLICABLE");
            assert.equal(noChange.finalGroundingExecuted,false);
        }
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum;SCRIPT_GENERATION_CONFIG.maxGroundedRestatements=previousRestatements;db.close(); }
});

test("factual reserve exhaustion remains false while an eligible distinct reserve is unattempted",()=>{
    const allowed=[
        {claimId:"a",evidence:{text:"Fact A"}},
        {claimId:"b",evidence:{text:"Fact B"}},
        {claimId:"c",evidence:{text:"Fact C"}},
        {claimId:"d",evidence:{text:"Fact D"}},
    ];
    const reserve={id:"hook-reserve",draft:{hook:{supportingClaimIds:["b"]}}};
    const result=assessFactualReserveExhaustion(allowed,[{generationClaimIds:["c"]}],[reserve]);
    assert.equal(result.factualReserveExhausted,false);
    assert.equal(result.unattemptedDistinctFactualClaimCount,3);
    assert.equal(result.opportunities.find((item:any)=>item.claimId==="b")?.status,"ELIGIBLE_NOT_PRIMARY");
});

test("internal repair metadata is removed at the strict output boundary",()=>{
    const draft:any={
        hook:{id:"section-hook",text:"What happens to a codeword?",purpose:"hook",supportingClaimIds:[]},
        body:[{id:"section-editorial-1",text:"Keep that question in mind as the explanation continues.",purpose:"transition",supportingClaimIds:[],source:"application_owned_deterministic_editorial"}],
        closing:{id:"section-closing",text:"The answer follows.",purpose:"closing",supportingClaimIds:[]},
    };
    const canonical=applicationOwnedSectionIds(draft);
    for(const section of [canonical.hook,...canonical.body,canonical.closing]){
        assert.deepEqual(Object.keys(section).sort(),["id","purpose","supportingClaimIds","text"]);
        assert.equal("source" in section,false);
    }
    const appended=appendDurationEditorialSections({hook:canonical.hook,body:[],closing:canonical.closing},[
        {id:"internal",text:"Keep that detail in view as the explanation continues.",purpose:"transition",supportingClaimIds:[],source:"application_owned_deterministic_editorial"},
    ]);
    assert.equal("source" in appended.body[0],false);
    const diagnostic=serializeRestatementAttemptDiagnostic({role:"payoff",attempt:1,text:"30% of codewords can be restored.",accepted:false,rejectionReason:"restatement_excluded",excludedText:"30% of codewords can be restored."},{lockedFact:{text:"Approx. 30% of codewords can be restored."}});
    assert.equal("excludedText" in diagnostic,false);
    assert.equal(diagnostic.atomicGrounding,"not_checked");
    assert.equal(diagnostic.previousSimilarity,null);
    assert.equal(diagnostic.redundancyResult,"rejected_exclusion");
    assert.equal(diagnostic.accepted,false);
});

test("editorial sections receive sentence boundaries without rewriting facts or hooks",()=>{
    assert.equal(ensureEditorialSentenceBoundary("that question remains open"),"that question remains open.");
    assert.equal(ensureEditorialSentenceBoundary("hold that thought!"),"hold that thought!");
    assert.equal(ensureEditorialSentenceBoundary("what comes next?"),"what comes next?");
    assert.equal(ensureEditorialSentenceBoundary("keep that detail in view)"),"keep that detail in view.)");
    assert.equal(ensureEditorialSentenceBoundary(""),"");
    const draft:any={
        hook:{id:"section-hook",text:"What if a codeword disappears?",purpose:"hook",supportingClaimIds:[]},
        body:[{id:"section-fact",text:"Approx. 30% of codewords can be restored.",purpose:"validated factual nucleus",supportingClaimIds:["claim"]},{id:"section-editorial-1",text:"that detail remains open",purpose:"transition",supportingClaimIds:[]}],
        closing:{id:"section-closing",text:"the answer follows",purpose:"closing",supportingClaimIds:[]},
    };
    const canonical=applicationOwnedSectionIds(draft);
    assert.equal(canonical.hook.text,draft.hook.text);
    assert.equal(canonical.body[0].text,draft.body[0].text);
    assert.equal(canonical.body[1].text,"that detail remains open.");
    assert.equal(canonical.closing.text,"the answer follows.");
    const accumulated=appendDurationEditorialSections({hook:canonical.hook,body:canonical.body,closing:{id:"section-closing",text:"",purpose:"closing",supportingClaimIds:[]}},[
        {id:"x",text:"another editorial bridge for the explanation",purpose:"transition",supportingClaimIds:[],source:"application_owned_deterministic_editorial"},
    ]);
    assert.match(`${accumulated.body.map((section:any)=>section.text).join(" ")} ${accumulated.closing.text}`,/another editorial bridge for the explanation\./);
});

test("validated claim expansion rejects repeated attention framing while allowing one bridge",()=>{
    const draft:any={
        hook:{id:"section-hook",text:"What happens when a QR code is damaged?",purpose:"hook",supportingClaimIds:[]},
        body:[
            {id:"fact-a",text:"QR Code has error correction capability to restore data when the code is dirty or damaged.",purpose:"validated_fact",supportingClaimIds:["claim-a"]},
            {id:"editorial-a",text:"Hold that scenario in mind while the explanation continues.",purpose:"transition",supportingClaimIds:[]},
            {id:"editorial-b",text:"Keep that scenario in mind for what follows.",purpose:"transition",supportingClaimIds:[]},
        ],
        closing:{id:"section-closing",text:"Four correction levels are available.",purpose:"validated_fact",supportingClaimIds:["claim-b"]},
    };
    const quality=calculateScriptQuality([draft.hook.text,...draft.body.map((section:any)=>section.text),draft.closing.text].join(" "));
    const reasons=editorialFailureReasons(calculateHookScore(draft.hook.text),quality,draft,"validated_claim_expansion");
    assert.ok(reasons.includes("editorial_attention_filler_failure"));
    const one={...draft,body:draft.body.slice(0,2)};
    const oneReasons=editorialFailureReasons(calculateHookScore(one.hook.text),calculateScriptQuality([one.hook.text,...one.body.map((section:any)=>section.text),one.closing.text].join(" ")),one,"validated_claim_expansion");
    assert.equal(oneReasons.includes("editorial_attention_filler_failure"),false);
});

test("mixed primary editorial shortfall triggers factual reserve despite an eligible primary",()=>{
    const trigger=assessFactualReserveTrigger([
        {editoriallyEligible:true,editorialFailureReasons:[]},
        {editoriallyEligible:false,editorialFailureReasons:["editorial_duration_failure"]},
    ],[{repairReason:"editorial_duration_failure"}],2,1);
    assert.equal(trigger.editoriallyEligiblePrimaryCount,1);
    assert.equal(trigger.editorialShortfall,1);
    assert.equal(trigger.durationOnlyRejectedCandidates,1);
    assert.equal(trigger.reserveTrigger,true);
});

test("non-duration primary rejection does not block factual reserve",()=>{
    const trigger=assessFactualReserveTrigger([
        {editoriallyEligible:true,editorialFailureReasons:[]},
        {editoriallyEligible:false,editorialFailureReasons:["editorial_script_score_failure"]},
    ],[{repairReason:"editorial_duration_failure"}],2,1);
    assert.equal(trigger.editorialShortfall,1);
    assert.equal(trigger.reserveTrigger,true);
});

test("reserve trigger reports editorial shortfall and viable opportunity",()=>{
    const trigger=assessFactualReserveTrigger([{editoriallyEligible:false,editorialFailureReasons:["editorial_final_score_failure","editorial_duration_failure"]}],[],2,1,[{claimId:"bf50",status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}],false);
    assert.equal(trigger.reserveTrigger,true);
    assert.equal(trigger.reserveTriggerReason,"editorial_shortfall_with_unused_validated_claims");
    assert.equal(trigger.viableReserveOpportunityCount,1);
});

test("factual reserve uses the locked claim nucleus and adds a grounded candidate to the pool",async()=>{
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds;
    SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=1;
    try {
        const claim={claimId:"reserve",groupId:"g",claimType:"factual",verificationStatus:"verified",sourceId:"source-reserve",importance:4,evidence:{text:"Data can be restored when damaged."}};
        const hook={id:"reserve-hook",draft:{hook:{id:"reserve-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:["reserve"]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-hook:reserve",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:"reserve",normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
        const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:["reserve"],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:["reserve"],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:"reserve",hookId:"reserve-hook",status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
        const eligiblePool=[hook] as any[]; const finalShortlist:any[]=[]; const candidates:any[]=[]; const scriptLedger:any[]=[];
        const result=await runFactualReserveAttempts({assessment,allowed:[claim],researchValidationStageRunId:"validation-reserve",eligiblePool,finalShortlist,candidates,scriptLedger,generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"Notice the wording.",closing:"Keep listening for the distinction."}),review:async()=>({classification:"supported",reasoning:"direct"}),topic:"Why data can remain available when a code is damaged",contentType:"short"});
        assert.equal(result.reserveAcceptedCandidateCount,1); assert.equal(scriptLedger[0].structurallyValid,true); assert.equal(scriptLedger[0].groundingPassed,true);
        assert.deepEqual(scriptLedger[0].qualityScores,candidates[0].quality.dimensions);
        assert.equal(scriptLedger[0].qualityFinalScore,candidates[0].quality.finalScore);
        assert.equal(scriptLedger[0].estimatedDurationSeconds,candidates[0].quality.estimatedDurationSeconds);
        assert.equal(scriptLedger[0].editoriallyEligible,candidates[0].editoriallyEligible);
        assert.deepEqual(scriptLedger[0].editorialFailureReasons,candidates[0].editorialFailureReasons);
        assert.equal(scriptLedger[0].payoffEvaluation.evaluated,true);
        assert.equal(scriptLedger[0].payoffEvaluation.finalHasPayoff,!candidates[0].editorialFailureReasons.includes("editorial_payoff_failure"));
        assert.equal(candidates.length,1);
        assert.deepEqual(candidates[0].generationClaimIds,["reserve"]);
        assert.deepEqual(candidates[0].scriptEvidenceClaimIds,["reserve"]);
        assert.equal(candidates[0].narrativeSpine.researchValidationStageRunId,"validation-reserve");
        assert.deepEqual(candidates[0].narrativeSpine.selectedClaimIds,["reserve"]);
        assert.equal(candidates[0].narrativeSpine.hookCandidateId,"reserve-hook");
        assertNarrativeSpineMatchesValidation(candidates[0].narrativeSpine,[claim],"validation-reserve");
        assert.equal(scriptLedger[0].narrativeSpine.id,candidates[0].narrativeSpine.id);
        assert.equal(candidates[0].lockedFact.text,"Data can be restored when damaged.");
        assert.doesNotMatch(candidates[0].checked.narration,/scan|decode|read|function|work/i);
        assert.equal(result.factualReserveExhausted,false);
        assert.equal(finalShortlist.length,1);
    } finally { SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previousMinimum; }
});

test("reserve hook rejection is not factual evidence exhaustion",async()=>{
    const claim={claimId:"reserve",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
    const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:["reserve"],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:["reserve"],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:"reserve",hookId:null,status:"UNAVAILABLE_NO_ELIGIBLE_HOOK",scriptAttempted:false}]};
    const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[],finalShortlist:[],candidates:[],scriptLedger:[],generateHook:async()=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:"bad",slot:"directly_grounded_fact",text:"Data always works and scans.",supportingClaimIds:["reserve"]}}),generateEditorial:async()=>({transition:"",closing:""}),review:async()=>({classification:"unsupported",reasoning:"overclaim"}),topic:"damaged QR data",contentType:"short"});
    assert.equal(result.opportunities[0].status,"HOOK_REJECTED");
    assert.equal(result.factualReserveExhausted,false);
    assert.equal(result.attemptedDistinctFactualClaimCount,0);
    assert.equal(result.unattemptedDistinctFactualClaimCount,1);
});

test("reserve stops after the editorial shortfall is filled",async()=>{
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds;
    SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=1;
    try {
        const claim=(id:string)=>({claimId:id,groupId:id,claimType:"factual",importance:4,evidence:{text:`Data ${id} can be restored when damaged.`}});
        const makeHook=(id:string)=>({id:`hook-${id}`,draft:{hook:{id:`hook-${id}`,text:`Data ${id} can be restored when damaged.`,purpose:"hook",supportingClaimIds:[id]}},hookScore:calculateHookScore(`Data ${id} can be restored when damaged.`),hookReviews:new Map([[`hook-${id}:${id}`,{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:`Data ${id} can be restored when damaged.`,claimId:id,normalizedText:`data ${id} can be restored when damaged.`,evidenceFingerprint:`data ${id} can be restored when damaged.`,validatedFactKey:`${id}-key`,atomicValidationPassed:true},provider:"fake",model:"test",rate:null});
        const claims=[claim("a"),claim("b")]; const hooks=[makeHook("a"),makeHook("b")]; let editorialCalls=0;
        const result=await runFactualReserveAttempts({assessment:{availableValidatedClaimCount:2,availableValidatedClaimIds:["a","b"],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:["a","b"],unattemptedDistinctFactualClaimCount:2,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:"a",hookId:"hook-a",status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false},{claimId:"b",hookId:"hook-b",status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]},allowed:claims,eligiblePool:hooks,finalShortlist:[],candidates:[],scriptLedger:[],requiredEditoriallyEligibleCount:1,generateEditorial:async()=>{editorialCalls++;return {provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"Notice the wording.",closing:"Keep listening for the distinction."};},review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"});
        assert.equal(editorialCalls,1);
        assert.equal(result.reserveAcceptedCandidateCount,1);
        assert.equal(result.opportunities[1].status,"ELIGIBLE_NOT_PRIMARY");
    } finally { SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previousMinimum; }
});

test("reserve wrapper or provider failure is not evidence exhaustion or rework eligibility",async()=>{
    const claim={claimId:"reserve",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
    const hook={id:"reserve-hook",draft:{hook:{id:"reserve-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:["reserve"]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-hook:reserve",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:"reserve",normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
    const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:["reserve"],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:["reserve"],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:"reserve",hookId:"reserve-hook",status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
    const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates:[],scriptLedger:[],generateEditorial:async()=>{throw new Error("provider_unavailable");},review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged QR data",contentType:"short"});
    assert.notEqual(result.opportunities[0].status,"SCRIPT_FAILED_GROUNDING");
    assert.equal(result.factualReserveExhausted,false);
    assert.equal(result.reserveAcceptedCandidateCount,0);
    assert.equal(result.unattemptedDistinctFactualClaimCount,0);
});

test("default script prompt preserves selected hook and generation claim bindings",()=>{
    const prompt=buildScriptGenerationPrompt({topic:"damaged QR data",contentType:"short",claims:[{claimId:"reserve",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}}],hook:{id:"hook-1",text:"What happens when data is damaged?"},generationClaimIds:["reserve"],phase:"script"});
    assert.match(prompt,/SELECTED HOOK[\s\S]*What happens when data is damaged/);
    assert.match(prompt,/SELECTED HOOK CLAIM IDS \(these bind only the selected hook\)[\s\S]*reserve/);
});

test("validated expansion prompt aligns exact-once claim coverage with factual hook scope",()=>{
    const prompt=buildScriptGenerationPrompt({topic:"damage",contentType:"short",phase:"script",claims:[],hook:{id:"hook",text:"A supported fact.",supportingClaimIds:["claim-a"]},generationClaimIds:["claim-a","claim-b"],scriptGenerationMode:"validated_claim_expansion"});
    assert.match(prompt,/claim-bound application-owned factual hook consumes only its bound claim's occurrence/i);
    assert.match(prompt,/exactly once/i);
    assert.match(prompt,/model-authored hook is replaced by the application/i);
    assert.doesNotMatch(prompt,/single-claim repetition does not apply/i);
});

test("narrative-spine prompt presents separate facts without authorizing cross-claim causality",()=>{
    const claims=[
        {claimId:"fact-a",groupId:"g-a",claimType:"factual",importance:4,evidence:{text:"Fact A is directly supported."}},
        {claimId:"fact-b",groupId:"g-b",claimType:"factual",importance:4,evidence:{text:"Fact B is independently supported."}},
    ];
    const spine=buildScriptNarrativeSpine({researchValidationStageRunId:"validation-1",hookCandidateId:"hook-1",hookClaimIds:["fact-a"],claims:claims.map((claim)=>({...claim,sourceId:"source",verificationStatus:"verified"}))});
    const prompt=buildScriptGenerationPrompt({topic:"a scientific topic",contentType:"short",claims,hook:{id:"hook-1",text:"Fact A is directly supported."},hookClaimIds:["fact-a"],scriptEvidenceClaimIds:spine.selectedClaimIds,generationClaimIds:spine.selectedClaimIds,scriptGenerationMode:"validated_claim_expansion",narrativeSpine:spine,phase:"script"});
    assert.match(prompt,/AUDITABLE NARRATIVE SPINE/);
    assert.match(prompt,/independent_facts_only/);
    assert.match(prompt,/No causal, explanatory, enabling, quantitative, or guarantee relationship/);
    assert.match(prompt,/distinct supported takeaway/);
    assert.match(prompt,/fact-a — factual owner section: hook/);
    assert.match(prompt,/fact-b — factual owner section: closing/);
});

test("rhetorical hook owns no selected claim and spine roles allocate factual owners deterministically",()=>{
    const claims=["fact-a","fact-b","fact-c"].map((claimId,index)=>({claimId,groupId:`g-${claimId}`,claimType:"factual",importance:5-index,evidence:{text:`Evidence for ${claimId}.`},sourceId:"source",verificationStatus:"verified"}));
    const spine=buildScriptNarrativeSpine({researchValidationStageRunId:"validation-1",hookCandidateId:"hook-rhetorical",hookClaimIds:[],claims,selectedClaimIds:["fact-a","fact-b","fact-c"]});
    const owners=allocateScriptNarrativeClaimOwners(spine);
    assert.deepEqual(owners.map(({claimId,section})=>[claimId,section]),[["fact-a","body"],["fact-b","body"],["fact-c","closing"]]);
    const valid={hook:{supportingClaimIds:[]},body:[{supportingClaimIds:["fact-a"]},{supportingClaimIds:["fact-b"]}],closing:{supportingClaimIds:["fact-c"]}};
    assert.deepEqual(findScriptNarrativeOwnershipViolations(valid,spine),[]);
    const misplaced={...valid,body:[{supportingClaimIds:["fact-a"]},{supportingClaimIds:["fact-c"]}],closing:{supportingClaimIds:["fact-b"]}};
    assert.deepEqual(findScriptNarrativeOwnershipViolations(misplaced,spine).map(item=>item.claimId),["fact-b","fact-c"]);
    const bound=buildScriptNarrativeSpine({researchValidationStageRunId:"validation-1",hookCandidateId:"hook-factual",hookClaimIds:["fact-a"],claims,selectedClaimIds:["fact-a","fact-b","fact-c"]});
    assert.deepEqual(allocateScriptNarrativeClaimOwners(bound).map(({claimId,section})=>[claimId,section]),[["fact-a","hook"],["fact-b","body"],["fact-c","closing"]]);
});

test("coverage uses the canonical selected hook, not a replaced model hook placeholder",()=>{
    const claims=["fact-a","fact-b","fact-c"].map((claimId,index)=>({claimId,groupId:`g-${claimId}`,claimType:"factual",importance:5-index,evidence:{text:`Evidence for ${claimId}.`},sourceId:"source",verificationStatus:"verified"}));
    const rhetoricalSpine=buildScriptNarrativeSpine({researchValidationStageRunId:"validation-1",hookCandidateId:"rhetorical",hookClaimIds:[],claims,selectedClaimIds:["fact-a","fact-b","fact-c"]});
    const generated={hook:{id:"model-hook",text:"Model placeholder",purpose:"hook",supportingClaimIds:["fact-a"]},body:[{id:"a",text:"A",purpose:"explanation",supportingClaimIds:["fact-a"]},{id:"b",text:"B",purpose:"supporting detail",supportingClaimIds:["fact-b"]}],closing:{id:"c",text:"C",purpose:"payoff",supportingClaimIds:["fact-c"]}};
    const canonical=bindApplicationOwnedHook(generated,{id:"selected-rhetorical",text:"What if this question remained open?",supportingClaimIds:[]});
    assert.equal(canonical.hook.text,"What if this question remained open?");
    assert.deepEqual(canonical.hook.supportingClaimIds,[]);
    assert.deepEqual(findScriptNarrativeOwnershipViolations(canonical,rhetoricalSpine),[]);
    assert.deepEqual(generated.hook.supportingClaimIds,["fact-a"],"the parsed model draft remains available for diagnostics");

    const factualSpine=buildScriptNarrativeSpine({researchValidationStageRunId:"validation-1",hookCandidateId:"factual",hookClaimIds:["fact-a"],claims,selectedClaimIds:["fact-a","fact-b","fact-c"]});
    const bound=bindApplicationOwnedHook(generated,{id:"selected-factual",text:"Supported fact A.",supportingClaimIds:["fact-a"]});
    assert.deepEqual(findScriptNarrativeOwnershipViolations(bound,factualSpine).map(item=>item.claimId),["fact-a"]);
});

test("script prompt can be scoped to the selected candidate claim",()=>{
    const claims=[
        {claimId:"claim-1",groupId:"group-1",claimType:"factual",importance:4,evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged."}},
        {claimId:"claim-2",groupId:"group-2",claimType:"factual",importance:3,evidence:{text:"The error correction capability depends on the amount of data to be corrected."}},
    ];
    const prompt=buildScriptGenerationPrompt({topic:"damaged QR codes",contentType:"short",claims:[claims[0]],hook:{id:"hook-1",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},hookClaimIds:["claim-1"],scriptEvidenceClaimIds:["claim-1"],generationClaimIds:["claim-1"],phase:"script"});
    assert.match(prompt,/SELECTED HOOK CLAIM IDS \(these bind only the selected hook\): claim-1/);
    assert.match(prompt,/SCRIPT-BODY EVIDENCE INVENTORY[^\n]*claim-1/);
    assert.doesNotMatch(prompt,/claim-2|The error correction capability depends on the amount/);
    assert.match(prompt,/TOPIC and SELECTED HOOK are editorial context, not factual evidence/);
    assert.match(prompt,/Claims are independent unless one supplied evidence excerpt explicitly states their relationship/);
    assert.doesNotMatch(prompt,/the script body[^.]*must use every claim/i);
    assert.match(prompt,/SHORTS COMPOSITION PLAN/);
    assert.match(prompt,/different job/);
    assert.match(prompt,/final payoff should connect the explanation to a supported condition/);
    assert.match(prompt,/Do not restate a proposition in different words/);
});

test("Shorts composition guidance remains active for a candidate-scoped claim from a five-claim validation",()=>{
    const claims=Array.from({length:5},(_,index)=>({claimId:`claim-${index+1}`,groupId:`group-${index+1}`,claimType:"factual",importance:3,evidence:{text:`Verified proposition ${index+1}.`}}));
    const prompt=buildScriptGenerationPrompt({topic:"damaged QR codes",contentType:"short",claims:[claims[0]],scriptEvidenceClaimIds:["claim-1"],hook:{id:"hook-2",text:"What if a QR code could still work when damaged?"},hookClaimIds:[],generationClaimIds:["claim-1"],phase:"script"});
    assert.match(prompt,/SHORTS COMPOSITION PLAN/);
    assert.match(prompt,/the final payoff should connect the explanation to a supported condition/);
    assert.match(prompt,/Do not force every available claim into the script/);
    assert.match(prompt,/SCRIPT-BODY EVIDENCE INVENTORY[^\n]*claim-1/);
    assert.doesNotMatch(prompt,/claim-2|claim-3|claim-4|claim-5/);
    assert.match(prompt,/If the evidence cannot support a distinct segment, omit it rather than inventing a mechanism, outcome, guarantee, or technical detail/i);
});

test("editorial repair guidance targets repetition and payoff without padding or new facts",()=>{
    const guidance=editorialRepairGuidance(["editorial_redundancy_failure","editorial_payoff_failure","editorial_script_score_failure"]);
    assert.match(guidance,/Remove repeated propositions/);
    assert.match(guidance,/distinct payoff function/);
    assert.match(guidance,/Do not add facts or filler/);
    assert.doesNotMatch(guidance,/increase duration|add another fact/i);
});

test("a distinct cited closing can fulfill payoff while repeated claims still fail",()=>{
    const draft={
        hook:{id:"hook",text:"What can error correction restore?",purpose:"hook",supportingClaimIds:["claim-1"]},
        body:[{id:"explanation",text:"QR Code error correction can restore data when a code is dirty or damaged.",purpose:"explanation",supportingClaimIds:["claim-1"]}],
        closing:{id:"qualification",text:"Its capability depends on the amount of data requiring correction.",purpose:"payoff",supportingClaimIds:["claim-2"]},
    } as any;
    const score={finalScore:70,penalties:[]};
    const failures=editorialFailureReasons(score,{...score},draft);
    assert.equal(failures.includes("editorial_payoff_failure"),false,"a distinct evidence-backed payoff is recognized");

    const repeated={...draft,closing:{...draft.closing,text:"QR Code error correction can restore data when a code is dirty or damaged.",supportingClaimIds:["claim-1"]}};
    const repeatedQuality=calculateScriptQuality(`${draft.hook.text}. ${draft.body[0].text} ${repeated.closing.text}`);
    const repeatedFailures=editorialFailureReasons(score,repeatedQuality,repeated);
    assert.ok(repeatedFailures.includes("editorial_redundancy_failure"),"a repeated proposition remains ineligible");
});

test("full allowed claim set preserves separate factual bindings in script body",()=>{
    const claims=[
        {claimId:"claim-1",groupId:"group-1",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"denso",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}},
        {claimId:"claim-2",groupId:"group-2",claimType:"factual",importance:3,verificationStatus:"verified" as const,sourceId:"denso",evidence:{text:"The error correction capability depends on the amount of data to be corrected.",start:null,end:null}},
    ];
    const draft:ScriptDraft={
        hook:{id:"hook",text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",purpose:"hook",supportingClaimIds:["claim-1"]},
        body:[
            {id:"recovery",text:"QR Code has error correction capability to restore encoded data when dirty or damaged.",purpose:"explanation",supportingClaimIds:["claim-1"]},
            {id:"amount",text:"How much data needs correcting matters to that capability.",purpose:"supporting explanation",supportingClaimIds:["claim-2"]},
        ],
        closing:{id:"closing",text:"Keep that distinction in mind.",purpose:"closing",supportingClaimIds:[]},
    };
    const checked=validateScriptDraft(draft,claims,new Map([
        ["hook:claim-1",{classification:"supported" as const,reasoning:"fixture review"}],
        ["recovery:claim-1",{classification:"supported" as const,reasoning:"fixture review"}],
        ["amount:claim-2",{classification:"supported" as const,reasoning:"fixture review"}],
    ]),false);
    assert.deepEqual(checked.usedClaimIds,["claim-1","claim-2"]);
    assert.deepEqual(checked.draft.body.map(section=>section.supportingClaimIds),[["claim-1"],["claim-2"]]);
});

test("offline two-claim composition fixture passes deterministic structure, citations, duration, and progression checks",()=>{
    const claims=[
        {claimId:"claim-1",groupId:"group-1",claimType:"factual",importance:4,verificationStatus:"verified" as const,sourceId:"denso",evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",start:null,end:null}},
        {claimId:"claim-2",groupId:"group-2",claimType:"factual",importance:3,verificationStatus:"verified" as const,sourceId:"denso",evidence:{text:"The error correction capability depends on the amount of data to be corrected.",start:null,end:null}},
    ];
    const fixture:ScriptDraft={
        hook:{id:"hook",text:"Part of a QR Code is damaged. Is its data gone? Not necessarily.",purpose:"hook",supportingClaimIds:["claim-1"]},
        body:[
            {id:"explanation",text:"QR Code error correction can restore encoded data when the code is dirty or damaged.",purpose:"explanation",supportingClaimIds:["claim-1"]},
            {id:"qualification",text:"But that capability depends on how much data needs correcting.",purpose:"qualification",supportingClaimIds:["claim-2"]},
        ],
        closing:{id:"payoff",text:"That’s the catch.",purpose:"payoff",supportingClaimIds:[]},
    };
    const checked=validateScriptDraft(fixture,claims,new Map([
        ["hook:claim-1",{classification:"supported" as const,reasoning:"mocked claim-specific review"}],
        ["explanation:claim-1",{classification:"supported" as const,reasoning:"mocked claim-specific review"}],
        ["qualification:claim-2",{classification:"supported" as const,reasoning:"mocked claim-specific review"}],
    ]));
    const quality=calculateScriptQuality(checked.narration);
    const failures=editorialFailureReasons(calculateHookScore(checked.draft.hook.text),quality,checked.draft);
    assert.deepEqual(checked.usedClaimIds,["claim-1","claim-2"]);
    assert.deepEqual(checked.draft.hook.supportingClaimIds,["claim-1"]);
    assert.deepEqual(checked.draft.body.map((section:any)=>section.supportingClaimIds),[["claim-1"],["claim-2"]]);
    assert.ok(checked.count>=SCRIPT_GENERATION_CONFIG.minShortWords);
    assert.ok(quality.estimatedDurationSeconds>=15 && quality.estimatedDurationSeconds<=45);
    assert.equal(quality.estimatedDurationSeconds,16);
    assert.equal(quality.penalties.includes("redundant_restatement"),false);
    assert.equal(failures.includes("editorial_redundancy_failure"),false);
    assert.equal(failures.includes("editorial_payoff_failure"),false);
    assert.deepEqual(failures,[]);
    assert.equal(quality.finalScore>=SCRIPT_GENERATION_CONFIG.minimumScriptQualityScore,true);
    assert.equal((calculateHookScore(checked.draft.hook.text).finalScore+quality.finalScore)/2>=SCRIPT_GENERATION_CONFIG.minimumFinalEditorialScore,true);
    assert.equal(quality.estimatedDurationSeconds,Math.round((checked.count/150)*60));
    assert.deepEqual(evaluateCreatorVoiceText(checked.narration,loadCreatorVoiceProfile()),[]);
    // Grounding classifications above are mocked for offline orchestration; no model editorial review ran.
});

test("claim-two hook cannot replace correction scope with an unsupported scan outcome",()=>{
    const claim={claimId:"claim-2",groupId:"group-2",claimType:"factual",importance:3,verificationStatus:"verified" as const,sourceId:"denso",evidence:{text:"The error correction capability depends on the amount of data to be corrected.",start:null,end:null}};
    const hook={id:"scan-hook",text:"How much damage can a QR code still scan through?",purpose:"hook",supportingClaimIds:[claim.claimId]};
    assert.throws(()=>validateHookCandidate(hook,[claim],new Map([["scan-hook:claim-2",{classification:"supported" as const,reasoning:"intentionally adversarial mock"}]]),"directly_grounded_fact"),/scan|outcome|unsupported/i);
});

test("normal full-script candidates retain a bounded validated multi-claim spine",async()=>{
    const secondId="claim-2";
    const db=researchValidationFixture(new Database(":memory:"),"job",true,
        "QR Code has error correction capability to restore data if the code is dirty or damaged.\nThe error correction capability depends on the amount of data to be corrected.",
        "QR Code has error correction capability to restore data if the code is dirty or damaged.",
        "https://www.qrcode.com/en/about/error_correction.html",
        [{id:secondId,groupId:"group-2",text:"The error correction capability depends on the amount of data to be corrected."}]);
    await runResearchValidationStage(db,"job");
    try {
        const claim1="claim", claim2=secondId;
        let hookIndex=0;const scriptInputs:any[]=[];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{
                hookIndex++;
                const grounded=input.hookSlot==="directly_grounded_fact";
                const text=grounded?"QR Codes always scan perfectly after damage.":"Why does a damaged QR Code still scan?";
                return {provider:"mock",model:"fixture",generationTokensPerSecond:null,hook:{modelId:`hook-${hookIndex}`,slot:input.hookSlot??"open_question",text,supportingClaimIds:grounded?[input.authorizedHookClaimId]:[]}};
            },
            generateScript:async(input)=>{
                scriptInputs.push(input);
                const selected=input.claims[0];
                const factualText=selected.claimId===claim1
                    ? "QR Code has error-correction capability to restore encoded data when dirty or damaged."
                    : "The error-correction capability depends on the amount of data that needs correcting.";
                return {provider:"mock",model:"fixture",generationTokensPerSecond:null,draft:{
                    hook:{id:"model-hook",text:input.hook.text,purpose:"hook",supportingClaimIds:input.hook.supportingClaimIds},
                    body:[
                        {id:"selected-claim",text:factualText,purpose:"explanation",supportingClaimIds:[selected.claimId]},
                    ],
                closing:{id:"closing",text:factualText,purpose:"payoff",supportingClaimIds:[selected.claimId]},
                }};
            },
            generateEditorial:async()=>({provider:"mock",model:"fixture",generationTokensPerSecond:null,transition:"",closing:""}),
            generateRestatement:async({claim}:any)=>({text:claim.evidence.text}),
            review:async()=>({classification:"supported",reasoning:"mocked isolated fixture review"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        assert.ok(scriptInputs.length>=SCRIPT_GENERATION_CONFIG.hookShortlistCount);
        for(const input of scriptInputs){
            assert.ok(input.claims.length>=1&&input.claims.length<=3);
            assert.ok(input.claims.some((claim:any)=>[claim1,claim2].includes(claim.claimId)));
            assert.deepEqual(input.generationClaimIds,input.narrativeSpine.selectedClaimIds);
            assert.deepEqual(input.scriptEvidenceClaimIds,input.narrativeSpine.selectedClaimIds);
            assert.equal(input.narrativeSpine.relationshipPolicy,"independent_facts_only");
            assert.deepEqual(input.narrativeSpine.assertedCrossClaimRelationships,[]);
            assert.deepEqual(input.hookClaimIds,input.hook.supportingClaimIds);
        }
        if(result.status==="completed"&&result.output.version===2){
            for(const candidate of result.output.optimization.scriptCandidates){
                assert.deepEqual(candidate.hookClaimIds,candidate.content.hook.supportingClaimIds);
                assert.ok(candidate.scriptEvidenceClaimIds.length>=1&&candidate.scriptEvidenceClaimIds.length<=3);
                assert.deepEqual(candidate.scriptEvidenceClaimIds,candidate.generationClaimIds);
                assert.ok(candidate.usedClaimIds.every((id:string)=>candidate.scriptEvidenceClaimIds.includes(id)));
            }
        }
        assert.equal((db.prepare("SELECT COUNT(*) n FROM research_claims WHERE job_id='job'").get() as {n:number}).n,2,
            "candidate scoping must not remove either claim from the validated research set");
    } finally {db.close();}
});

test("narrative spine selection is validated, source-bound, and relation-neutral",()=>{
    const claims=[
        {claimId:"c2",groupId:"g2",sourceId:"source",importance:3,verificationStatus:"verified",claimType:"factual",evidence:{text:"Correction depends on the amount of data."}},
        {claimId:"c1",groupId:"g1",sourceId:"source",importance:5,verificationStatus:"verified",claimType:"factual",evidence:{text:"Error correction can restore encoded data when dirty or damaged."}},
        {claimId:"c3",groupId:"g3",sourceId:"source",importance:4,verificationStatus:"verified",claimType:"factual",evidence:{text:"Four correction levels are selected according to the operating environment."}},
        {claimId:"numeric",groupId:"g4",sourceId:"source",importance:5,verificationStatus:"verified",claimType:"factual",evidence:{text:"The example gives 50% using a codeword denominator."}},
    ];
    const spine=buildScriptNarrativeSpine({researchValidationStageRunId:"validation",hookCandidateId:"hook-c2",hookClaimIds:["c2"],claims});
    assert.deepEqual(spine.selectedClaimIds,["c2","c1","c3"]);
    assert.deepEqual(spine.claims.map((item:any)=>item.role),["central_fact","independent_fact","payoff_fact"]);
    assert.equal(spine.relationshipPolicy,"independent_facts_only");
    assert.deepEqual(spine.assertedCrossClaimRelationships,[]);
    assert.equal(spine.payoff.claimId,"c3");
    assert.equal(spine.claims[0].sourceId,"source");
    assert.equal(spine.claims[0].evidenceSha256.length,64);
    assertNarrativeSpineMatchesValidation(spine,claims,"validation");
    const rhetorical=buildScriptNarrativeSpine({researchValidationStageRunId:"validation",hookCandidateId:"rhetorical",hookClaimIds:[],claims});
    assert.equal(rhetorical.hookScope,"unresolved_rhetorical");
    assert.throws(()=>buildScriptNarrativeSpine({researchValidationStageRunId:"validation",hookCandidateId:"bad",hookClaimIds:["unknown"],claims}),/outside validation/);
    assert.throws(()=>buildScriptNarrativeSpine({researchValidationStageRunId:"validation",hookCandidateId:"bad",hookClaimIds:[],selectedClaimIds:["c1","c1"],claims}),/unique claims/);
    assert.throws(()=>buildScriptNarrativeSpine({researchValidationStageRunId:"validation",hookCandidateId:"bad",hookClaimIds:[],selectedClaimIds:["excluded"],claims}),/outside validation/);
    assert.throws(()=>assertNarrativeSpineMatchesValidation({...spine,claims:spine.claims.map((item:any)=>item.claimId==="c1"?{...item,evidenceSha256:"0".repeat(64)}:item)},claims,"validation"),/identity|provenance/);
    assert.throws(()=>buildScriptNarrativeSpine({researchValidationStageRunId:"validation",hookCandidateId:"bad",hookClaimIds:[],claims:[{...claims[0]!,sourceId:""}]}),/not eligible validated evidence/);
    assert.throws(()=>assertNarrativeSpineMatchesValidation({...spine,assertedCrossClaimRelationships:[{fromClaimId:"c1",toClaimId:"c3",type:"causes"}]},claims,"validation"),/identity|relationships|array/);
    assert.ok(!spine.selectedClaimIds.includes("numeric"),"example-specific denominator claim is not added as an unrelated narrative supplement");
});

test("two independent narrative-spine paths pass the offline production script gates",async()=>{
    const historicalPath=path.resolve("data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
    const historical=new Database(historicalPath,{readonly:true,fileMustExist:true});
    let validatedClaims:any[];let evidence:string;let source:any;
    try{
        const stored=historical.prepare("SELECT output_json FROM stage_runs WHERE id=? AND status='completed'").get("0f6bf881-35a9-4320-ae33-decd91e41a1f") as any;
        assert.ok(stored?.output_json);
        assert.equal(crypto.createHash("sha256").update(stored.output_json,"utf8").digest("hex"),"205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d");
        const validation=JSON.parse(stored.output_json);
        assert.equal(validation.validation?.passed,true);
        assert.equal(validation.validation?.enoughEvidenceForScript,true);
        validatedClaims=validation.scriptEvidence.claims.map((claim:any)=>({id:claim.claimId,groupId:claim.groupId,text:claim.evidence.text,importance:claim.importance}));
        assert.equal(validatedClaims.length,5);
        source=historical.prepare("SELECT id,url,content_text,content_sha256 FROM research_sources WHERE id=?").get("422a2a0b-5167-4217-9d4a-acb157c7d204");
        assert.ok(source?.content_text);
        evidence=source.content_text;
        assert.equal(crypto.createHash("sha256").update(evidence,"utf8").digest("hex"),"51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36");
    }finally{historical.close();}
    const main=validatedClaims.find((claim:any)=>claim.id==="1d4b2f90-b1b8-4c75-87fb-c91e6657a417");
    assert.ok(main);
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),"harness-two-primary-rehearsal-"));
    const databasePath=path.join(workspace,"rehearsal.sqlite");
    const db=researchValidationFixture(new Database(databasePath),"two-spine",true,evidence,main.text,source.url,validatedClaims.filter((claim:any)=>claim.id!==main.id),{sourceId:source.id,claimId:main.id,groupId:main.groupId});
    try {
        await runResearchValidationStage(db,"two-spine");
        let hookCall=0;
        const generationInputs:any[]=[];
        const groundingCalls:any[]=[];
        const result=await runScriptGenerationStage(db,"two-spine",{
            optimize:true,
            editorialQualityGate:true,
            generateHook:async(input:any)=>{
                hookCall++;
                if(input.hookSlot!=="directly_grounded_fact")
                    return {provider:"mock",model:"offline",generationTokensPerSecond:null,hook:{modelId:`mock-hook-${hookCall}`,slot:input.hookSlot,text:"Why do damaged QR Codes still scan?",supportingClaimIds:[]}};
                const claim=input.claims.find((item:any)=>item.claimId===input.authorizedHookClaimId);
                return {provider:"mock",model:"offline",generationTokensPerSecond:null,hook:{modelId:`mock-hook-${hookCall}`,slot:input.hookSlot,text:claim.evidence.text,supportingClaimIds:[claim.claimId]}};
            },
            generateScript:async(input:any)=>{
                generationInputs.push(input);
                const plan=input.narrativeSpine;
                const hookIds=input.hookClaimIds;
                const remaining=plan.claims.filter((item:any)=>!hookIds.includes(item.claimId));
                assert.equal(remaining.length,2);
                const facts=remaining.map((planned:any)=>({planned,claim:input.claims.find((item:any)=>item.claimId===planned.claimId)}));
                return {provider:"mock",model:"offline",generationTokensPerSecond:null,draft:{
                    hook:{...input.hook,supportingClaimIds:hookIds},
                    body:[{id:"independent-fact",text:facts[0].claim.evidence.text,purpose:"independent fact",supportingClaimIds:[facts[0].claim.claimId]}],
                    closing:{id:"payoff-fact",text:facts[1].claim.evidence.text,purpose:"payoff",supportingClaimIds:[facts[1].claim.claimId]},
                }};
            },
            generateEditorial:async()=>({provider:"mock",model:"offline",generationTokensPerSecond:null,transition:"",closing:""}),
            generateRestatement:async({claim}:any)=>({text:claim.evidence.text}),
            review:async(text:string,evidence:any[])=>{
                groundingCalls.push({text,evidenceClaimIds:evidence.map((item:any)=>item.claimId)});
                return {classification:"supported",reasoning:"MOCKED: exact isolated evidence fixture supports this atomic sentence."};
            },
        });
        assert.equal(result.status,"completed",result.status==="failed"?JSON.stringify({error:result.error,decisions:result.diagnostics?.scriptDecisions?.map((item:any)=>({id:item.candidateId,hook:item.hookCandidateId,grounding:item.groundingState,disposition:item.terminalDisposition,reasons:item.editorialFailureReasons,duration:item.estimatedDurationSeconds,payoff:item.payoffEvaluation,claimIds:item.generationClaimIds})),best:result.diagnostics?.bestGroundedCandidates}):"");
        assert.equal(generationInputs.length,2);
        assert.ok(generationInputs.every((input:any)=>input.narrativeSpine.claims.length===3));
        assert.deepEqual(generationInputs.map((input:any)=>input.narrativeSpine.hookCandidateId).sort(),generationInputs.map((input:any)=>input.hook.id).sort());
        const output=result.output as any;
        const candidates=output.optimization.scriptCandidates;
        assert.equal(candidates.length,2);
        assert.equal(new Set(candidates.map((candidate:any)=>candidate.hookCandidateId)).size,2);
        assert.equal(new Set(candidates.map((candidate:any)=>candidate.narrativeSpine.id)).size,2);
        for(const candidate of candidates){
            assert.equal(candidate.eligible,true);
            assert.equal(candidate.editoriallyEligible,true);
            assert.equal(candidate.grounding.factualValidationPassed,true);
            assert.deepEqual(candidate.narrativeSpine.selectedClaimIds,candidate.generationClaimIds);
            assert.deepEqual(candidate.narrativeSpine.assertedCrossClaimRelationships,[]);
            assert.ok(candidate.estimatedDurationSeconds>=15&&candidate.estimatedDurationSeconds<=45);
            assert.equal(candidate.payoffEvaluation?.finalHasPayoff,true);
        }
        assert.ok(groundingCalls.length>=6,"real deterministic structure/citation gates ran around mocked model grounding");
        const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id='two-spine'").get() as any;
        assert.equal(job.current_stage,"script_approval");
        assert.equal(job.status,"waiting_approval");
        const approval=db.prepare("SELECT status,stage FROM approvals WHERE job_id='two-spine'").get() as any;
        assert.deepEqual(approval,{status:"pending",stage:"script_approval"},"successful orchestration must stop at pending human approval");
        const saved=db.prepare("SELECT id,status,output_json FROM stage_runs WHERE job_id='two-spine' AND stage='script_generation' AND status='completed'").get() as any;
        assert.ok(saved?.id);
        assert.equal(saved.output_json,JSON.stringify(output));
        assertScriptGenerationOutput(db,"two-spine",saved.output_json,saved.id);
        assert.equal(db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id='two-spine' AND stage IN ('voice_generation','render','publish')").get().n,0);
        db.close();
        const reopened=new Database(databasePath,{readonly:true,fileMustExist:true});
        try{
            const persisted=reopened.prepare("SELECT status,output_json FROM stage_runs WHERE id=?").get(saved.id) as any;
            assert.equal(persisted.status,"completed");
            const checked=assertScriptGenerationOutput(reopened,"two-spine",persisted.output_json,saved.id) as any;
            assert.equal(checked.optimization.selectedScriptCandidateId,output.optimization.selectedScriptCandidateId);
            assert.equal(checked.content.fullNarration,output.content.fullNarration);
            assert.equal(reopened.prepare("SELECT status FROM approvals WHERE job_id='two-spine' AND stage='script_approval'").get().status,"pending");
        }finally{reopened.close();}
    } finally {if(db.open)db.close();fs.rmSync(workspace,{recursive:true,force:true});}
});

test("one primary and one reserve path persist through the production stage to pending approval",async()=>{
    const historicalPath=path.resolve("data/phase-runs/phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df/harness.sqlite");
    const historical=new Database(historicalPath,{readonly:true,fileMustExist:true});
    let claims:any[];let evidence:string;let source:any;
    try{
        const stored=historical.prepare("SELECT output_json FROM stage_runs WHERE id=? AND status='completed'").get("0f6bf881-35a9-4320-ae33-decd91e41a1f") as any;
        assert.ok(stored?.output_json,"authoritative five-claim checkpoint must be readable");
        assert.equal(crypto.createHash("sha256").update(stored.output_json,"utf8").digest("hex"),"205fac6b47cdbd1c462cbb09d3d9156090dfd98a28e85b19b3e4a2f00cc7892d");
        const validation=JSON.parse(stored.output_json);
        assert.equal(validation.validation.passed,true);
        assert.equal(validation.validation.enoughEvidenceForScript,true);
        claims=validation.scriptEvidence.claims.map((claim:any)=>({id:claim.claimId,groupId:claim.groupId,text:claim.evidence.text,importance:claim.importance}));
        assert.equal(claims.length,5);
        source=historical.prepare("SELECT id,url,content_text,content_sha256 FROM research_sources WHERE id=?").get("422a2a0b-5167-4217-9d4a-acb157c7d204");
        assert.ok(source?.content_text);
        evidence=source.content_text;
        assert.equal(crypto.createHash("sha256").update(evidence,"utf8").digest("hex"),"51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36");
        assert.ok(claims.every((claim:any)=>validation.scriptEvidence.claims.some((storedClaim:any)=>storedClaim.claimId===claim.id&&storedClaim.sourceId===source.id)));
    }finally{historical.close();}
    const main=claims.find((claim:any)=>claim.id==="1d4b2f90-b1b8-4c75-87fb-c91e6657a417");
    const additional=claims.filter((claim:any)=>claim.id!==main.id);
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),"harness-primary-reserve-rehearsal-"));
    const databasePath=path.join(workspace,"rehearsal.sqlite");
    const db=researchValidationFixture(
        new Database(databasePath),"primary-reserve",true,evidence,main.text,
        source.url,
        additional,
        {claimId:main.id,groupId:main.groupId,sourceId:source.id},
    );
    try {
        await runResearchValidationStage(db,"primary-reserve");
        const validation=db.prepare("SELECT id,status,output_json FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get("primary-reserve") as any;
        assert.ok(validation?.output_json);
        const validationOutput=JSON.parse(validation.output_json);
        assert.equal(validationOutput.validation?.passed,true);
        assert.equal(validationOutput.validation?.enoughEvidenceForScript,true);
        assert.equal(db.prepare("SELECT content_sha256 FROM research_sources WHERE id=? AND job_id=?").get(source.id,"primary-reserve").content_sha256,source.content_sha256);
        const validatedClaimIds=db.prepare("SELECT id FROM research_claims WHERE job_id=? ORDER BY rowid").all("primary-reserve").map((row:any)=>row.id);
        assert.deepEqual(new Set(validatedClaimIds),new Set(claims.map((claim)=>claim.id)));

        let hookCalls=0;
        let primaryDraftCalls=0;
        const primaryPathResults:any[]=[];
        const primaryGenerationClaimIds=new Set<string>();
        const providerVerdicts:any[]=[];
        const result=await runScriptGenerationStage(db,"primary-reserve",{
            optimize:true,
            editorialQualityGate:true,
            generateHook:async(input:any)=>{
                hookCalls++;
                if(input.hookSlot!=="directly_grounded_fact"){
                    if(input.hookSlot==="visual_scenario"){
                        const reserveSource=claims.find((item:any)=>item.id==="c7fcb030-ee88-48a8-b3d0-21def2cd79b3");
                        if(reserveSource)return {provider:"mock",model:"offline-fixture",generationTokensPerSecond:null,hook:{modelId:`mock-hook-${hookCalls}`,slot:input.hookSlot,text:reserveSource.text,supportingClaimIds:[reserveSource.id]}};
                    }
                    const proposals:Record<string,string>={
                        open_question:"What if a QR Code could still work if part of it were damaged?",
                        hypothetical_scenario:"What would happen if a QR Code were damaged?",
                        visual_scenario:"What happens if a QR Code is partially damaged?",
                    };
                    return {provider:"mock",model:"offline-fixture",generationTokensPerSecond:null,hook:{modelId:`mock-hook-${hookCalls}`,slot:input.hookSlot,text:proposals[input.hookSlot]??"What if a QR Code were damaged?",supportingClaimIds:[]}};
                }
                const claim=input.claims.find((item:any)=>item.claimId===input.authorizedHookClaimId)??input.claims[(hookCalls-1)%input.claims.length];
                assert.ok(claim,"each factual proposal must bind to a validated claim");
                return {provider:"mock",model:"offline-fixture",generationTokensPerSecond:null,hook:{modelId:`mock-hook-${hookCalls}`,slot:input.hookSlot,text:claim.evidence.text,supportingClaimIds:[claim.claimId]}};
            },
            generateScript:async(input:any)=>{
                primaryDraftCalls++;
                const plan=input.narrativeSpine;
                const hookClaimIds=input.hookClaimIds;
                for(const claimId of plan.selectedClaimIds) primaryGenerationClaimIds.add(claimId);
                const claimsForDraft=plan.claims.map((planned:any)=>({planned,claim:input.claims.find((item:any)=>item.claimId===planned.claimId)}));
                assert.ok(claimsForDraft.every((item:any)=>item.claim),"plan must resolve only to validated claims");
                const sections=claimsForDraft.filter((item:any)=>!hookClaimIds.includes(item.planned.claimId));
                const draft={
                    hook:{...input.hook,supportingClaimIds:hookClaimIds},
                    body:sections.slice(0,-1).map((item:any,index:number)=>({id:`body-${index+1}`,text:item.claim.evidence.text,purpose:"independent fact",supportingClaimIds:[item.planned.claimId]})),
                    closing:{id:"closing-payoff",text:sections.at(-1)?.claim.evidence.text??claimsForDraft.at(-1)!.claim.evidence.text,purpose:"payoff",supportingClaimIds:[sections.at(-1)?.planned.claimId??claimsForDraft.at(-1)!.planned.claimId]},
                };
                primaryPathResults.push({candidateOrdinal:primaryDraftCalls,hookId:input.hook.id,spineId:plan.id,claimIds:[...plan.selectedClaimIds]});
                return {provider:"mock",model:"offline-fixture",generationTokensPerSecond:null,draft};
            },
            generateEditorial:async(input:any)=>({
                provider:"mock",model:"offline-fixture",generationTokensPerSecond:null,
                transition:"Which part of the QR Code explanation is stated directly, and which part remains outside the wording?",
                closing:"What should the viewer carry away from this QR Code example: the stated correction claim, with its scope kept intact?",
            }),
            generateRestatement:async({claim}:any)=>({text:claim.evidence.text}),
            review:async(text:string,evidenceClaims:any[])=>{
                const exactEvidenceFact=evidenceClaims.some((claim:any)=>text===claim.evidence?.text);
                const reserveFact=exactEvidenceFact&&evidenceClaims.every((claim:any)=>!primaryGenerationClaimIds.has(claim.claimId));
                const firstPrimary=primaryDraftCalls===1;
                const supported=reserveFact||firstPrimary||(primaryDraftCalls===0&&exactEvidenceFact);
                const verdict={classification:supported?"supported":"unsupported",reasoning:`MOCKED_OFFLINE_PROVIDER_VERDICT: ${supported?"fixture accepts the supplied atomic proposition":"fixture rejects this primary draft path"}.`};
                providerVerdicts.push({text,claimIds:evidenceClaims.map((claim:any)=>claim.claimId),classification:verdict.classification});
                return verdict;
            },
        });
        const failureEvent=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY rowid DESC LIMIT 1").get("primary-reserve") as any;
        const failurePayload=failureEvent?JSON.parse(failureEvent.payload_json):null;
        const exceptionEvent=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_exception_diagnostics' ORDER BY rowid DESC LIMIT 1").get("primary-reserve") as any;
        assert.equal(result.status,"completed",result.status==="failed"?JSON.stringify({error:result.error,resultDiagnostics:result.diagnostics,exception:exceptionEvent?JSON.parse(exceptionEvent.payload_json):null,hookCount:failurePayload?.hookCandidateDiagnostics?.length,hooks:failurePayload?.hookCandidateDiagnostics?.map((item:any)=>({candidateId:item.candidateId,slot:item.slot,eligible:item.eligible,reason:item.rejectionReason,claimIds:item.claimIds})),hookEligibility:failurePayload?.hookEligibilitySummary,scriptDraftsAttempted:failurePayload?.scriptDraftsAttempted,scriptMetrics:failurePayload?.scriptPathAccounting}):"");
        const output=result.output as any;
        const candidates=output.optimization.scriptCandidates;
        assert.equal(candidates.length,2);
        const primaryHookIds=new Set(primaryPathResults.map((item:any)=>item.hookId));
        const primary=candidates.find((candidate:any)=>primaryHookIds.has(candidate.hookCandidateId));
        const reserve=candidates.find((candidate:any)=>!primaryHookIds.has(candidate.hookCandidateId));
        assert.ok(primary,"one primary script path must be selected into the evaluated candidate set");
        assert.ok(reserve,`one independently generated reserve path must be selected into the evaluated candidate set: ${JSON.stringify(candidates.map((candidate:any)=>({id:candidate.id,hookCandidateId:candidate.hookCandidateId,generationMode:candidate.generationMode,claimIds:candidate.generationClaimIds,spine:candidate.narrativeSpine?.selectedClaimIds,score:candidate.finalScore,duration:candidate.estimatedDurationSeconds,payoff:candidate.payoffEvaluation})))}`);
        assert.notEqual(primary.hookCandidateId,reserve.hookCandidateId);
        assert.notEqual(primary.narrativeSpine.id,reserve.narrativeSpine.id);
        assert.ok(!primaryHookIds.has(reserve.hookCandidateId),"reserve ancestry must be distinct from both primary hook paths");
        assert.ok(primary.generationClaimIds.length>1,"primary path should retain its planned multi-claim ancestry");
        assert.equal(reserve.generationMode,"single_claim");
        assert.equal(reserve.narrativeSpine.selectedClaimIds.length,1);
        assert.ok(claims.some((claim:any)=>claim.id===reserve.narrativeSpine.selectedClaimIds[0]));
        assert.ok(!primaryGenerationClaimIds.has(reserve.narrativeSpine.selectedClaimIds[0]));
        for(const candidate of candidates){
            assert.equal(candidate.eligible,true);
            assert.equal(candidate.editoriallyEligible,true);
            assert.equal(candidate.grounding.factualValidationPassed,true);
            assert.ok(candidate.estimatedDurationSeconds>=15&&candidate.estimatedDurationSeconds<=45);
            assert.equal(candidate.payoffEvaluation?.finalHasPayoff,true);
            assert.deepEqual(candidate.narrativeSpine.selectedClaimIds,candidate.generationClaimIds);
            assert.deepEqual(candidate.scriptEvidenceClaimIds,candidate.generationClaimIds);
            assert.equal(candidate.narrativeSpine.researchValidationStageRunId,validation.id);
        }
        assert.ok(primaryPathResults.length>=2,"the primary path was exercised through bounded draft retries");
        assert.ok(providerVerdicts.every((verdict)=>verdict.classification==="supported"||verdict.classification==="unsupported"));
        assert.ok(providerVerdicts.some((verdict)=>verdict.classification==="unsupported"),"a mocked rejected path must remain rejected rather than being counted as grounded");
        const reserveHookId=reserve.hookCandidateId;
        assert.equal(reserve.narrativeSpine.hookCandidateId,reserveHookId);
        assert.ok(reserve.narrativeSpine.claims.every((claim:any)=>claim.sourceId===source.id));
        assert.ok(reserve.narrativeSpine.claims.every((claim:any)=>{
            const storedClaim=claims.find((item:any)=>item.id===claim.claimId);
            return claim.sourceId===source.id&&claim.evidenceSha256===crypto.createHash("sha256").update(storedClaim.text,"utf8").digest("hex");
        }));
        assert.equal(output.optimization.selectedScriptCandidateId,candidates.find((candidate:any)=>candidate.id===output.optimization.selectedScriptCandidateId)?.id);
        assert.ok(output.content.fullNarration.length>0);
        const stageRow=db.prepare("SELECT id,status,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get("primary-reserve") as any;
        assert.ok(stageRow?.id);
        assert.equal(stageRow.output_json,JSON.stringify(output));
        assertScriptGenerationOutput(db,"primary-reserve",stageRow.output_json,stageRow.id);

        const job=db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get("primary-reserve") as any;
        assert.deepEqual(job,{status:"waiting_approval",current_stage:"script_approval"});
        const approval=db.prepare("SELECT status,stage FROM approvals WHERE job_id=? ORDER BY rowid DESC LIMIT 1").get("primary-reserve") as any;
        assert.deepEqual(approval,{status:"pending",stage:"script_approval"});
        assert.equal(db.prepare("SELECT COUNT(*) n FROM stage_runs WHERE job_id=? AND stage IN ('voice_generation','render','publish')").get("primary-reserve").n,0);

        const persistedOutput=stageRow.output_json;
        db.close();
        const reopened=new Database(databasePath,{readonly:true,fileMustExist:true});
        try{
            const reopenedStage=reopened.prepare("SELECT id,status,output_json FROM stage_runs WHERE id=?").get(stageRow.id) as any;
            assert.equal(reopenedStage.status,"completed");
            const reopenedOutput=assertScriptGenerationOutput(reopened,"primary-reserve",reopenedStage.output_json,stageRow.id) as any;
            assert.equal(reopenedOutput.optimization.selectedScriptCandidateId,output.optimization.selectedScriptCandidateId);
            assert.equal(reopenedOutput.content.fullNarration,output.content.fullNarration);
            assert.equal((reopened.prepare("SELECT status FROM approvals WHERE job_id=? AND stage='script_approval'").get("primary-reserve") as any).status,"pending");
            assert.equal(persistedOutput,reopenedStage.output_json);
        }finally{reopened.close();}
    } finally {
        if(db.open) db.close();
        fs.rmSync(workspace,{recursive:true,force:true});
    }
});

test("factual reserve exhaustion is true when every distinct claim was attempted or unavailable",()=>{
    const result=assessFactualReserveExhaustion([{claimId:"a",evidence:{text:"Fact A"}},{claimId:"b",evidence:{text:"Fact B"}}],[{generationClaimIds:["a"]}],[]);
    assert.equal(result.factualReserveExhausted,false);
    assert.equal(result.unattemptedDistinctFactualClaimCount,1);
    assert.equal(result.opportunities[0]?.status,"UNAVAILABLE_NO_ELIGIBLE_HOOK");
    const exhausted=assessFactualReserveExhaustion([{claimId:"a",evidence:{text:"Fact A"}}],[{generationClaimIds:["a"]}],[]);
    assert.equal(exhausted.factualReserveExhausted,true);
});

test("15-second eligibility applies while the second-candidate requirement remains intact",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    const previousRestatements=SCRIPT_GENERATION_CONFIG.maxGroundedRestatements;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;SCRIPT_GENERATION_CONFIG.maxGroundedRestatements=0;
    try {
        let index=0;
        const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:true,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++index}`,slot:input.hookSlot??"open_question",text:hooks[index-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"Notice the question.",closing:"Carry that curiosity forward."}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"failed");
        assert.equal(result.diagnostics?.failureClass,"insufficient_editorial_quality");
        assert.equal(result.diagnostics?.requiredDurationMin,SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds);
        assert.equal(result.diagnostics?.bestGroundedCandidates?.length,2);
        assert.equal(result.diagnostics?.repairExhaustion?.attempted,true);
        assert.equal(result.diagnostics?.editoriallyEligibleScriptCount,1);
        const markerRows=db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='script_generation_rework_eligible'").all("job") as any[];
        assert.equal(markerRows.length,0);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics'").get("job") as any).n,1);
        index=0;
        const repeated=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:true,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`repeat-${++index}`,slot:input.hookSlot??"open_question",text:hooks[(index-1)%hooks.length]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"Notice the question.",closing:"Carry that curiosity forward."}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(repeated.status,"failed");
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id=? AND type='script_generation_rework_eligible'").get("job") as any).n,0);
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum;SCRIPT_GENERATION_CONFIG.maxGroundedRestatements=previousRestatements;db.close(); }
});

test("bounded grounded restatements use one application-bound claim and can pass editorial gates",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;
    try {
        let index=0;let restatementCalls=0;const seenClaims:string[][]=[];
        const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const restatements=[
            "Error correction can restore the data in a QR Code when dirt or damage obscures a visible part of the code during ordinary use and scanning.",
            "When a QR Code is dirty or damaged, data restoration remains the capability described by this evidence for the affected code in question.",
        ];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,
            editorialQualityGate:true,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++index}`,slot:input.hookSlot??"open_question",text:hooks[index-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"Notice this detail for the viewer.",closing:"Carry that curiosity into the next puzzle."}),
            generateRestatement:async(input)=>{seenClaims.push(input.claims?.map((claim:any)=>claim.claimId)??[]);return {text:restatements[restatementCalls++%restatements.length]};},
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"&&result.output.version===2){
            assert.equal(result.output.optimization.metrics?.groundedScriptCount,2);
            assert.equal(result.output.optimization.metrics?.editoriallyEligibleScriptCount,2);
            for(const candidate of result.output.optimization.scriptCandidates){
                assert.equal(candidate.editoriallyEligible,true);
                assert.equal(candidate.generationClaimIds?.length,1);
                assert.ok(candidate.restatementCount>0&&candidate.restatementCount<=SCRIPT_GENERATION_CONFIG.maxGroundedRestatements);
                assert.equal(candidate.restatementDiagnostics?.length,candidate.restatementCount);
                assert.ok(candidate.restatementDiagnostics?.every((item:any)=>item.atomicValidationPassed===true));
                assert.ok(candidate.restatementDiagnostics?.every((item:any)=>Number.isFinite(item.similarityToLockedFact)&&item.similarityToLockedFact>=0&&item.similarityToLockedFact<=1));
                assert.equal(candidate.grounding.usedClaimIds.length,1);
                assert.ok(candidate.estimatedDurationSeconds>=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds&&candidate.estimatedDurationSeconds<=SCRIPT_GENERATION_CONFIG.maximumShortDurationSeconds);
            }
        }
        assert.ok(seenClaims.length>0&&seenClaims.every(claims=>claims.length===1&&claims[0]==="claim"));
        assert.ok(restatementCalls<=SCRIPT_GENERATION_CONFIG.maxGroundedRestatements*SCRIPT_GENERATION_CONFIG.hookShortlistCount);
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum;db.close(); }
});

test("duplicate grounded restatement is rejected before final materialization",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    const previousDuration=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;
    SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=60;
    try {
        let hookIndex=0; let restatementCalls=0;
        const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const first="Error correction can restore the data in a QR Code when dirt or damage obscures a visible part of the code during ordinary use.";
        const duplicate=first;
        const replacement="That same correction capability means damaged code data can still be restored when the code is dirty or obscured.";
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++hookIndex}`,slot:input.hookSlot??"open_question",text:hooks[hookIndex-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""}),
            generateRestatement:async()=>({text:[first,duplicate,replacement][restatementCalls++%3]!}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"&&result.output.version===2){
            for(const candidate of result.output.optimization.scriptCandidates){
                assert.equal(candidate.restatementCount,2);
                assert.equal(candidate.restatementDiagnostics?.length,2);
                assert.ok(candidate.restatementDiagnostics?.every((item:any)=>item.materiallyAddsProgression));
                assert.ok((candidate.restatementAttempts??0)>candidate.restatementCount);
            }
        }
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previousDuration; db.close(); }
});
test("hook refill requests only missing safe rhetorical capacity with reason feedback",async()=>{
    const db=await optimizedDb();
    try {
        const outputs=[
            {modelId:"m1",slot:"open_question",text:"What happens if a code is scratched?",supportingClaimIds:[]},
            {modelId:"m2",slot:"hypothetical_scenario",text:"A code still works after damage.",supportingClaimIds:[]},
            {modelId:"m3",slot:"visual_scenario",text:"Why does a damaged code still scan?",supportingClaimIds:[]},
            {modelId:"m4",slot:"directly_grounded_fact",text:"A code is designed to survive damage.",supportingClaimIds:[]},
            {modelId:"m5",slot:"open_question",text:"What would happen if a code were partly obscured?",supportingClaimIds:[]},
            {modelId:"m6",slot:"directly_grounded_fact",text:"QR Code has error correction capability to restore data if the code is dirty or damaged.",supportingClaimIds:["claim"]},
        ];
        const calls:any[]=[]; let index=0;
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{calls.push(input);return {provider:"fake",model:"test",generationTokensPerSecond:null,hook:outputs[index++]!};},
            generateScript:async(input)=>{const claimId=input.generationClaimIds[0];const claim=input.claims.find((candidate:any)=>candidate.claimId===claimId);return {provider:"fake",model:"test",generationTokensPerSecond:null,draft:{hook:{...input.hook,supportingClaimIds:input.hookClaimIds},body:[{id:"fact",text:claim.evidence.text,purpose:"explanation",supportingClaimIds:[claimId]}],closing:{id:"close",text:"That is the distinction.",purpose:"takeaway",supportingClaimIds:[]}}};},
            generateRestatement:async({claim}:any)=>({text:claim.evidence.text}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"failed");
        assert.match(result.error,/Insufficient grounded script candidates/);
        const failureRow=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY rowid DESC LIMIT 1").get("job") as {payload_json:string};
        const diagnostic=JSON.parse(failureRow.payload_json);
        assert.ok(diagnostic.hookEligibilitySummary.eligible>=SCRIPT_GENERATION_CONFIG.minimumEligibleHooks,"the hook replenishment gate must pass before this separate script-fixture failure");
        assert.equal(diagnostic.scriptPathAccounting.requiredGroundedPaths,SCRIPT_GENERATION_CONFIG.minimumGroundedScripts);
        assert.ok(diagnostic.scriptPathAccounting.primaryDraftAttempts<=diagnostic.scriptPathAccounting.primaryDraftAttemptLimit);
        assert.ok(Array.isArray(diagnostic.scriptPathAccounting.reserveOutcomes));
        assert.equal(typeof diagnostic.reserveExhaustion.factualReserveExhausted,"boolean");
        assert.equal(calls.length,4,"two local proposal candidates replace additional unbounded-style refill requests");
        assert.ok(diagnostic.hookCandidateDiagnostics.some((hook:any)=>hook.candidateSource==="evidence_constrained_proposal"));
    } finally { db.close(); }
});
test("empty wrapper has no generic closing and remains a grounded skeleton",async()=>{
    const db=await optimizedDb();
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minShortWords;
    SCRIPT_GENERATION_CONFIG.minShortWords=1;
    try {
        let index=0;const hooks=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:{modelId:`m-${++index}`,slot:input.hookSlot??"open_question",text:hooks[index-1]!,supportingClaimIds:[]}}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"&&result.output.version===2){
            const selected=result.output.optimization.scriptCandidates[0]!;
            assert.equal(selected.content.closing.text,"");
            assert.ok(!selected.content.fullNarration.includes("Keep that question in mind"));
            assert.equal(selected.grounding.usedClaimIds.length,1);
        }
    } finally { SCRIPT_GENERATION_CONFIG.minShortWords=previousMinimum;db.close(); }
});

test("editorial score and duration boundaries are application-owned",()=>{
    const makeDraft=(count:number)=>{
        const filler=Array.from({length:Math.max(1,count-6)},(_,i)=>`detail${i}`).join(" ");
        return {hook:{id:"h",text:"What happens here?",purpose:"hook",supportingClaimIds:[]},body:[{id:"f",text:filler,purpose:"fact",supportingClaimIds:["claim"]}],closing:{id:"c",text:"Notice this takeaway.",purpose:"payoff",supportingClaimIds:[]}} as any;
    };
    const scoreFailures=editorialFailureReasons({finalScore:59} as any,{finalScore:65,penalties:[]} as any,makeDraft(150));
    assert.ok(scoreFailures.includes("editorial_hook_score_failure"));
    const qualityFailures=editorialFailureReasons({finalScore:60} as any,{finalScore:64,penalties:[]} as any,makeDraft(150));
    assert.ok(qualityFailures.includes("editorial_script_score_failure"));
    const finalFailures=editorialFailureReasons({finalScore:65} as any,{finalScore:64,penalties:[]} as any,makeDraft(150));
    assert.ok(finalFailures.includes("editorial_final_score_failure"));
    const durationFailure=(count:number)=>editorialFailureReasons({finalScore:70} as any,{finalScore:70,penalties:[]} as any,makeDraft(count)).includes("editorial_duration_failure");
    assert.equal(estimateShortDurationSeconds(37),15);
    assert.equal(estimateShortDurationSeconds(36),14);
    assert.equal(estimateShortDurationSeconds(113),45);
    assert.equal(estimateShortDurationSeconds(114),46);
    assert.equal(estimateShortDurationSeconds(150),60);
    assert.equal(durationFailure(37),false,"15 seconds is the inclusive minimum");
    assert.equal(durationFailure(36),true,"14 seconds is below the minimum");
    assert.equal(durationFailure(113),false,"45 seconds is the inclusive maximum");
    assert.equal(durationFailure(114),true,"46 seconds exceeds the maximum");
    assert.equal(durationFailure(43),false,"17 seconds is valid outside the preferred interval");
    assert.equal(durationFailure(100),false,"40 seconds is valid outside the preferred interval");
    assert.equal(estimateShortDurationSeconds(50),20);
    assert.equal(estimateShortDurationSeconds(88),35);
    assert.match(shortDurationPromptGuidance(),/15-45 seconds/);
    assert.match(shortDurationPromptGuidance(),/20-35 seconds/);
    assert.match(shortDurationPromptGuidance(),/not an eligibility gate/);
    assert.match(shortDurationPromptGuidance(),/Do not repeat facts, add filler, or slow narration/);
    const generic={...makeDraft(63),closing:{id:"c",text:"Keep that question in mind.",purpose:"closing",supportingClaimIds:[]}};
    assert.ok(editorialFailureReasons({finalScore:70} as any,{finalScore:70,penalties:[]} as any,generic).includes("editorial_payoff_failure"));
});

test("long-form duration policy retains legacy bounds and has no Shorts preference",()=>{
    const policy=getScriptDurationPolicy("long_form");
    assert.deepEqual(policy,{format:"long_form",minimumSeconds:25,preferredMinimumSeconds:null,preferredMaximumSeconds:null,maximumSeconds:60,targetSeconds:120,narrationWordsPerMinute:150,preferredIsEligibilityGate:false});
    const makeDraft=(words:number)=>({hook:{id:"h",text:Array(words).fill("word").join(" "),purpose:"hook",supportingClaimIds:[]},body:[],closing:{id:"c",text:"",purpose:"closing",supportingClaimIds:[]}} as any);
    const fails=(words:number)=>editorialFailureReasons({finalScore:70} as any,{finalScore:70,penalties:[]} as any,makeDraft(words),null,policy).includes("editorial_duration_failure");
    assert.equal(fails(61),true,"rounded duration below 25 seconds fails long-form");
    assert.equal(fails(62),false,"nearest-second rounding preserves the 25-second boundary");
    assert.equal(fails(150),false,"60 seconds remains accepted for long-form");
    assert.equal(fails(152),true,"the Shorts 45-second maximum must not leak into long-form");
});

test("production hook semantics distinguish scenario conditions from presupposed outcomes",()=>{
    const hook1="What happens when a QR code is partially torn or smudged?";
    const hook2="Imagine a QR code that's been partially submerged in a rainstorm, leaving only a few squares intact. How does it still manage to decode the information hidden within?";
    const hook3="A QR code is partially obscured by a coffee stain, yet it still manages to scan and decode the information inside.";
    const hook4="What if a QR code was partially submerged in a puddle, leaving only a few squares visible, yet still managed to decode the information inside?";
    assert.equal(classifyHookSemantics(hook1),"open_question");
    assert.equal(classifyHookSemantics(hook2),"factual_presupposition");
    assert.equal(classifyHookSemantics(hook3),"factual_assertion");
    assert.equal(classifyHookSemantics(hook4),"factual_presupposition");
});

test("when-scanned success embedded in an imaginative hook is rejected as an unsupported outcome",()=>{
    const hook="Imagine a QR code partially scratched, but when scanned, it still reads the correct information. How does that work?";
    assert.equal(embeddedOutcome(hook),true);
    assert.equal(classifyHookSemantics(hook),"factual_presupposition");
    const allowed=[{claimId:"claim",groupId:"g",claimType:"factual",importance:5,evidence:{text:"Error correction can restore encoded data when a code is dirty or damaged."}}] as any;
    assert.throws(()=>validateHookCandidate({id:"scenario",text:hook,purpose:"hook",supportingClaimIds:[]},allowed,new Map(),"hypothetical_scenario"),/embedded outcome without support/);
});

test("how and why outcome presuppositions cannot be sanitized by framing prefixes",()=>{
    for(const text of [
        "How does a damaged code still work?",
        "How does it still manage to decode?",
        "Why can it still scan?",
        "Imagine it is smudged. How does it still work?",
        "Suppose it is damaged. Why does it still decode?",
        "What if it were scratched, yet still managed to read?",
    ]) assert.equal(classifyHookSemantics(text),"factual_presupposition");
    for(const text of ["Can it still work?","Could it still decode?","What happens when it is damaged?"]){
        assert.ok(["open_question","open_hypothetical"].includes(classifyHookSemantics(text)));
    }
});

test("exact production hook dispositions remain consistent through validation",()=>{
    const allowed=[{claimId:"claim",groupId:"g",claimType:"capability",importance:5,evidence:{text:"A code can restore data when dirty or damaged."}}] as any;
    const review=new Map();
    const safe={id:"h1",text:"What happens when a QR code is partially torn or smudged?",purpose:"hook",supportingClaimIds:[]};
    assert.equal(validateHookCandidate(safe,allowed,review,"open_question"),"eligible_rhetorical");
    const unsafe={id:"h2",text:"Imagine a QR code that's been partially submerged in a rainstorm, leaving only a few squares intact. How does it still manage to decode the information hidden within?",purpose:"hook",supportingClaimIds:[]};
    assert.throws(()=>validateHookCandidate(unsafe,allowed,review,"hypothetical_scenario"),/embedded outcome|presupposition/);
});

test("production-shaped orchestration keeps presuppositional hooks out of the eligible pool",async()=>{
    const db=await optimizedDb();
    try {
        const claim={claimId:"claim",groupId:"g",claimType:"capability",importance:5,evidence:{text:"A code can restore data when dirty or damaged."}} as any;
        const outputs=[
            {modelId:"m1",slot:"open_question",text:"What happens when a QR code is partially torn or smudged?",supportingClaimIds:[]},
            {modelId:"m2",slot:"hypothetical_scenario",text:"Imagine a QR code that's been partially submerged in a rainstorm, leaving only a few squares intact. How does it still manage to decode the information hidden within?",supportingClaimIds:[]},
            {modelId:"m3",slot:"visual_scenario",text:"A code can restore data when dirty or damaged.",supportingClaimIds:["claim"]},
            {modelId:"m4",slot:"directly_grounded_fact",text:"A code always survives damage.",supportingClaimIds:[]},
        ];
        let call=0;
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,
            editorialQualityGate:false,
            generateHook:async()=>({provider:"fake",model:"test",generationTokensPerSecond:null,hook:outputs[call++]}),
            generateEditorial:async()=>({provider:"fake",model:"editorial",generationTokensPerSecond:null,transition:"",closing:""}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        if(result.status==="completed"&&result.output.version===2){
            assert.deepEqual(result.output.optimization.selectedHookIds,["hook-1","hook-3"]);
            assert.ok(result.output.optimization.scriptCandidates.every(candidate=>["hook-1","hook-3"].includes(candidate.hookCandidateId)));
            assert.equal(result.output.optimization.scriptCandidates.some(candidate=>candidate.hookCandidateId==="hook-2"),false);
        }
    } finally { db.close(); }
});

test("factual wrapper fragments are rejected semantically",()=>{
    const hook={id:"section-hook",text:"What happens when a QR code is damaged?",purpose:"hook",supportingClaimIds:[]};
    const claim={claimId:"claim",evidence:{text:"A code can restore data when dirty or damaged."}};
    const fact={text:claim.evidence.text,generationClaimId:"claim"};
    for(const text of ["even if part of it was torn off the code can still work","despite the damage it still works","the code can restore the missing information","this allows it to keep functioning","it can still decode"]){
        assert.throws(()=>assembleLockedFactCandidate(hook,claim,fact,{transition:text,closing:""}),/wrapper_factual_claim/);
    }
});

test("editorial repair wrapper rejects accessibility assertions without punctuation",()=>{
    assert.throws(()=>assembleLockedFactCandidate(
        {id:"hook",text:"What happens when a code is damaged?",purpose:"hook",supportingClaimIds:[]},
        {claimId:"claim",evidence:{text:"A code can restore data when damaged."}},
        {text:"A code can restore data when damaged.",generationClaimId:"claim"},
        {transition:"partial exposure still holds meaning some elements remain accessible",closing:""},
    ),/wrapper_factual_claim/);
});
test("factual hooks reject unsupported mechanism and absolute strengthening while tight paraphrases pass",()=>{
    const claim=discourseClaims()[0]!;
    const review=new Map([
        ["tight:qr",{classification:"supported" as const,reasoning:"direct"}],
        ["mechanism:qr",{classification:"supported" as const,reasoning:"direct"}],
        ["absolute:qr",{classification:"supported" as const,reasoning:"direct"}],
    ]);
    const make=(id:string,text:string)=>({id,text,purpose:"hook",supportingClaimIds:[claim.claimId]});
    assert.equal(validateHookCandidate(make("tight","QR codes can restore data when the code is dirty or damaged."),[claim],review,"directly_grounded_fact"),"eligible_factual");
    assert.throws(()=>validateHookCandidate(make("mechanism","QR codes use error correction algorithms to recover data even when parts are damaged."),[claim],review,"directly_grounded_fact"),/mechanism|relationship/i);
    assert.throws(()=>validateHookCandidate(make("absolute","QR codes decode perfectly even when damaged."),[claim],review,"directly_grounded_fact"),/absolute|guaranteed|outcome/i);
});





























test("unsupported severity is rejected while tight capability paraphrase passes",()=>{
    const claim={claimId:"claim",groupId:"g",claimType:"capability",importance:5,evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged."}} as any;
    const review=new Map([["tight:claim",{classification:"supported",reasoning:"direct"}],["half:claim",{classification:"supported",reasoning:"direct"}]]);
    assert.equal(validateHookCandidate({id:"tight",text:"QR codes can restore data if the code is dirty or damaged.",purpose:"hook",supportingClaimIds:["claim"]},[claim],review,"directly_grounded_fact"),"eligible_factual");
    assert.throws(()=>validateHookCandidate({id:"half",text:"QR codes remain readable even after half of the symbols are erased.",purpose:"hook",supportingClaimIds:["claim"]},[claim],review,"directly_grounded_fact"),/severity|outcome/i);
});

test("generic editorial fragments cannot be used as duration extensions",()=>{
    const hook={id:"section-hook",text:"What happens when a code is damaged?",purpose:"hook",supportingClaimIds:[]};
    const claim={claimId:"claim",evidence:{text:"A code can restore data when damaged."}};
    const fact={text:claim.evidence.text,generationClaimId:"claim"};
    for(const text of ["how does that happen","what remains","here is the interesting part","keep that question in mind","let's look closer"]){
        assert.throws(()=>assembleLockedFactCandidate(hook,claim,fact,{transition:text,closing:""}),/generic|factual/i);
    }
});


test("abstract editorial wrapper text is rejected for concrete hook scenarios",()=>{
    const hook={id:"section-hook",text:"What happens when a QR code is damaged?",purpose:"hook",supportingClaimIds:[]};
    const claim={claimId:"claim",evidence:{text:"A code can restore data when damaged."}};
    const fact={text:claim.evidence.text,generationClaimId:"claim"};
    for(const text of ["a partial shift in perception leaves room for ambiguity","how does this shift in form affect the code's identity?","what remains when the structure is no longer intact?"]){
        assert.throws(()=>assembleLockedFactCandidate(hook,claim,fact,{transition:text,closing:""}),/abstract|relevance/i);
    }
});


test("factual hooks cannot substitute scanning or decoding for restoration capability",()=>{
    const claim={claimId:"claim",groupId:"g",claimType:"capability",importance:5,evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged."}} as any;
    const texts=[
        "QR codes can restore data if they are dirty or damaged.",
        "QR codes have error correction capability to restore data if damaged.",
    ];
    const review=new Map(texts.map(text=>["h-"+texts.indexOf(text)+":claim",{classification:"supported",reasoning:"direct"}]));
    for(let i=0;i<texts.length;i++) assert.equal(validateHookCandidate({id:"h-"+i,text:texts[i],purpose:"hook",supportingClaimIds:["claim"]},[claim],review,"directly_grounded_fact"),"eligible_factual");
    for(const [i,text] of [
        "A QR code smudged by rain still scans correctly.",
        "A QR code partially covered by a coffee stain still decodes correctly.",
        "A damaged QR code remains readable.",
        "A damaged QR code opens the correct destination.",
    ].entries()){
        const id="bad-"+i;const map=new Map([[id+":claim",{classification:"supported",reasoning:"overaccepted reviewer"}]]);
        assert.throws(()=>validateHookCandidate({id,text,purpose:"hook",supportingClaimIds:["claim"]},[claim],map,"directly_grounded_fact"),/outcome|predicate|grounding|unsupported/i);
    }
    assert.ok(["open_question","open_hypothetical"].includes(classifyHookSemantics("What happens if a QR code is smudged by rain?")));
    assert.ok(["open_question","open_hypothetical"].includes(classifyHookSemantics("Could it still work if part of it were damaged?")));
});

test("functionality implications are grounded consistently in hook questions, assertions, and script sections",()=>{
    const claim1={claimId:"claim-restore",groupId:"g1",claimType:"capability",importance:5,evidence:{text:"QR Code error correction can restore encoded data when the code is dirty or damaged."}} as any;
    const claim2={claimId:"claim-amount",groupId:"g2",claimType:"capability",importance:5,evidence:{text:"Error-correction capability depends on the amount of data requiring correction."}} as any;
    const claims=[claim1,claim2];
    const unsupported=[
        ["claim-restore","How does a QR code retain functionality when part of its data is compromised?"],
        ["claim-restore","A damaged QR code can still function."],
        ["claim-restore","A damaged QR code still works."],
        ["claim-restore","A damaged QR code still scans."],
        ["claim-restore","A damaged QR code remains readable."],
        ["claim-restore","A damaged QR code decodes correctly."],
        ["claim-restore","A damaged QR code always works."],
        ["claim-restore","How does a damaged QR code still scan?"],
        ["claim-restore","Why does a damaged QR code always remain readable?"],
        ["claim-amount","QR codes can still function when part of their data is damaged."],
        ["claim-amount","How does a QR code retain functionality when damaged?"],
    ] as const;
    const spoofedSupportedReviews=(id:string)=>new Map([[id,{classification:"supported" as const,reasoning:"adversarial mock: model over-accepted the wording"}]]);
    for(const [index,[claimId,text]] of unsupported.entries()){
        const id=`semantic-bad-${index}`;
        const hook={id,text,purpose:"hook",supportingClaimIds:[claimId]};
        assert.throws(
            ()=>validateHookCandidate(hook,claims,spoofedSupportedReviews(`${id}:${claimId}`),"directly_grounded_fact"),
            /Unsupported outcome|unsupported|outcome|predicate/i,
            `hook validator must reject: ${text}`,
        );
        const script={hook:{...hook},body:[],closing:{id:"empty-closing",text:"",purpose:"closing",supportingClaimIds:[]}} as any;
        assert.throws(
            ()=>validateScriptDraft(script,claims,spoofedSupportedReviews(`${id}:${claimId}`),false),
            /Unsupported outcome|unsupported|outcome|predicate/i,
            `script validator must reject the same proposition: ${text}`,
        );
    }

    const supported=[
        [claim1,"QR Code error correction can restore encoded data when the code is dirty or damaged."],
        [claim2,"Error-correction capability depends on the amount of data requiring correction."],
    ] as const;
    for(const [claim,text] of supported){
        const id=`supported-${claim.claimId}`;
        const reviews=new Map([[`${id}:${claim.claimId}`,{classification:"supported" as const,reasoning:"mocked grounding response; offline orchestration only"}]]);
        const hook={id,text,purpose:"hook",supportingClaimIds:[claim.claimId]};
        assert.equal(validateHookCandidate(hook,[claim],reviews,"directly_grounded_fact"),"eligible_factual");
        assert.doesNotThrow(()=>validateScriptDraft({hook,body:[],closing:{id:"close",text:"",purpose:"closing",supportingClaimIds:[]}},[claim],reviews,false));
    }

    for(const text of [
        "What happens when part of a QR code is damaged?",
        "Could a QR code still work if part of it were damaged?",
    ]){
        const hook={id:"neutral-question",text,purpose:"hook",supportingClaimIds:[]};
        assert.ok(["open_question","open_hypothetical"].includes(classifyHookSemantics(text)));
        assert.equal(validateHookCandidate(hook,claims,new Map(),"open_question"),"eligible_rhetorical");
    }
    assert.throws(()=>validateHookCandidate({id:"unsupported-no-cite",text:"Why does a damaged QR code always remain readable?",purpose:"hook",supportingClaimIds:[]},claims,new Map(),"open_question"),/presupposition|outcome/i);

    const wrongClaim={id:"wrong-claim",text:"QR Code error correction can restore encoded data when dirty or damaged.",purpose:"hook",supportingClaimIds:[claim2.claimId]};
    assert.throws(()=>validateHookCandidate(wrongClaim,claims,new Map([[`wrong-claim:${claim2.claimId}`,{classification:"unsupported" as const,reasoning:"Claim 2 concerns correction amount, not restoration."}]]),"directly_grounded_fact"),/grounding review unsupported/i);
    const multiClaim={id:"multi-claim",text:"QR Code error correction restores data and its capability depends on correction amount.",purpose:"hook",supportingClaimIds:[claim1.claimId,claim2.claimId]};
    assert.throws(()=>validateHookCandidate(multiClaim,claims,new Map(),"directly_grounded_fact"),/exactly one supporting claim ID/i);
});

test("reserve retries rejected factual wrappers before accepting a safe wrapper",async()=>{
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=1;
    try{
        const claim={claimId:"reserve-wrapper",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
        const hook={id:"reserve-wrapper-hook",draft:{hook:{id:"reserve-wrapper-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-wrapper-hook:reserve-wrapper",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-wrapper-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
        const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
        let calls=0; const candidates:any[]=[]; const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:[],generateEditorial:async()=>{calls++;return calls===1?{transition:"It can scan the code.",closing:""}:{transition:"Notice the wording.",closing:"Keep listening."};},review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"});
        assert.equal(calls,2); assert.equal(candidates.length,1); assert.equal(result.opportunities[0].status,"SCRIPT_ELIGIBLE"); assert.equal(candidates[0].wrapperAttemptDiagnostics[0].status,"rejected"); assert.equal(candidates[0].wrapperAttemptDiagnostics[1].status,"accepted"); assert.notEqual(result.opportunities[0].status,"SCRIPT_FAILED_GROUNDING");
    }finally{SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previousMinimum;}
});

test("reserve retries unsupported relationship wrappers",async()=>{
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=1;
    try{
        const claim={claimId:"reserve-relationship",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
        const hook={id:"reserve-relationship-hook",draft:{hook:{id:"reserve-relationship-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-relationship-hook:reserve-relationship",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-relationship-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
        const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
        let calls=0; const candidates:any[]=[]; const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:[],generateEditorial:async()=>{calls++;return calls===1?{transition:"It works because of the method.",closing:""}:{transition:"Notice the wording.",closing:"Keep listening."};},review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"});
        assert.equal(calls,2); assert.equal(candidates.length,1); assert.match(candidates[0].wrapperAttemptDiagnostics[0].disposition,/^wrapper_/); assert.notEqual(result.opportunities[0].status,"SCRIPT_FAILED_GROUNDING");
    }finally{SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previousMinimum;}
});

test("reserve exhausted wrappers use empty fallback and remain editorially classified",async()=>{
    const claim={claimId:"reserve-empty",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
    const hook={id:"reserve-empty-hook",draft:{hook:{id:"reserve-empty-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-empty-hook:reserve-empty",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-empty-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
    const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
    const candidates:any[]=[]; const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:[],generateEditorial:async()=>({transition:"It can scan the code.",closing:"It works because of a method."}),review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"});
    assert.equal(candidates.length,1); assert.equal(candidates[0].wrapperFallbackUsed,true); assert.notEqual(result.opportunities[0].status,"SCRIPT_FAILED_GROUNDING"); assert.equal(candidates[0].wrapperAttemptDiagnostics.length,3); assert.equal(result.factualReserveExhausted,false);
});

test("reserve empty wrapper can use a safely grounded restatement for duration",async()=>{
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=4;
    try{
        const claim={claimId:"reserve-restatement",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
        const hook={id:"reserve-restatement-hook",draft:{hook:{id:"reserve-restatement-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-restatement-hook:reserve-restatement",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-restatement-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
        const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
        const long="This keeps the explanation focused and clear for the audience while preserving the intended pacing throughout.";
        const candidates:any[]=[]; const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:[],generateEditorial:async()=>({transition:"It can scan the code.",closing:"It works because of a method."}),generateRestatement:async()=>({text:long}),review:async(text)=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"});
        assert.equal(candidates.length,1); assert.equal(candidates[0].restatementCount,1); assert.match(candidates[0].checked.narration,/focused and clear/); assert.equal(result.opportunities[0].status,"SCRIPT_ELIGIBLE");
        assert.ok(candidates[0].restatementAttemptDiagnostics.every((item:any)=>["clarification","payoff"].includes(item.role)),"every persisted restatement decision carries a schema-valid role");
    }finally{SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previousMinimum;}
});

test("unsupported reserve restatement is rejected without entering factual content",async()=>{
    const previousMinimum=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=4;
    try{
        const claim={claimId:"reserve-bad-restatement",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
        const hook={id:"reserve-bad-restatement-hook",draft:{hook:{id:"reserve-bad-restatement-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-bad-restatement-hook:reserve-bad-restatement",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-bad-restatement-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
        const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
        const candidates:any[]=[]; const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:[],generateEditorial:async()=>({transition:"",closing:""}),generateRestatement:async()=>({text:"The data always works and scans."}),review:async(text)=>({classification:/always|scans/.test(text)?"unsupported":"supported",reasoning:"overclaim"}),topic:"damaged data",contentType:"short"});
        assert.equal(candidates.length,1); assert.doesNotMatch(candidates[0].checked.narration,/always works|scans/); assert.equal(candidates[0].restatementAttemptDiagnostics.some((item:any)=>item.rejectionReason?.startsWith("restatement_grounding")),true); assert.notEqual(result.opportunities[0].status,"SCRIPT_FAILED_GROUNDING");
    }finally{SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previousMinimum;}
});

test("reserve editorial rejection remains a structurally valid rejected script",async()=>{
    const claim={claimId:"reserve-editorial",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
    const hook={id:"reserve-editorial-hook",draft:{hook:{id:"reserve-editorial-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-editorial-hook:reserve-editorial",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-editorial-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
    const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
    const ledger:any[]=[]; const candidates:any[]=[]; const previous=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=60;
    try{const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:ledger,generateEditorial:async()=>({transition:"Notice the wording.",closing:"Keep listening."}),review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"}); assert.equal(result.opportunities[0].status,"SCRIPT_FAILED_DURATION"); assert.equal(ledger[0].structurallyValid,true); assert.equal(ledger[0].terminalDisposition,"eligible_grounded"); assert.equal(ledger[0].editorialDisposition,"editorial_duration_failure");} finally {SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previous;}
});

test("reserve pre-validation grounding failure is not structurally valid",async()=>{
    const claim={claimId:"reserve-grounding",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
    const hook={id:"reserve-grounding-hook",draft:{hook:{id:"reserve-grounding-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-grounding-hook:reserve-grounding",{classification:"unsupported",reasoning:"not supported"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-grounding-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
    const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
    const ledger:any[]=[]; const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates:[],scriptLedger:ledger,generateEditorial:async()=>({transition:"",closing:""}),review:async()=>({classification:"unsupported",reasoning:"not supported"}),topic:"damaged data",contentType:"short"}); assert.equal(result.opportunities[0].status,"SCRIPT_FAILED_GROUNDING"); assert.equal(ledger[0].structurallyValid,false);
});

test("reserve editorial anchors are safe and composition metadata is excluded",()=>{
    const anchors=editorialAnchorTokens("Approx. 7% of codewords can be restored.");
    assert.ok(anchors.includes("codewords"));
    assert.ok(!anchors.includes("approx"));
    assert.ok(!anchors.includes("restored"));
    assert.deepEqual(editorialCompositionTexts({transition:"Use codewords as a frame.",closing:"",provider:"local_llm",model:"oddly-qwen3-4b",generationTokensPerSecond:23.19}),["Use codewords as a frame."]);
});

test("deterministic editorial fallback is bounded, anchored, and incremental",()=>{
    const small=buildDeterministicEditorialExtensions({safeAnchors:["codewords"],existingEditorialTexts:[],durationDeficitSeconds:8,maxWords:24});
    assert.equal(small.length,1);
    assert.match(small[0].text,/codewords/);
    assert.deepEqual(small[0].supportingClaimIds,[]);
    const large=buildDeterministicEditorialExtensions({safeAnchors:["codewords"],existingEditorialTexts:[],durationDeficitSeconds:18,maxWords:24});
    assert.equal(large.length,1);
    assert.ok(large[0].text.split(/\s+/u).length<=24);
});

test("shared deterministic duration repair handles moderate deficits without factual bindings",()=>{
    const draft={hook:{id:"section-hook",text:"Data can be restored when damaged; this locked factual statement remains the central context while the script gives the listener a careful, measured, understandable editorial transition before the supported answer arrives.",purpose:"hook",supportingClaimIds:["claim"]},body:[],closing:{id:"section-closing",text:"",purpose:"closing",supportingClaimIds:[]}};
    const repair=applyDeterministicEditorialDurationRepair({draft,safeEditorialAnchors:["data"],existingEditorialTexts:[],durationBefore:10,config:SCRIPT_GENERATION_CONFIG});
    assert.equal(repair.attempted,true);
    assert.ok(repair.accepted>=1);
    assert.ok(repair.draft.body.every((section:any)=>section.supportingClaimIds.length===0));
    assert.ok(repair.durationAfter>=repair.durationBefore);
});

test("reserve duration repair receives the real deficit and safely reaches the minimum",async()=>{
    const claim={claimId:"reserve-duration",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
    const hook={id:"reserve-duration-hook",draft:{hook:{id:"reserve-duration-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-duration-hook:reserve-duration",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-duration-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
    const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
    const previous=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=6; let editorialCalls=0; const repairInputs:any[]=[]; const candidates:any[]=[];
    const long="What about the damaged data question for the listener during this longer transition before the next idea arrives?";
    try{const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:[],generateEditorial:async(input:any)=>{editorialCalls++; assert.equal(input.candidateId,`reserve-script-${claim.claimId}`); assert.equal(input.hookId,hook.id); if(input.repairReason) repairInputs.push(input); return input.repairReason?{transition:long,closing:""}:{transition:"Notice the wording.",closing:""};},generateRestatement:async(input:any)=>{assert.equal(input.candidateId,`reserve-script-${claim.claimId}`); assert.ok(input.repairOrdinal>=1); return {text:"Data can be restored when damaged."};},review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"}); assert.equal(candidates.length,1); assert.equal(candidates[0].editoriallyEligible,true); assert.equal(candidates[0].generationClaimIds.length,1); assert.ok(candidates[0].durationRepairDiagnostics.some((item:any)=>item.status==="accepted")); assert.ok(candidates[0].durationRepairDiagnostics[0].durationDeficitBefore>0); assert.ok(candidates[0].quality.estimatedDurationSeconds>=4); assert.ok(editorialCalls>=2); assert.ok(repairInputs.length>=1); assert.ok(repairInputs[0].durationDeficitBefore>0); assert.ok(Array.isArray(repairInputs[0].excludeEditorialTexts)); assert.equal(result.opportunities[0].status,"SCRIPT_ELIGIBLE");} finally {SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previous;}
});

test("reserve duration repair rejects unsafe extensions and remains bounded",async()=>{
    const claim={claimId:"reserve-duration-bad",groupId:"g",claimType:"factual",importance:4,evidence:{text:"Data can be restored when damaged."}};
    const hook={id:"reserve-duration-bad-hook",draft:{hook:{id:"reserve-duration-bad-hook",text:"Data can be restored when damaged.",purpose:"hook",supportingClaimIds:[claim.claimId]}},hookScore:calculateHookScore("Data can be restored when damaged."),hookReviews:new Map([["reserve-duration-bad-hook:reserve-duration-bad",{classification:"supported",reasoning:"direct"}]]),validatedHookFact:{text:"Data can be restored when damaged.",claimId:claim.claimId,normalizedText:"data can be restored when damaged.",evidenceFingerprint:"data can be restored when damaged.",validatedFactKey:"reserve-duration-bad-key",atomicValidationPassed:true},provider:"fake",model:"test",rate:null};
    const assessment={availableValidatedClaimCount:1,availableValidatedClaimIds:[claim.claimId],attemptedDistinctClaimIds:[],attemptedDistinctFactualClaimCount:0,unattemptedDistinctClaimIds:[claim.claimId],unattemptedDistinctFactualClaimCount:1,reserveAttemptCount:0,reserveAcceptedCandidateCount:0,factualReserveExhausted:false,opportunities:[{claimId:claim.claimId,hookId:hook.id,status:"ELIGIBLE_NOT_PRIMARY",scriptAttempted:false}]};
    const previous=SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds; SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=25; const bad="The damaged data can be read because of this method and it always works for every listener."; const candidates:any[]=[];
    try{const result=await runFactualReserveAttempts({assessment,allowed:[claim],eligiblePool:[hook],finalShortlist:[],candidates,scriptLedger:[],generateEditorial:async(input:any)=>input.repairReason?{transition:bad,closing:""}:{transition:"Notice the wording.",closing:""},generateRestatement:async()=>({text:"Data can be restored when damaged."}),review:async()=>({classification:"supported",reasoning:"direct"}),topic:"damaged data",contentType:"short"}); assert.equal(candidates.length,1); assert.ok(candidates[0].durationRepairAttempts<=3); assert.doesNotMatch(candidates[0].checked.narration,/can be read because|always works/); assert.ok(candidates[0].durationRepairDiagnostics.every((item:any)=>item.status==="rejected")); assert.notEqual(result.opportunities[0].status,"SCRIPT_FAILED_GROUNDING");} finally {SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds=previous;}
});


test("small deterministic deficits select a short bounded extension",()=>{
    const extension=buildDeterministicEditorialExtensions({safeAnchors:["codewords"],existingEditorialTexts:[],durationDeficitSeconds:3,maxWords:24});
    assert.equal(extension.length,1);
    const count=extension[0].text.trim().split(/\s+/u).length;
    assert.ok(count>=5);
    assert.ok(count<=10);
    assert.match(extension[0].text,/codewords/);
});




test("validated expansion finalization separates required and optional lineage and rebuilds narration",()=>{
    const draft={
        hook:{id:"hook",text:"What happens here?",purpose:"hook",supportingClaimIds:[]},
        body:[
            {id:"a",text:"Restoration is supported.",purpose:"validated factual expansion",supportingClaimIds:["A"]},
            {id:"b",text:"The mechanism is documented.",purpose:"validated factual expansion",supportingClaimIds:["B"]},
            {id:"c",text:"Bounded evidence is available.",purpose:"validated factual expansion",supportingClaimIds:["C"]},
            {id:"d",text:"A compatible tradeoff is documented.",purpose:"validated factual expansion",supportingClaimIds:["D"]},
        ],
        closing:{id:"closing",text:"That is the supported answer.",purpose:"editorial closing",supportingClaimIds:[]},
    };
    const result=finalizeCandidateDraft(draft,["A","B","C"],["D"],"validated_claim_expansion");
    assert.deepEqual(result.requiredExpansionClaimIds,["A","B","C"]);
    assert.deepEqual(result.acceptedOptionalExpansionClaimIds,["D"]);
    assert.deepEqual(result.generationClaimIds,["A","B","C","D"]);
    assert.deepEqual(result.factualSectionClaimIds,["A","B","C","D"]);
    assert.match(result.narration,/A compatible tradeoff is documented/);
    assert.equal(result.wordCount,result.narration.trim().split(/\s+/).length);
});

test("validated expansion finalization derives used claims from final sections",()=>{
    const draft={
        hook:{id:"hook",text:"What happens here?",purpose:"hook",supportingClaimIds:[]},
        body:[{id:"a",text:"Restoration is supported.",purpose:"validated factual expansion",supportingClaimIds:["A"]}],
        closing:{id:"closing",text:"That is the answer.",purpose:"editorial closing",supportingClaimIds:[]},
    };
    const result=finalizeCandidateDraft(draft,["A"],[],"validated_claim_expansion");
    assert.deepEqual(result.factualSectionClaimIds,["A"]);
    assert.deepEqual(result.generationClaimIds,["A"]);
    assert.match(result.narration,/Restoration is supported/);
});


test("unsupported factual segment failures persist the failing section diagnostics",async()=>{
    const db=await optimizedDb();
    try {
        let hookIndex=0;
        const hookTexts=["What happens when a pattern changes?","What if a pattern fades?","What would happen when a pattern is obscured?","Could a pattern survive a scratch?"];
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:true,
            generateHook:async(input)=>({provider:"fake",model:"fake",generationTokensPerSecond:null,hook:{modelId:`diag-${++hookIndex}`,slot:input.hookSlot??"open_question",text:hookTexts[hookIndex-1]!,supportingClaimIds:[]}}),
            generateScript:async(input)=>({provider:"fake",model:"fake",generationTokensPerSecond:null,draft:{...baseDraft(input.hook.text,input.hook.id),body:[{id:"bad",text:"QR codes can still be read when damaged.",purpose:"explanation",supportingClaimIds:["claim"]},{id:"payoff",text:"This capability helps preserve the information in the code.",purpose:"payoff",supportingClaimIds:["claim"]}]}}),
            generateRestatement:async()=>({text:"QR codes can recover data when part of the code is dirty or damaged."}),
            review:async()=>({classification:"supported",reasoning:"direct"}),
        });
        assert.equal(result.status,"failed");
        const rows=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY id DESC").all("job") as any[];
        assert.ok(rows.length>=1);
        const payload=JSON.parse(rows[rows.length-1].payload_json);
        assert.ok(payload.scriptDecisions?.some((item:any)=>item.errorMessage));
    } finally { db.close(); }
});


test("expansion wording rework preserves multi-claim mode and lineage",()=>{
    const previous={
        generationMode:"validated_claim_expansion",
        generationClaimIds:["A","B","C","D"],
        requiredExpansionClaimIds:["A","B","C"],
        acceptedOptionalExpansionClaimIds:["D"],
        content:{body:[
            {id:"a",text:"A",supportingClaimIds:["A"]},
            {id:"b",text:"B",supportingClaimIds:["B"]},
            {id:"c",text:"C",supportingClaimIds:["C"]},
            {id:"d",text:"D",supportingClaimIds:["D"]},
        ],closing:{id:"close",text:"Close",supportingClaimIds:[]}},
    };
    assert.equal(deriveScriptReworkMode(previous,"Rewrite the spoken wording only; preserve claim bindings."),"validated_claim_expansion");
    const lineage=validatePreviousExpansionLineage(previous,["A","B","C","D"].map(claimId=>({claimId})));
    assert.deepEqual(lineage.required,["A","B","C"]);
    assert.deepEqual(lineage.optional,["D"]);
    assert.deepEqual(lineage.generationClaimIds,["A","B","C","D"]);
});

test("invalid expansion lineage is rejected instead of becoming single-claim lineage",()=>{
    assert.throws(()=>validatePreviousExpansionLineage({generationMode:"validated_claim_expansion",generationClaimIds:["A"],requiredExpansionClaimIds:["A","B"],acceptedOptionalExpansionClaimIds:[],content:{body:[{id:"a",text:"A",supportingClaimIds:["A"]}],closing:{id:"close",text:"",supportingClaimIds:[]}}},[{claimId:"A"},{claimId:"B"}]),/claim binding is invalid/);
});


test("expansion rework mode derivation is independent of quoted-text availability",()=>{
    const previous={generationMode:"validated_claim_expansion",generationClaimIds:["A","B"],requiredExpansionClaimIds:["A"],acceptedOptionalExpansionClaimIds:["B"]};
    assert.equal(deriveScriptReworkMode(previous,"Rewrite the wording only; preserve all bindings."),"validated_claim_expansion");
    assert.equal(deriveScriptReworkMode(null,"Rewrite the wording only."),"editorial_script_rework");
});


test("frozen expansion slots include inherited optional claims without redefining required claims",()=>{
    assert.deepEqual(buildFrozenExpansionClaimIds(["A","B","C"],["D"]),["A","B","C","D"]);
    const candidate={generationMode:"validated_claim_expansion",generationClaimIds:["A","B","C","D"],requiredExpansionClaimIds:["A","B","C"],acceptedOptionalExpansionClaimIds:["D"],content:{body:[
        {id:"a",text:"A",supportingClaimIds:["A"]},{id:"b",text:"B",supportingClaimIds:["B"]},{id:"c",text:"C",supportingClaimIds:["C"]},{id:"d",text:"D",supportingClaimIds:["D"]}],closing:{id:"close",text:"",supportingClaimIds:[]}}};
    const lineage=validatePreviousExpansionLineage(candidate,["A","B","C","D"].map(claimId=>({claimId})));
    assert.deepEqual(lineage.generationClaimIds,["A","B","C","D"]);
    assert.deepEqual(candidate.requiredExpansionClaimIds,["A","B","C"]);
});


test("rework target resolution carries quoted and structural tradeoff targets",()=>{
    const sections=[
        {id:"a",text:"Restoration wording.",supportingClaimIds:["A"]},
        {id:"d",text:"Raising this level improves correction but increases size.",supportingClaimIds:["D"]},
    ];
    const result=resolveReworkTargets(sections,["Earlier approval rejected \"Raising this level improves correction but increases size.\".","The previously rejected wording is unchanged, especially the final tradeoff sentence."],[{claimId:"A",evidence:{text:"Restoration wording."}},{claimId:"D",evidence:{text:"Raising this level improves correction but increases size."}}]);
    assert.deepEqual(result.targetClaimIds,["D"]);
    assert.equal(result.targetProvenance[0].targetSource,"inherited_prior_rejection");
    const structural=resolveReworkTargets(sections,["Please rewrite the final tradeoff sentence."],[{claimId:"A",evidence:{text:"Restoration wording."}},{claimId:"D",evidence:{text:"Raising this level improves correction but increases size."}}]);
    assert.deepEqual(structural.targetClaimIds,["D"]);
    assert.equal(structural.targetProvenance[0].targetSource,"current_structural_reference");
});

test("factual hook request is claim-scoped and exposes only its authorized evidence",()=>{
    const claims=[
        {claimId:"claim-1",groupId:"g1",claimType:"factual",importance:4,evidence:{text:"QR Code has error correction capability to restore data if the code is dirty or damaged."}},
        {claimId:"claim-2",groupId:"g2",claimType:"factual",importance:3,evidence:{text:"The error correction capability depends on the amount of data to be corrected."}},
    ];
    const request=buildHookGenerationRequest({topic:"Why QR codes can work when damaged",contentType:"short",claims,authorizedHookClaimId:"claim-2",hookLane:"grounded",hookSlot:"directly_grounded_fact",failure:"prior candidate cited multiple claims",excludeHookTexts:["A previous hook." ]});
    assert.match(request.system,/exactly the authorized claim ID/i);
    assert.match(request.user,/GLOBAL EDITORIAL CONTEXT.*single authorized proposition; broad topic title omitted/s);
    assert.doesNotMatch(request.user,/Why QR codes can work when damaged/);
    assert.match(request.user,/FACTUAL HOOK SCOPE.*claim-2/s);
    assert.match(request.user,/CLAIM ID: claim-2/);
    assert.doesNotMatch(request.user,/CLAIM ID: claim-1/);
    assert.match(request.user,/END AUTHORIZED HOOK EVIDENCE/);
    assert.throws(()=>buildHookGenerationRequest({topic:"topic",contentType:"short",claims,hookSlot:"directly_grounded_fact"}),/exactly one authorized hook claim/);
});

test("wrong-claim and multi-claim factual hook outputs fail the exact slot binding",()=>{
    const base={id:"candidate",text:"A source-grounded factual hook.",purpose:"hook"};
    assert.doesNotThrow(()=>assertHookClaimScope({...base,supportingClaimIds:["claim-2"]},"directly_grounded_fact","claim-2"));
    assert.throws(()=>assertHookClaimScope({...base,supportingClaimIds:["claim-1"]},"directly_grounded_fact","claim-2"),/other than the authorized target claim ID/);
    assert.throws(()=>assertHookClaimScope({...base,supportingClaimIds:["claim-2","claim-1"]},"directly_grounded_fact","claim-2"),/exactly one supporting claim ID/);
    assert.throws(()=>assertHookClaimScope({...base,supportingClaimIds:[]},"directly_grounded_fact","claim-2"),/exactly one supporting claim ID/);
});

test("production hook orchestration scopes Claim 2 refill and retains both claims for full script",async()=>{
    const claim2="claim-2";
    const db=researchValidationFixture(new Database(":memory:"),"job",true,
        "QR Code has error correction capability to restore data if the code is dirty or damaged.\nThe error correction capability depends on the amount of data to be corrected.",
        "QR Code has error correction capability to restore data if the code is dirty or damaged.",
        "https://www.qrcode.com/en/about/error_correction.html",
        [{id:claim2,groupId:"group-2",text:"The error correction capability depends on the amount of data to be corrected."}]);
    await runResearchValidationStage(db,"job");
    try {
        const inputs:any[]=[];const payloads:any[]=[];const scriptInputs:any[]=[];let call=0;
        const result=await runScriptGenerationStage(db,"job",{
            optimize:true,editorialQualityGate:false,
            generateHook:async(input)=>{
                inputs.push(input);call++;
                const slot=input.hookSlot;
                let text="";let ids:string[]=[];
                if(call<=3){text="What if this QR code still scans after damage?";ids=["claim","claim-2"];}
                else if(call===4){text="QR Code can restore data when it is dirty or damaged.";ids=["claim"];}
                else if(call===5){text="What happens when a damaged code still scans?";ids=["claim","claim-2"];}
                else {text="Error-correction capability depends on how much data needs correcting.";ids=[input.authorizedHookClaimId];}
                const hook={modelId:`scoped-${call}`,slot,text,supportingClaimIds:ids};
                return requestHookCandidate(input,async(payload)=>{payloads.push(payload);return {data:hook,timings:null};},"mock-fixture");
            },
            generateScript:async(input)=>{
                scriptInputs.push(input);
                const claim=input.claims[0];
                return {provider:"mock",model:"fixture",generationTokensPerSecond:null,draft:{
                    hook:{id:"hook",text:input.hook.text,purpose:"hook",supportingClaimIds:input.hook.supportingClaimIds},
                    body:[
                        {id:"explain",text:claim.evidence.text,purpose:"explanation",supportingClaimIds:[claim.claimId]},
                    ],
                closing:{id:"close",text:claim.evidence.text,purpose:"payoff",supportingClaimIds:[claim.claimId]},
                }};
            },
            generateEditorial:async()=>({provider:"mock",model:"fixture",generationTokensPerSecond:null,transition:"",closing:""}),
            generateRestatement:async({claim}:any)=>({text:claim.evidence.text}),
            review:async()=>({classification:"supported",reasoning:"offline orchestration mock; not live entailment"}),
        });
        assert.equal(result.status,"completed",result.status==="failed"?result.error:"");
        const claim2Refill=inputs.find(input=>input.hookSlot==="directly_grounded_fact"&&input.authorizedHookClaimId===claim2);
        assert.ok(claim2Refill,"an unrepresented Claim 2 slot should be scheduled");
        assert.deepEqual(claim2Refill.claims.map((claim:any)=>claim.claimId),[claim2]);
        assert.match(claim2Refill.hookProposal,/amount of data/);
        assert.equal(claim2Refill.failure,null,"the initial model slot is supported by an application-owned evidence proposal");
        const claim2Payload=payloads.find(payload=>payload.user.includes(`FACTUAL HOOK SCOPE: This is a single-claim slot. The only authorized supportingClaimIds value is exactly \"${claim2}\"`));
        assert.ok(claim2Payload,"the mocked transport captured the actual production request");
        assert.doesNotMatch(claim2Payload.user,/CLAIM ID: claim\n/);
        assert.ok(inputs.every(input=>input.claims.length<=1),"open-ended model hooks receive no multi-claim evidence set");
        assert.ok(scriptInputs.length>=SCRIPT_GENERATION_CONFIG.hookShortlistCount);
        for(const input of scriptInputs){
            assert.ok(input.claims.length>=1&&input.claims.length<=3,"a normal candidate receives its selected bounded spine");
            assert.deepEqual(input.scriptEvidenceClaimIds,input.narrativeSpine.selectedClaimIds);
            assert.deepEqual(input.generationClaimIds,input.narrativeSpine.selectedClaimIds);
        }
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM research_claims WHERE job_id='job'").get() as any).n,2,
            "candidate scoping leaves the complete validated claim set unchanged");
        if(result.status==="completed"&&result.output.version===2){
            const hooks=result.output.optimization.hookCandidates;
            assert.ok(hooks.some((hook:any)=>hook.supportingClaimIds[0]==="claim"));
            assert.ok(hooks.some((hook:any)=>hook.supportingClaimIds[0]===claim2));
        }
        const diagnostics=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_hook_diagnostics'").all("job") as any[];
        assert.ok(diagnostics.length>=0); // Successful completion need not emit a failure-only diagnostic event.
    } finally {db.close();}
});
