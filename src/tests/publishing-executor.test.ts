import test from "node:test";
import assert from "node:assert/strict";
import { executeAuthorizedPublication, type PublicationExecutionStore } from "../core/publishing-executor.js";
import type { PublicReleaseExecutionIdentity } from "../core/publishing.js";

const identity:PublicReleaseExecutionIdentity={jobId:"job-a",deliveryId:"delivery-a",intentId:"intent-a",platform:"youtube",remoteVideoId:"video-a",destinationId:"channel-a",artifactId:"artifact-a",artifactSha256:"a".repeat(64),metadataRevisionId:"metadata-a",contentMode:"standalone_short"};
function store(){const calls:string[]=[];const persistence:PublicationExecutionStore={async reserve(value){calls.push(`reserve:${value.deliveryId}`);return{operationId:"op-a",expiresAt:"2026-10-29T01:00:00.000Z"}},async start(){calls.push("start")},async finish(value){calls.push(`finish:${value.outcome}`)}};return{persistence,calls}}

test("DRY_RUN executor validates intent but never invokes provider or writes credentials",async()=>{
 const s=store();let providerCalls=0;const result=await executeAuthorizedPublication(identity,{mode:"DRY_RUN",liveDispatchEnabled:true,store:s.persistence,adapters:{youtube:{platform:"youtube",async execute(){providerCalls++;throw Error("unexpected")},async verify(){providerCalls++;throw Error("unexpected")}}}});
 assert.equal(result.state,"dry_run");assert.equal(providerCalls,0);assert.deepEqual(s.calls,[]);
});

test("mock provider dispatch reserves before write and requires exact positive public read-back",async()=>{
 const s=store();const order:string[]=[];const adapter={platform:"youtube" as const,async execute(){order.push("write");return{remoteVideoId:"video-a",destinationId:"channel-a",visibility:"public" as const}},async verify(){order.push("readback");return{remoteVideoId:"video-a",destinationId:"channel-a",visibility:"public" as const}}};
 const result=await executeAuthorizedPublication(identity,{mode:"REVIEW_REQUIRED",liveDispatchEnabled:true,store:{async reserve(i){order.push(`reserve:${i.intentId}`);return{operationId:"op-a",expiresAt:"2026-10-29T01:00:00.000Z"}},async start(){order.push("start")},async finish(x){order.push(`audit:${x.outcome}`)}},adapters:{youtube:adapter},now:()=>new Date("2026-10-29T00:00:00Z")});
 assert.equal(result.state,"verified");assert.deepEqual(order,["reserve:intent-a","start","write","readback","audit:verified"]);
});

test("provider timeout after dispatch is durable ambiguous and never retried",async()=>{
 const s=store();let attempts=0;const result=await executeAuthorizedPublication(identity,{mode:"PREAPPROVED_AUTOMATION",liveDispatchEnabled:true,store:s.persistence,adapters:{youtube:{platform:"youtube",async execute(){attempts++;throw Error("network_timeout")},async verify(){throw Error("must_not_readback")}}},now:()=>new Date("2026-10-29T00:00:00Z")});
 assert.equal(result.state,"ambiguous");assert.equal(attempts,1);assert.deepEqual(s.calls,["reserve:delivery-a","start","finish:ambiguous"]);
});

test("wrong platform adapter and malformed artifact binding are blocked before any provider call",async()=>{
 const s=store();let calls=0;const adapters={facebook:{platform:"facebook" as const,async execute(){calls++;throw Error()},async verify(){calls++;throw Error()}}};
 const wrong=await executeAuthorizedPublication(identity,{mode:"REVIEW_REQUIRED",liveDispatchEnabled:true,store:s.persistence,adapters});assert.equal(wrong.state,"blocked");assert.equal(wrong.reason,"provider_adapter_unavailable");
 const bad=await executeAuthorizedPublication({...identity,artifactSha256:"bad"},{mode:"REVIEW_REQUIRED",liveDispatchEnabled:true,store:s.persistence,adapters:{youtube:{platform:"youtube",async execute(){calls++;throw Error()},async verify(){calls++;throw Error()}}}});assert.equal(bad.reason,"publication_binding_invalid");assert.equal(calls,0);
});
