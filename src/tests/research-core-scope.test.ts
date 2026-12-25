import test from "node:test";
import assert from "node:assert/strict";
import { selectResearchCoreScope, RESEARCH_CORE_SCOPE_DECISION_VERSION } from "../core/research-core-scope.js";
import { buildResearchGate } from "../core/research-verification-rules.js";
import { scientificMechanismDimensionsDiffer } from "../core/verification-work.js";

const item=(claimText:string,decision?:"core"|"supporting_detail")=>({claimText,importance:5,sensitive:false,numericalRequired:false,
    ...(decision?{scopeAssessment:{decision,confidence:92,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION}}:{})});

test("the tiny-hole pressure-venting function stays core even if an extraction labels it optional",()=>{
    for(const claim of [
        "The hole balances cabin pressure between window panes.",
        "A tiny bleed hole lets cabin pressure pass between the panes.",
        "The hole vents pressure into the space between window panes.",
    ]) assert.equal(selectResearchCoreScope("Why airplane windows have a tiny hole",[item(claim,"supporting_detail")]).isCore,true,claim);
});

test("distinct secondary claims receive an explicit topic-scoped optional decision while ambiguous legacy claims fail closed",()=>{
    for(const claim of ["The outer pane bears most of the pressure load.","The hole may reduce moisture fogging.",
        "Manufacturers drill the hole during assembly.","A crack near the hole can damage the pane.","The hole is near the lower edge."]){
        const result=selectResearchCoreScope("Why airplane windows have a tiny hole",[item(claim)]);
        assert.equal(result.isCore,false,claim);assert.equal(result.decision,"supporting_detail");assert.equal(result.method,"topic_scope_rule");
    }
    assert.equal(selectResearchCoreScope("Why airplane windows have a tiny hole",[item("The hole may reduce moisture fogging.","supporting_detail")]).isCore,false);
    const deterministicOptional=selectResearchCoreScope("Why airplane windows have a tiny hole",[item("The hole may reduce moisture fogging.")]);
    assert.equal(deterministicOptional.isCore,false);assert.equal(deterministicOptional.method,"topic_scope_rule");
    const lowConfidence=selectResearchCoreScope("Why airplane windows have a tiny hole",[{...item("An unclassified airplane-window claim about airflow.","supporting_detail"),scopeAssessment:{decision:"supporting_detail" as const,confidence:79,decisionVersion:RESEARCH_CORE_SCOPE_DECISION_VERSION}}]);
    assert.equal(lowConfidence.isCore,true,"unrecognized low-confidence claims remain required");
    assert.equal(selectResearchCoreScope("Why airplane windows have a tiny hole",[item("All aircraft window designs use the same pane stack.")]).isCore,true);
});

test("naming the bleed hole does not promote moisture, load, location, or damage claims into the essential pressure function",()=>{
    for(const claim of [
        "The breather hole helps prevent window fogging by allowing moisture to escape.",
        "Bleed holes prevent fog and condensation between the layers of airplane windows.",
        "The bleed hole ensures the outer pane absorbs most of the pressure load, preventing unbalanced stress on the middle pane.",
        "A crack near the bleed hole can damage the pane.",
        "Airplane windows have a small hole near the bottom of the pane called a breather hole or bleed hole.",
    ]) {
        const selected=selectResearchCoreScope("Why Airplane Windows Have a Tiny Hole",[item(claim)]);
        assert.equal(selected.isCore,false,claim);
        assert.equal(selected.reason,"aircraft_window_secondary_detail_excluded_from_minimal_function_explanation");
        assert.equal(selected.method,"topic_scope_rule");
    }
    for(const claim of [
        "A tiny bleed hole lets cabin pressure equalize between window panes.",
        "The hole allows cabin air to flow between the window panes, maintaining pressure balance.",
        "The tiny hole prevents the inner pane from sustaining pressurization cycles.",
    ]) assert.equal(selectResearchCoreScope("Why Airplane Windows Have a Tiny Hole",[item(claim)]).isCore,true,claim);
    const compound="The breather hole helps reduce window damage by equalising pressure and preventing excessive stress on the window.";
    assert.equal(selectResearchCoreScope("Why Airplane Windows Have a Tiny Hole",[item(compound)]).isCore,true,
        "without a separately represented mechanism, a compound claim remains core and cannot disappear");
    const safelyScoped=selectResearchCoreScope("Why Airplane Windows Have a Tiny Hole",[item(compound)],{essentialFunctionCoveredBySeparateCoreClaim:true});
    assert.equal(safelyScoped.isCore,false);
    assert.equal(safelyScoped.reason,"compound_pressure_claim_optional_detail_covered_by_separate_core_mechanism");
    for(const compoundClaim of [
        "Airplane windows have a small bleed hole to relieve pressure and distribute stress.",
        "Airplane windows have a tiny hole to prevent the inner pane from sustaining pressurization cycles on each flight.",
    ]) {
        assert.equal(selectResearchCoreScope("Why airplane windows have a tiny hole",[item(compoundClaim)]).isCore,true,
            "compound assertions stay required if no separate essential pressure statement exists");
        const scoped=selectResearchCoreScope("Why airplane windows have a tiny hole",[item(compoundClaim)],
            {essentialFunctionCoveredBySeparateCoreClaim:true});
        assert.equal(scoped.isCore,false,compoundClaim);
        assert.equal(scoped.reason,"compound_pressure_claim_optional_detail_covered_by_separate_core_mechanism");
    }
});

test("distinct pressure, moisture, load-transfer, and pane-specific assertions are not semantically merged",()=>{
    assert.equal(scientificMechanismDimensionsDiffer("The hole balances pressure between panes.","The hole prevents fogging from moisture."),true);
    assert.equal(scientificMechanismDimensionsDiffer("The outer pane bears most of the pressure load.","The hole balances cabin pressure between panes."),true);
    assert.equal(scientificMechanismDimensionsDiffer("The inner pane vents cabin pressure.","The outer pane bears the pressure load."),true);
});

test("optional unsupported details remain auditable but do not obscure an unverified core gate",()=>{
    const base={status:"unverified",confidence:20,reasoning:"Insufficient evidence",factors:{importance:5,sensitive:false,numericalRequired:false,current:true,
        freshnessPassed:false,humanReviewRequired:true,materialContradiction:false,unresolvedMaterialPotentialContradiction:false}};
    const result=buildResearchGate([
        {...base,id:"core-pressure",coreReasons:["audited_extraction_core_mechanism"],factors:{...base.factors,claimScopeDecision:"core"}},
        {...base,id:"optional-moisture",coreReasons:[],factors:{...base.factors,claimScopeDecision:"supporting_detail"}},
    ] as any);
    assert.ok(result.gateBlockers.includes("core_group_unverified:core-pressure"));
    assert.ok(!result.gateBlockers.some(reason=>reason.includes("optional-moisture")));
    assert.equal(result.enoughEvidenceForScript,false);
});
