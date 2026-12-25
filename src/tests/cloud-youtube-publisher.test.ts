import {test} from "node:test";
import assert from "node:assert/strict";
import {planPrivateUpload,buildResumableRequest} from "../cloud/youtube-publisher.js";
const channel="UC"+"a".repeat(22);const video=Buffer.alloc(16);video.write("ftyp",4);
const metadata={title:"Example video",description:"Example description",tags:["technology"]};
test("private request and stable content dedupe",()=>{const a=planPrivateUpload(channel,video,metadata);const b=planPrivateUpload(channel,video,{...metadata,title:"Changed title"});assert.equal(a.dedupeKey,b.dedupeKey);assert.notEqual(a.metadataSha256,b.metadataSha256);assert.equal(JSON.parse(buildResumableRequest(a,video.length).body).status.privacyStatus,"private");});
test("invalid channel or media rejected",()=>{assert.throws(()=>planPrivateUpload("wrong",video,metadata));assert.throws(()=>planPrivateUpload(channel,Buffer.alloc(16),metadata));});
