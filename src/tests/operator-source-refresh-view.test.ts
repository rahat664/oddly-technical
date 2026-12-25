import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { canSubmitSourceRefresh, sourceRefreshCardView } from "../operator/web/research-source-refresh-view.js";
import { ResearchSourceRefreshCard } from "../operator/web/ResearchSourceRefreshCard.js";

const target={jobId:"job-1",sourceId:"source-1",historicalContentSha256:"a".repeat(64),currentContentSha256:"a".repeat(64)};
const policy={id:"policy-1",version:4,sha256:"b".repeat(64)};
const ready={eligible:true,reasons:[],jobId:target.jobId,sourceId:target.sourceId,url:"https://example.org/source",schemaReady:true,
  policy,currentContentSha256:target.currentContentSha256,publicationDate:null,updateDate:null,updateDateProvenance:null,
  worker:{state:"absent",processIds:[]},latestOperation:null,latestCapture:null};

test("source refresh view safely handles unavailable and historical nullable metadata",()=>{
 for(const value of [null,undefined,{}, {eligible:false,schemaReady:false,reasons:["schema unavailable"],worker:null,latestCapture:null,latestOperation:null}]){
  const view=sourceRefreshCardView(value,target);
  assert.equal(view.eligible,false);assert.equal(view.workerState,"unknown");assert.deepEqual(view.workerProcessIds,[]);
  assert.equal(view.publicationDate,null);assert.equal(view.updateDate,null);assert.equal(view.latestCapture,null);assert.equal(view.latestOperation,null);
 }
 const old={...ready,worker:undefined,publicationDate:undefined,updateDate:undefined,latestCapture:undefined,latestOperation:undefined};
 const view=sourceRefreshCardView(old,target);assert.equal(view.eligible,false);assert.equal(view.workerState,"unknown");
});

test("source refresh is eligible only with complete exact job, source, hash, policy and idle-worker binding",()=>{
 const view=sourceRefreshCardView(ready,target);assert.equal(view.eligible,true);assert.equal(view.policy?.sha256,policy.sha256);
 for(const altered of [
  {...ready,jobId:"other-job"},{...ready,sourceId:"other-source"},{...ready,currentContentSha256:"c".repeat(64)},
  {...ready,policy:null},{...ready,schemaReady:false},{...ready,worker:{state:"present",processIds:[42]}},
  {...ready,worker:{state:"unknown",processIds:[]}},{...ready,reasons:["authorization unavailable"]},
  {...ready,eligible:false},
 ]) assert.equal(sourceRefreshCardView(altered,target).eligible,false);
});

test("refresh action requires admin, authenticated identity, actions, rationale and available readiness",()=>{
 const view=sourceRefreshCardView(ready,target);const access={actionsEnabled:true,identityAvailable:true,isAdmin:true,rationale:"Document why a fresh source capture is needed.",busy:false};
 assert.equal(canSubmitSourceRefresh(view,access),true);
 for(const altered of [
  {...access,isAdmin:false},{...access,identityAvailable:false},{...access,actionsEnabled:false},
  {...access,rationale:"short"},{...access,busy:true},
 ]) assert.equal(canSubmitSourceRefresh(view,altered),false);
 assert.equal(canSubmitSourceRefresh(sourceRefreshCardView(null,target),access),false);
});

test("absent update dates and capture history remain explicitly unavailable, not fabricated",()=>{
 const view=sourceRefreshCardView({...ready,publicationDate:null,updateDate:null,updateDateProvenance:null,latestCapture:null,latestOperation:null},target);
 assert.equal(view.eligible,true);assert.equal(view.publicationDate,null);assert.equal(view.updateDate,null);
 assert.equal(view.latestCapture,null);assert.equal(view.latestOperation,null);
});

test("refreshed capture drives current hash display and readiness while historical extraction hash stays distinct",()=>{
 const currentHash="c".repeat(64);const refreshed={...ready,currentContentSha256:currentHash,latestCapture:{id:"capture-v2",version:2,contentSha256:currentHash,responseSha256:"d".repeat(64),publicationDate:null,updateDate:"2026-03-27",capturedAt:"2026-11-07T00:00:00.000Z"}};
 const view=sourceRefreshCardView(refreshed,{...target,currentContentSha256:currentHash});assert.equal(view.eligible,true);assert.equal(view.latestCapture?.contentSha256,currentHash);
 const props={jobId:target.jobId,source:{id:target.sourceId,url:"https://example.org/source",sha256:target.historicalContentSha256,currentContentSha256:currentHash,refreshReadiness:refreshed as never},actionsEnabled:true,identityAvailable:true,isAdmin:true,onRefreshed:()=>{}};
 const markup=renderToStaticMarkup(React.createElement(ResearchSourceRefreshCard,props));
 assert.match(markup,new RegExp(`Current content SHA-256: ${currentHash}`));assert.match(markup,new RegExp(`Historical extraction SHA-256: ${target.historicalContentSha256}`));assert.match(markup,/Latest immutable capture v2/u);
});

test("refresh readiness rejects a mutable source pointer that differs from the latest immutable capture",()=>{
 const mismatched={...ready,currentContentSha256:"c".repeat(64),latestCapture:{id:"capture-v2",version:2,contentSha256:"d".repeat(64),responseSha256:null,publicationDate:null,updateDate:null,capturedAt:"2026-11-07T00:00:00.000Z"}};
 assert.equal(sourceRefreshCardView(mismatched,{...target,currentContentSha256:"c".repeat(64)}).eligible,false);
});

test("refresh card renders complete and historical readiness without throwing or submitting requests",()=>{
 const baseProps={jobId:target.jobId,source:{id:target.sourceId,url:"https://example.org/source",sha256:target.historicalContentSha256,currentContentSha256:target.currentContentSha256},actionsEnabled:true,identityAvailable:true,isAdmin:true,onRefreshed:()=>{}};
 const available=renderToStaticMarkup(React.createElement(ResearchSourceRefreshCard,{...baseProps,source:{...baseProps.source,refreshReadiness:ready as never}}));
 assert.match(available,/Source capture refresh · eligible/u);assert.match(available,/Current publication date: undated/u);assert.doesNotMatch(available,/Latest immutable capture/u);
 assert.match(available,/disabled=""/u); // rationale is empty, so explicit confirmation requirements keep dispatch disabled
 const historical=renderToStaticMarkup(React.createElement(ResearchSourceRefreshCard,{...baseProps,source:{...baseProps.source,refreshReadiness:{eligible:true,worker:null,reasons:null,policy:null} as never}}));
 assert.match(historical,/Source capture refresh · blocked/u);assert.match(historical,/Worker: unknown/u);assert.match(historical,/readiness is unavailable or incomplete/u);assert.match(historical,/disabled=""/u);
 const absent=renderToStaticMarkup(React.createElement(ResearchSourceRefreshCard,baseProps));
 assert.match(absent,/Source capture refresh · blocked/u);assert.match(absent,/Policy binding: unavailable/u);
});
