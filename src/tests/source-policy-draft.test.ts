import assert from "node:assert/strict";
import test from "node:test";
import {addExactSourceRule,buildSourcePolicyRevisionDefinition,canCreateSourcePolicyRevision,createSourcePolicyDraft,editSourcePolicyDraft,mergeSourcePolicyDraft,parseStoredSourcePolicyDraft,shouldShowSourcePolicyEditor} from "../operator/web/source-policy-draft.js";

const baseDefinition={version:1,topicSelection:{requireExistingEvaluationPass:true},generation:{scriptRequiresResearchValidation:true},automaticEditorialApprovals:{enabled:false,stages:[]},automaticResearchSources:{enabled:true,rules:[
 {id:"airbus",host:"safetyfirst.airbus.com",pathPrefix:"/under-the-spotlights/"},
 {id:"smithsonian",host:"howthingsfly.si.edu",pathPrefix:"/ask-an-explainer/"},
 {id:"aaib-case",host:"www.gov.uk",pathPrefix:"/aaib-reports/case"}],discovery:{enabled:true,maxUrlsPerJob:16,maxDistinctHostsPerJob:8,unclassifiedFetchOnly:true}},publication:{enabled:false}};
const policy=(definition=baseDefinition,id="v1",version=1,sha256="a".repeat(64))=>({id,version,sha256,definition});
const trelleborg={id:"trelleborg-extrusion-bleed-hole",host:"www.trelleborg.com",pathMatch:"exact",pathPrefix:"/seals/-/media/tss-media-repository/tss_website/pdf-and-other-literature/brochures/extrusion_en.pdf",queryParameters:{openpdf:"1",rev:"543f427fa3464f968117953004383f8d?"},sourceType:"supplier_technical",tier:"B",publisher:"Trelleborg Aerospace",appliesTo:["Trelleborg's center-pane bleed-hole description; excludes universal aircraft construction and pane-load claims"],topicTerms:["airplane windows"],topicContextTerms:["airplane windows"],claimTerms:["bleed hole","center pane","pressure differential"]};

test("Trelleborg rule and unsaved source edits survive repeated polling and tab remount serialization",()=>{
 let draft=createSourcePolicyDraft(policy());const added=addExactSourceRule(draft.rulesJson,trelleborg);assert.equal(added.added,true);draft=editSourcePolicyDraft(draft,{rulesJson:added.rulesJson,rationale:"Review this exact source rule before creating the draft."});
 const expected=draft.rulesJson;
 for(let poll=0;poll<8;poll++){draft=mergeSourcePolicyDraft(draft,policy());assert.equal(draft.rulesJson,expected);assert.equal(draft.dirty,true)}
 const remounted=parseStoredSourcePolicyDraft(JSON.stringify(draft));assert.ok(remounted);draft=mergeSourcePolicyDraft(remounted!,policy());assert.equal(draft.rulesJson,expected);assert.equal(draft.rationale,"Review this exact source rule before creating the draft.");
});

test("manually edited rules, quotas, and rationale survive same-base refreshes",()=>{
 const initial=createSourcePolicyDraft(policy());const edited=editSourcePolicyDraft(initial,{rulesJson:"[{\"id\":\"manual\"}]",maxUrlsPerJob:12,maxDistinctHostsPerJob:6,rationale:"Retain these local edits while status refreshes."});
 const refreshed=mergeSourcePolicyDraft(edited,policy());assert.equal(refreshed.rulesJson,"[{\"id\":\"manual\"}]");assert.equal(refreshed.maxUrlsPerJob,12);assert.equal(refreshed.maxDistinctHostsPerJob,6);assert.equal(refreshed.rationale,"Retain these local edits while status refreshes.");
 const reverted=editSourcePolicyDraft(refreshed,{rulesJson:refreshed.baseRulesJson,maxUrlsPerJob:refreshed.baseMaxUrlsPerJob,maxDistinctHostsPerJob:refreshed.baseMaxDistinctHostsPerJob,rationale:""});assert.equal(reverted.dirty,false);
});

test("dirty draft conflicts preserve content when the active policy changes; clean drafts reinitialize",()=>{
 const edited=editSourcePolicyDraft(createSourcePolicyDraft(policy()),{rulesJson:"[{\"id\":\"keep-me\"}]",rationale:"Keep this exact text during conflict."});
 const changed=mergeSourcePolicyDraft(edited,policy({...baseDefinition,automaticResearchSources:{...baseDefinition.automaticResearchSources,discovery:{...baseDefinition.automaticResearchSources.discovery,maxUrlsPerJob:15}}},"v2",2,"b".repeat(64)));
 assert.equal(changed.conflict?.current?.sha256,"b".repeat(64));assert.equal(changed.rulesJson,edited.rulesJson);assert.equal(changed.rationale,edited.rationale);assert.throws(()=>buildSourcePolicyRevisionDefinition(baseDefinition,changed),/changed while the local draft was dirty/);
 const staleRefresh=mergeSourcePolicyDraft(changed,policy());assert.equal(staleRefresh.conflict?.current?.sha256,"b".repeat(64));assert.equal(staleRefresh.rulesJson,edited.rulesJson);
 const noActive=mergeSourcePolicyDraft(edited,null);assert.ok(noActive.conflict);assert.equal(noActive.conflict?.current,null);assert.equal(noActive.rulesJson,edited.rulesJson);
 const clean=mergeSourcePolicyDraft(createSourcePolicyDraft(policy()),policy({...baseDefinition,automaticResearchSources:{...baseDefinition.automaticResearchSources,rules:[]}},"v2",2,"b".repeat(64)));
 assert.equal(clean.base?.id,"v2");assert.match(clean.rulesJson,/\[\]/);assert.equal(clean.dirty,false);
});

test("Trelleborg addition is idempotent and refuses to overwrite a different rule with the same ID",()=>{
 const once=addExactSourceRule(JSON.stringify(baseDefinition.automaticResearchSources.rules),trelleborg);assert.equal(once.added,true);
 const reordered={claimTerms:trelleborg.claimTerms,host:trelleborg.host,id:trelleborg.id,pathPrefix:trelleborg.pathPrefix,pathMatch:trelleborg.pathMatch,queryParameters:trelleborg.queryParameters,sourceType:trelleborg.sourceType,tier:trelleborg.tier,publisher:trelleborg.publisher,appliesTo:trelleborg.appliesTo,topicTerms:trelleborg.topicTerms,topicContextTerms:trelleborg.topicContextTerms};
 const twice=addExactSourceRule(once.rulesJson,reordered);assert.equal(twice.added,false);assert.equal(JSON.parse(twice.rulesJson).length,4);assert.throws(()=>addExactSourceRule(once.rulesJson,{...trelleborg,publisher:"Different source"}),/different rule already uses/);
});

test("revision builder submits all four edited rules and preserves disabled editorial/publication authority",()=>{
 const initial=createSourcePolicyDraft(policy());const rulesJson=addExactSourceRule(initial.rulesJson,trelleborg).rulesJson;const draft=editSourcePolicyDraft(initial,{rulesJson,maxUrlsPerJob:16,maxDistinctHostsPerJob:8,rationale:"Create a substantive source-only draft."});
 const submitted=buildSourcePolicyRevisionDefinition(baseDefinition,draft);assert.equal(submitted.automaticResearchSources.rules.length,4);assert.equal(submitted.automaticResearchSources.rules[3].id,trelleborg.id);assert.deepEqual(submitted.automaticEditorialApprovals,{enabled:false,stages:[]});assert.deepEqual(submitted.publication,{enabled:false});assert.equal(submitted.automaticResearchSources.discovery.maxUrlsPerJob,16);assert.equal(submitted.automaticResearchSources.discovery.maxDistinctHostsPerJob,8);
 assert.throws(()=>buildSourcePolicyRevisionDefinition(baseDefinition,initial),/no-op/);
});

test("dirty editor stays visible when a server candidate appears and submission stays blocked",()=>{
 const active=policy(),draft=editSourcePolicyDraft(createSourcePolicyDraft(active),{rulesJson:addExactSourceRule(JSON.stringify(baseDefinition.automaticResearchSources.rules),trelleborg).rulesJson,rationale:"Keep this draft visible while another candidate is open."});
 const openCandidate={id:"candidate",version:2,approvalStatus:"DRAFT"};
 assert.equal(shouldShowSourcePolicyEditor(openCandidate,draft),true);
 assert.equal(canCreateSourcePolicyRevision(openCandidate,active,draft),false);
 assert.equal(canCreateSourcePolicyRevision({ ...openCandidate,approvalStatus:"REVOKED"},active,draft),true);
 assert.equal(shouldShowSourcePolicyEditor(null,draft),true);
});
