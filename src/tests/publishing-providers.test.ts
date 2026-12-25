import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { buildFacebookInitialFinishBody,buildYoutubeDisclosureRepairRequest,buildYoutubePublicReleaseStatus,FacebookPublisher, YouTubePublisher, type Http } from "../core/publishing-providers.js";

function response(status: number, body: unknown, headers?: Record<string,string>) {
  return new Response(body === null ? null : JSON.stringify(body), { status, ...(headers ? { headers } : {}) });
}

test("YouTube disclosure repair builder binds exact PRIVATE video and preserves mutable status without transport",()=>{
 const built=buildYoutubeDisclosureRepairRequest({expectedVideoId:"WedlYOGdJPE",expectedChannelId:"UCgzDYUVyZWW79Hui8lByRvw",video:{id:"WedlYOGdJPE",snippet:{channelId:"UCgzDYUVyZWW79Hui8lByRvw"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:null,license:"youtube",embeddable:true,publicStatsViewable:false,publishAt:"2027-01-01T00:00:00Z",uploadStatus:"processed",madeForKids:false}}});
 assert.equal(built.method,"PUT");assert.equal(built.part,"status");assert.deepEqual(built.video.status,{privacyStatus:"private",license:"youtube",embeddable:true,publicStatsViewable:false,publishAt:"2027-01-01T00:00:00Z",selfDeclaredMadeForKids:false,containsSyntheticMedia:true});
 assert.throws(()=>buildYoutubeDisclosureRepairRequest({expectedVideoId:"wanted",expectedChannelId:"channel",video:{id:"other",snippet:{channelId:"channel"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false}}}),/identity_mismatch/);
 assert.throws(()=>buildYoutubeDisclosureRepairRequest({expectedVideoId:"v",expectedChannelId:"c",video:{id:"v",snippet:{channelId:"c"},status:{privacyStatus:"public",selfDeclaredMadeForKids:false}}}),/private_visibility_required/);
 assert.throws(()=>buildYoutubeDisclosureRepairRequest({expectedVideoId:"v",expectedChannelId:"c",video:{id:"v",snippet:{channelId:"c"},status:{privacyStatus:"private",selfDeclaredMadeForKids:true}}}),/audience_unverified/);
 assert.throws(()=>buildYoutubeDisclosureRepairRequest({expectedVideoId:"v",expectedChannelId:"c",video:{id:"v",snippet:{channelId:"c"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:false}}}),/existing_value_mismatch/);
});

test("YouTube disclosure repair source read is exact-ID GET with no fields projection and no write",async()=>{
 let calls=0;const publisher=new YouTubePublisher({fetch:async(url,init)=>{calls++;assert.equal(init?.method,undefined);assert.equal(new Headers(init?.headers).get("authorization"),"Bearer mock-access");const parsed=new URL(String(url));assert.equal(parsed.origin,"https://www.googleapis.com");assert.equal(parsed.pathname,"/youtube/v3/videos");assert.equal(parsed.searchParams.get("part"),"snippet,status");assert.equal(parsed.searchParams.get("id"),"video-existing");assert.equal(parsed.searchParams.has("fields"),false);return response(200,{items:[{id:"video-existing",snippet:{channelId:"channel-existing"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false}}]});}});
 const result=await publisher.readDisclosureRepairTarget({token:"mock-access",expectedChannelId:"channel-existing",videoId:"video-existing"});assert.equal(result.id,"video-existing");assert.equal(calls,1);
});

test("YouTube disclosure repair update sends only status for the exact private video",async()=>{
 let calls=0;const publisher=new YouTubePublisher({fetch:async(url,init)=>{calls++;const parsed=new URL(String(url));assert.equal(parsed.pathname,"/youtube/v3/videos");assert.equal(parsed.searchParams.get("part"),"status");assert.equal(parsed.searchParams.has("fields"),false);assert.equal(init?.method,"PUT");assert.equal(new Headers(init?.headers).get("authorization"),"Bearer mock-access");const body=JSON.parse(String(init?.body));assert.equal(body.id,"video-existing");assert.equal(body.status.privacyStatus,"private");assert.equal(body.status.selfDeclaredMadeForKids,false);assert.equal(body.status.containsSyntheticMedia,true);assert.equal(body.snippet,undefined);return response(200,{id:body.id});}});
 const request=buildYoutubeDisclosureRepairRequest({expectedVideoId:"video-existing",expectedChannelId:"channel-existing",video:{id:"video-existing",snippet:{channelId:"channel-existing"},status:{privacyStatus:"private",license:"youtube",embeddable:true,publicStatsViewable:false,publishAt:"2027-01-01T00:00:00Z",selfDeclaredMadeForKids:false}}});const result=await publisher.updateDisclosureRepair({token:"mock-access",request});assert.equal(result.httpStatus,200);assert.equal(result.acknowledgement.videoId,"video-existing");assert.equal(result.acknowledgement.containsSyntheticMediaPresent,false);assert.equal(calls,1);
});

test("YouTube disclosure repair update acknowledgement records field presence without treating it as read-back verification",async()=>{
 const request=buildYoutubeDisclosureRepairRequest({expectedVideoId:"video-existing",expectedChannelId:"channel-existing",video:{id:"video-existing",snippet:{channelId:"channel-existing"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false}}});
 const outcomes=[{id:"video-existing",snippet:{channelId:"channel-existing"},status:{privacyStatus:"private",containsSyntheticMedia:true}},{id:"video-existing",snippet:{channelId:"channel-existing"},status:{privacyStatus:"private",containsSyntheticMedia:false}},{id:"video-existing",snippet:{channelId:"channel-existing"},status:{privacyStatus:"private"}}];
 for(const [index,body] of outcomes.entries()){
  const publisher=new YouTubePublisher({fetch:async()=>response(200,body)});const result=await publisher.updateDisclosureRepair({token:"mock-access",request});
  assert.equal(result.acknowledgement.body,"parsed");assert.equal(result.acknowledgement.videoId,"video-existing");assert.equal(result.acknowledgement.channelId,"channel-existing");assert.equal(result.acknowledgement.privacyStatus,"private");
  assert.equal(result.acknowledgement.containsSyntheticMediaPresent,index<2);assert.equal(result.acknowledgement.containsSyntheticMedia,index===0?true:index===1?false:null);
 }
 const unreadable=new YouTubePublisher({fetch:async()=>new Response("",{status:200})});const result=await unreadable.updateDisclosureRepair({token:"mock-access",request});assert.equal(result.acknowledgement.body,"unreadable");assert.equal(result.acknowledgement.containsSyntheticMediaPresent,false);assert.equal(result.acknowledgement.containsSyntheticMedia,null);
});

test("Facebook release state is supported only for authorized new-upload finish; existing draft and schedule remain blocked",()=>{
 assert.deepEqual(buildFacebookInitialFinishBody({pageId:"page",videoId:"new-reel",state:"DRAFT",newUpload:true}),{upload_phase:"finish",video_id:"new-reel",video_state:"DRAFT"});
 assert.throws(()=>buildFacebookInitialFinishBody({pageId:"page",videoId:"new-reel",state:"PUBLISHED",newUpload:true}),/public_finish_authorization_required/);
 const binding={deliveryId:"delivery",artifactSha256:"a".repeat(64),metadataRevisionId:"metadata"},authorization={approved:true,pageId:"page",...binding,visibility:"PUBLIC" as const,expiresAt:new Date(Date.now()+60000).toISOString()};
 assert.equal(buildFacebookInitialFinishBody({pageId:"page",videoId:"new-reel",state:"PUBLISHED",newUpload:true,authorization,releaseBinding:binding}).video_state,"PUBLISHED");
 assert.throws(()=>buildFacebookInitialFinishBody({pageId:"page",videoId:"existing-reel",state:"PUBLISHED",newUpload:false,authorization,releaseBinding:binding}),/existing_reel_finish_transition_unsupported/);
 assert.throws(()=>buildFacebookInitialFinishBody({pageId:"page",videoId:"new-reel",state:"SCHEDULED",newUpload:true,scheduledPublishTime:1}),/scheduled_finish_contract_unverified/);
});

test("YouTube public/scheduled status builder preserves privacy, audience, disclosure, and rejects past schedule",()=>{
 const video={id:"new-video",snippet:{channelId:"channel"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:true,license:"youtube",embeddable:true,publicStatsViewable:false,uploadStatus:"processed"},processingDetails:{processingStatus:"succeeded"}};
 const published=buildYoutubePublicReleaseStatus({video,expectedVideoId:"new-video",expectedChannelId:"channel",now:new Date("2026-10-29T00:00:00Z")});assert.equal(published.part,"status");assert.equal(published.video.status.privacyStatus,"public");assert.equal(published.video.status.selfDeclaredMadeForKids,false);assert.equal(published.video.status.containsSyntheticMedia,true);assert.equal(published.video.status.license,"youtube");
 const scheduled=buildYoutubePublicReleaseStatus({video,expectedVideoId:"new-video",expectedChannelId:"channel",publishAt:"2026-10-30T00:00:00Z",now:new Date("2026-10-29T00:00:00Z")});assert.equal(scheduled.video.status.privacyStatus,"private");assert.equal(scheduled.video.status.publishAt,"2026-10-30T00:00:00.000Z");
 assert.throws(()=>buildYoutubePublicReleaseStatus({video,expectedVideoId:"new-video",expectedChannelId:"channel",publishAt:"2026-10-28T00:00:00Z",now:new Date("2026-10-29T00:00:00Z")}),/schedule_must_be_future/);
 assert.throws(()=>buildYoutubePublicReleaseStatus({video:{...video,status:{...video.status,containsSyntheticMedia:undefined}},expectedVideoId:"new-video",expectedChannelId:"channel"}),/synthetic_disclosure_unverified/);
 assert.throws(()=>buildYoutubePublicReleaseStatus({video,expectedVideoId:"wrong",expectedChannelId:"channel"}),/identity_mismatch/);
});

test("YouTube upload explicitly requests private visibility and verifies channel binding", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-")), file=path.join(dir,"video.mp4"); fs.writeFileSync(file,Buffer.from("video"));
  const calls:Array<{url:string;init:RequestInit|undefined}>=[];
  const fetcher:Http=async(url,init)=>{calls.push({url:String(url),init});if(calls.length===1)return response(200,null,{location:"https://www.googleapis.com/upload/session/1"});if(calls.length===2)return response(308,null);if(calls.length===3)return response(200,{id:"yt-1"});return response(200,{items:[{id:"yt-1",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",uploadStatus:"processed",selfDeclaredMadeForKids:false,containsSyntheticMedia:false},processingDetails:{processingStatus:"succeeded"}}]});};
  try { const result=await new YouTubePublisher({chunkBytes:262144,fetch:fetcher}).upload({token:"secret",expectedChannelId:"channel-1",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"Title",description:"Description",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}});assert.equal(result.remoteVideoId,"yt-1");assert.equal(new URL(calls[0]!.url).searchParams.get("notifySubscribers"),"false");assert.equal(JSON.parse(String(calls[0]?.init?.body)).status.privacyStatus,"private");assert.equal(JSON.parse(String(calls[0]?.init?.body)).status.containsSyntheticMedia,false);assert.equal(calls.length,4); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test("YouTube disclose metadata is sent in the status part and positively verified after upload",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-disclose-")),file=path.join(dir,"video.mp4");fs.writeFileSync(file,"video");
  const calls:Array<{url:string;init:RequestInit|undefined}>=[];
  const fetcher:Http=async(url,init)=>{calls.push({url:String(url),init});if(calls.length===1)return response(200,null,{location:"https://www.googleapis.com/upload/session/disclose"});if(calls.length===2)return response(308,null);if(calls.length===3)return response(200,{id:"yt-disclose"});return response(200,{items:[{id:"yt-disclose",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",uploadStatus:"processed",selfDeclaredMadeForKids:false,containsSyntheticMedia:true},processingDetails:{processingStatus:"succeeded"}}]});};
  try{
    const result=await new YouTubePublisher({chunkBytes:262144,fetch:fetcher}).upload({token:"mock-token",expectedChannelId:"channel-1",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"Title",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"disclose"}});
    const initUrl=new URL(calls[0]!.url),insert=JSON.parse(String(calls[0]!.init?.body));
    assert.equal(initUrl.searchParams.get("part"),"snippet,status");assert.equal(initUrl.searchParams.get("notifySubscribers"),"false");
    assert.deepEqual(insert.status,{privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:true});
    assert.equal(result.remoteVideoId,"yt-disclose");assert.equal((result.verified as any).status.containsSyntheticMedia,true);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("YouTube disclosure verification distinguishes missing, false, and unresolved decisions",async()=>{
  const metadata={title:"Title",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"disclose" as const};
  const verifyWith=async(status:any)=>new YouTubePublisher({fetch:async()=>response(200,{items:[{id:"yt-1",snippet:{channelId:"channel-1"},status,processingDetails:{processingStatus:"succeeded"}}]})}).verify({token:"mock-token",expectedChannelId:"channel-1",remoteVideoId:"yt-1",metadata});
  await assert.rejects(()=>verifyWith({privacyStatus:"private",selfDeclaredMadeForKids:false}),/youtube_synthetic_media_metadata_missing/);
  await assert.rejects(()=>verifyWith({privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:false}),/youtube_synthetic_media_metadata_not_verified/);
  await assert.rejects(()=>new YouTubePublisher({fetch:async()=>response(200,{items:[{id:"yt-1",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",containsSyntheticMedia:true},processingDetails:{processingStatus:"succeeded"}}]})}).verify({token:"mock-token",expectedChannelId:"channel-1",remoteVideoId:"yt-1",metadata}),/youtube_audience_metadata_missing/);
  await assert.rejects(()=>new YouTubePublisher({fetch:async()=>response(200,{items:[{id:"yt-1",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:false},processingDetails:{processingStatus:"succeeded"}}]})}).verify({token:"mock-token",expectedChannelId:"channel-1",remoteVideoId:"yt-1",metadata:{...metadata,syntheticMediaDecision:"review_required"}}),/youtube_synthetic_media_decision_required/);
});

test("YouTube existing-video read-back is owner-bound, requests status without a fields projection, and never writes",async()=>{
  const urls:string[]=[];const methods:string[]=[];
  const publisher=new YouTubePublisher({fetch:async(url,init)=>{urls.push(String(url));methods.push(init?.method??"GET");return response(200,{items:[{id:"yt-existing",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,madeForKids:false,containsSyntheticMedia:true,uploadStatus:"processed"},processingDetails:{processingStatus:"succeeded"}}]});}});
  const result=await publisher.verify({token:"mock-token",expectedChannelId:"channel-1",remoteVideoId:"yt-existing",metadata:{title:"Title",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"disclose"}});
  const url=new URL(urls[0]!);
  assert.equal(url.searchParams.get("id"),"yt-existing");
  assert.deepEqual(url.searchParams.get("part")?.split(",").sort(),["processingDetails","snippet","status"].sort());
  assert.equal(url.searchParams.has("fields"),false);
  assert.equal(methods[0],"GET");assert.equal(methods.some(method=>method==="PUT"||method==="POST"),false);
  assert.equal((result.verified as any).status.containsSyntheticMedia,true);
  assert.equal((result.verified as any).status.madeForKids,false);
});

test("YouTube private completion check verifies upload and processing independently of an absent disclosure field",async()=>{
 const calls:Array<{url:string;init:RequestInit|undefined}>=[];const publisher=new YouTubePublisher({fetch:async(url,init)=>{calls.push({url:String(url),init});return response(200,{items:[{id:"WedlYOGdJPE",snippet:{channelId:"UCgzDYUVyZWW79Hui8lByRvw"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,madeForKids:false,uploadStatus:"processed"},processingDetails:{processingStatus:"succeeded"}}]});}});
 const result=await publisher.verifyPrivateMediaCompletion({token:"mock-token",expectedChannelId:"UCgzDYUVyZWW79Hui8lByRvw",remoteVideoId:"WedlYOGdJPE",expectedMadeForKids:false});const url=new URL(calls[0]!.url);
 assert.equal(result.completionVerified,true);assert.equal(result.identity,"verified");assert.equal(result.privacy,"verified");assert.equal(result.selfDeclaredMadeForKids,"verified");assert.equal(result.madeForKids,"verified");assert.equal(result.uploadStatus,"processed");assert.equal(result.processingStatus,"succeeded");assert.equal(result.apiDisclosure,"missing");
 assert.equal(url.searchParams.get("id"),"WedlYOGdJPE");assert.deepEqual(url.searchParams.get("part")?.split(",").sort(),["processingDetails","snippet","status"].sort());assert.equal(url.searchParams.has("fields"),false);assert.equal(calls[0]?.init?.method,undefined);assert.equal(new Headers(calls[0]?.init?.headers).get("authorization"),"Bearer mock-token");
});

test("YouTube private completion check distinguishes missing, pending, failed, mismatched, and explicit disclosure values",async()=>{
 const base={id:"WedlYOGdJPE",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,madeForKids:false,uploadStatus:"processed"},processingDetails:{processingStatus:"succeeded"}};
 const inspect=async(item:any,items:any[]=[item])=>new YouTubePublisher({fetch:async()=>response(200,{items})}).verifyPrivateMediaCompletion({token:"mock-token",expectedChannelId:"channel-1",remoteVideoId:"WedlYOGdJPE",expectedMadeForKids:false});
 const omitted=await inspect({...base,processingDetails:undefined});assert.equal(omitted.processingStatus,"missing");assert.equal(omitted.completionVerified,false);
 const pending=await inspect({...base,processingDetails:{processingStatus:"processing"},status:{...base.status,uploadStatus:"uploaded"}});assert.equal(pending.processingStatus,"pending");assert.equal(pending.uploadStatus,"pending");assert.equal(pending.completionVerified,false);
 const failed=await inspect({...base,status:{...base.status,uploadStatus:"failed"},processingDetails:{processingStatus:"failed"}});assert.equal(failed.uploadStatus,"failed");assert.equal(failed.processingStatus,"failed");assert.equal(failed.completionVerified,false);
 const wrong=await inspect({...base,id:"wrong",snippet:{channelId:"wrong-channel"}});assert.equal(wrong.identity,"mismatch");assert.equal(wrong.completionVerified,false);
 const absentMadeForKids=await inspect({...base,status:{...base.status,madeForKids:undefined}});assert.equal(absentMadeForKids.madeForKids,"not_returned");assert.equal(absentMadeForKids.completionVerified,true);
 const disclosureFalse=await inspect({...base,status:{...base.status,containsSyntheticMedia:false}});assert.equal(disclosureFalse.apiDisclosure,"provider_false");assert.equal(disclosureFalse.completionVerified,true);
 const disclosureTrue=await inspect({...base,status:{...base.status,containsSyntheticMedia:true}});assert.equal(disclosureTrue.apiDisclosure,"provider_true");
 const disclosureNull=await inspect({...base,status:{...base.status,containsSyntheticMedia:null}});assert.equal(disclosureNull.apiDisclosure,"null");
 const multiple=await inspect(base,[base,base]);assert.equal(multiple.identity,"ambiguous");assert.equal(multiple.completionVerified,false);
});

test("YouTube existing-video read-back rejects channel, privacy, audience, and returned-ID mismatches",async()=>{
  const metadata={title:"Title",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"disclose" as const};
  const verifyWith=async(item:any)=>new YouTubePublisher({fetch:async()=>response(200,{items:[item]})}).verify({token:"mock-token",expectedChannelId:"channel-1",remoteVideoId:"yt-existing",metadata});
  await assert.rejects(()=>verifyWith({id:"yt-existing",snippet:{channelId:"other"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:true},processingDetails:{processingStatus:"succeeded"}}),/youtube_channel_binding_mismatch/);
  await assert.rejects(()=>verifyWith({id:"yt-existing",snippet:{channelId:"channel-1"},status:{privacyStatus:"public",selfDeclaredMadeForKids:false,containsSyntheticMedia:true},processingDetails:{processingStatus:"succeeded"}}),/youtube_private_visibility_not_verified/);
  await assert.rejects(()=>verifyWith({id:"yt-existing",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",selfDeclaredMadeForKids:true,containsSyntheticMedia:true},processingDetails:{processingStatus:"succeeded"}}),/youtube_audience_metadata_not_verified/);
  await assert.rejects(()=>verifyWith({id:"different-video",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",selfDeclaredMadeForKids:false,containsSyntheticMedia:true},processingDetails:{processingStatus:"succeeded"}}),/youtube_channel_binding_mismatch/);
});

test("YouTube rejects channel mismatch after upload verification", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-")), file=path.join(dir,"video.mp4"); fs.writeFileSync(file,"video");let n=0;
  const fetcher:Http=async()=>{n++;if(n===1)return response(200,null,{location:"https://www.googleapis.com/upload/session/1"});if(n===2)return response(308,null);if(n===3)return response(200,{id:"yt-1"});return response(200,{items:[{snippet:{channelId:"other"},status:{privacyStatus:"private"}}]});};
  try { await assert.rejects(()=>new YouTubePublisher({chunkBytes:262144,fetch:fetcher}).upload({token:"secret",expectedChannelId:"channel-1",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"Title",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}}),/channel_binding_mismatch/); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test("YouTube recovery probes the existing resumable session and checkpoints acknowledged ranges",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-recover-")),file=path.join(dir,"video.mp4");fs.writeFileSync(file,"video");const calls:Array<{url:string;init:RequestInit|undefined}>=[],acks:number[]=[];
 const fetcher:Http=async(url,init)=>{calls.push({url:String(url),init});if(calls.length===1)return response(308,null,{range:"bytes=0-1"});if(calls.length===2){assert.equal(new Headers(init?.headers).get("content-range"),"bytes 2-4/5");return response(200,{id:"yt-resumed"});}return response(200,{items:[{id:"yt-resumed",snippet:{channelId:"channel-1"},status:{privacyStatus:"private",uploadStatus:"processed",selfDeclaredMadeForKids:false,containsSyntheticMedia:false},processingDetails:{processingStatus:"succeeded"}}]});};
 try{const result=await new YouTubePublisher({chunkBytes:262144,fetch:fetcher}).upload({token:"secret",expectedChannelId:"channel-1",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"Title",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"},uploadUrl:"https://www.googleapis.com/upload/session/existing",onAcknowledged:async bytes=>{acks.push(bytes);}});assert.equal(result.remoteVideoId,"yt-resumed");assert.deepEqual(acks,[2,5]);assert.equal(calls.filter(c=>c.init?.method==="POST").length,0);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("YouTube expired resumable session fails closed without creating a replacement upload",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-expired-")),file=path.join(dir,"video.mp4");fs.writeFileSync(file,"video");let calls=0;
 const fetcher:Http=async()=>{calls++;return response(410,{error:{message:"expired"}});};
 try{await assert.rejects(()=>new YouTubePublisher({fetch:fetcher}).upload({token:"secret",expectedChannelId:"channel-1",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"Title",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"},uploadUrl:"https://www.googleapis.com/upload/session/expired"}),/youtube_upload_resume_http_410/u);assert.equal(calls,1);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("provider adapters reject an MP4 whose bytes do not match the registered artifact hash before transport",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-")),file=path.join(dir,"video.mp4");fs.writeFileSync(file,"changed");let calls=0;const fetcher:Http=async()=>{calls++;return response(500,{});};
 try{await assert.rejects(()=>new YouTubePublisher({fetch:fetcher}).upload({token:"secret",expectedChannelId:"channel-1",filePath:file,expectedSha256:crypto.createHash("sha256").update("registered").digest("hex"),metadata:{title:"x",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}}),/source_hash_mismatch/);assert.equal(calls,0);}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("Facebook Reel only finalizes as DRAFT and checks the upload host", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-")), file=path.join(dir,"video.mp4"); fs.writeFileSync(file,"video");const calls:Array<{url:string;init:RequestInit|undefined}>=[];
  const fetcher:Http=async(url,init)=>{calls.push({url:String(url),init});if(calls.length===1)return response(200,{video_id:"fb-1",upload_url:"https://rupload.facebook.com/video-upload/v1/fb-1"});if(calls.length===2)return response(200,{success:true});if(calls.length===3)return response(200,{success:true,video_id:"fb-1"});return response(200,{id:"fb-1",status:{video_status:"ready",processing_phase:{status:"complete"},publishing_phase:{status:"complete",publish_status:"draft"}}});};
  try {const result=await new FacebookPublisher({graphApiVersion:"v99.0",chunkBytes:262144,draftStatusDelayMs:0,fetch:fetcher}).uploadDraft({pageId:"page-1",pageToken:"secret",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"Title",description:"Description",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}});assert.equal(result.remoteVideoId,"fb-1");assert.equal(result.state,"draft");assert.equal(JSON.parse(String(calls[2]?.init?.body)).video_state,"DRAFT");assert.equal(calls[0]?.url,"https://graph.facebook.com/v99.0/page-1/video_reels");assert.equal(new URL(calls[3]!.url).searchParams.get("fields"),"id,status");assert.equal(new Headers(calls[1]?.init?.headers).get("authorization"),"OAuth secret");}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test("Facebook public Reel requires exact future authorization before start, finishes once as PUBLISHED, then verifies provider visibility",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-public-")),file=path.join(dir,"video.mp4");fs.writeFileSync(file,"video");const calls:Array<{url:string;init:RequestInit|undefined}>=[],hash=crypto.createHash("sha256").update("video").digest("hex");
 const fetcher:Http=async(url,init)=>{calls.push({url:String(url),init});if(calls.length===1)return response(200,{video_id:"fb-new",upload_url:"https://rupload.facebook.com/video-upload/v1/fb-new"});if(calls.length===2)return response(200,{success:true});if(calls.length===3)return response(200,{success:true,video_id:"fb-new"});return response(200,{id:"fb-new",status:{video_status:"ready",processing_phase:{status:"complete"},publishing_phase:{status:"complete",publish_status:"published"}}});};
 const metadata={title:"Title",description:"Description",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable" as const};
 try{const publisher=new FacebookPublisher({graphApiVersion:"v26.0",fetch:fetcher});const binding={deliveryId:"delivery-new",artifactSha256:hash,metadataRevisionId:"metadata-new"};const result=await publisher.uploadNewPublicReel({pageId:"page-1",pageToken:"mock-token",filePath:file,expectedSha256:hash,metadata,...binding,authorization:{approved:true,pageId:"page-1",...binding,visibility:"PUBLIC",expiresAt:"2099-01-01T00:00:00.000Z"}});assert.equal(result.remoteVideoId,"fb-new");assert.equal(result.state,"published");assert.equal(JSON.parse(String(calls[2]?.init?.body)).video_state,"PUBLISHED");assert.equal(calls.length,4);
  let deniedCalls=0;const denied=new FacebookPublisher({graphApiVersion:"v26.0",fetch:async()=>{deniedCalls++;return response(500,{})}});await assert.rejects(()=>denied.uploadNewPublicReel({pageId:"page-1",pageToken:"mock-token",filePath:file,expectedSha256:hash,metadata,...binding,authorization:{approved:true,pageId:"other-page",...binding,visibility:"PUBLIC",expiresAt:"2099-01-01T00:00:00.000Z"}}),/public_finish_authorization_required/);assert.equal(deniedCalls,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("Facebook requires an explicit Graph API version and rejects other transfer hosts", async () => {
  assert.throws(()=>new FacebookPublisher({graphApiVersion:""}),/version_must_be_explicit/);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-")), file=path.join(dir,"video.mp4");fs.writeFileSync(file,"video");
  const fetcher:Http=async()=>response(200,{video_id:"fb-1",upload_url:"https://evil.example/upload"});
  try {await assert.rejects(()=>new FacebookPublisher({graphApiVersion:"v99.0",fetch:fetcher}).uploadDraft({pageId:"page-1",pageToken:"secret",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"x",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}}),/upload_host_invalid/);}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test("Facebook does not call a Reel staged unless the provider confirms draft visibility", async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-")),file=path.join(dir,"video.mp4");fs.writeFileSync(file,"video");let n=0;
 const fetcher:Http=async()=>{n++;if(n===1)return response(200,{video_id:"fb-1",upload_url:"https://rupload.facebook.com/video-upload/v1/fb-1"});if(n===2)return response(200,{success:true});if(n===3)return response(200,{success:true,video_id:"fb-1"});return response(200,{id:"fb-1",from:{id:"page-1"},status:{video_status:"processing"}});};
 try{await assert.rejects(()=>new FacebookPublisher({graphApiVersion:"v99.0",fetch:fetcher}).uploadDraft({pageId:"page-1",pageToken:"token",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"x",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}}),/draft_visibility_not_verified/);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("Facebook video_status=draft alone is not proof of a non-public Reel draft",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ot-publish-")),file=path.join(dir,"video.mp4");fs.writeFileSync(file,"video");let n=0;
 const fetcher:Http=async()=>{n++;if(n===1)return response(200,{video_id:"fb-1",upload_url:"https://rupload.facebook.com/video-upload/v1/fb-1"});if(n===2)return response(200,{success:true});if(n===3)return response(200,{success:true});return response(200,{id:"fb-1",status:{video_status:"draft"}});};
 try{await assert.rejects(()=>new FacebookPublisher({graphApiVersion:"v26.0",draftStatusChecks:1,draftStatusDelayMs:0,fetch:fetcher}).uploadDraft({pageId:"page-1",pageToken:"token",filePath:file,expectedSha256:crypto.createHash("sha256").update("video").digest("hex"),metadata:{title:"x",description:"",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}}),/draft_visibility_not_verified/);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test("Facebook distinguishes an explicitly non-public draft from video processing readiness",async()=>{
 const fetcher:Http=async()=>response(200,{id:"fb-1",status:{video_status:"processing",processing_phase:{status:"in_progress"},publishing_phase:{status:"not_started",publish_status:"draft"}}});
 const result=await new FacebookPublisher({graphApiVersion:"v26.0",draftStatusChecks:1,draftStatusDelayMs:0,fetch:fetcher}).verifyDraft({pageId:"page-1",pageToken:"secret",remoteVideoId:"fb-1"});
 assert.equal(result.state,"processing");
});

test("Facebook refuses a provider status that reports public or scheduled publication",async()=>{
 const fetcher:Http=async()=>response(200,{id:"fb-1",status:{video_status:"ready",processing_phase:{status:"complete"},publishing_phase:{status:"complete",publish_status:"published"}}});
 await assert.rejects(()=>new FacebookPublisher({graphApiVersion:"v26.0",draftStatusChecks:1,draftStatusDelayMs:0,fetch:fetcher}).verifyDraft({pageId:"page-1",pageToken:"secret",remoteVideoId:"fb-1"}),/facebook_reel_nonpublic_state_violated/u);
});

test("Facebook ambiguous recovery never repeats finish when upload appears complete",async()=>{
 const calls:Array<{url:string;init:RequestInit|undefined}>=[];
 const fetcher:Http=async(url,init)=>{calls.push({url:String(url),init});return response(200,{id:"fb-existing",status:{uploading_phase:{status:"complete"},processing_phase:{status:"not_started"},publishing_phase:{status:"not_started"}}});};
 await assert.rejects(()=>new FacebookPublisher({graphApiVersion:"v26.0",draftStatusChecks:1,draftStatusDelayMs:0,fetch:fetcher}).recoverDraft({pageId:"page-1",pageToken:"secret",remoteVideoId:"fb-existing",metadata:{title:"Title",description:"Caption",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}}),/facebook_reel_finish_outcome_unresolved_operator_review_required/u);
 assert.equal(calls.length,1);assert.match(calls[0]!.url,/fb-existing\?fields=id,status/u);assert.equal(calls[0]!.init?.method,undefined);assert.ok(!calls.some(c=>c.url.includes("video_reels")));
});
test("Facebook recovery confirms an existing draft using reads only",async()=>{
 const calls:Array<{url:string;method:string|undefined}>=[];
 const fetcher:Http=async(url,init)=>{calls.push({url:String(url),method:init?.method});return response(200,{id:"fb-existing",status:{video_status:"ready",uploading_phase:{status:"complete"},processing_phase:{status:"complete"},publishing_phase:{status:"complete",publish_status:"draft"}}});};
 const result=await new FacebookPublisher({graphApiVersion:"v26.0",draftStatusChecks:1,draftStatusDelayMs:0,fetch:fetcher}).recoverDraft({pageId:"page-1",pageToken:"secret",remoteVideoId:"fb-existing",metadata:{title:"Title",description:"Caption",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}});
 assert.equal(result.state,"draft");assert.equal(calls.length,2);assert.ok(calls.every(call=>call.method===undefined));assert.ok(calls.every(call=>!call.url.includes("video_reels")));
});

test("Facebook status inspection is one GET for status and returns explicit draft evidence",async()=>{
 let captured:{url:string;init:RequestInit|undefined}|undefined;
 const fetcher:Http=async(url,init)=>{captured={url:String(url),init};return response(200,{id:"fb-existing",status:{video_status:"ready",uploading_phase:{status:"complete"},processing_phase:{status:"complete"},publishing_phase:{status:"complete",publish_status:"draft"}}});};
 const result=await new FacebookPublisher({graphApiVersion:"v26.0",fetch:fetcher}).inspectReelStatus({pageToken:"secret",remoteVideoId:"fb-existing"});
 assert.equal(captured?.url,"https://graph.facebook.com/v26.0/fb-existing?fields=status");assert.equal(captured?.init?.method,undefined);assert.equal(new Headers(captured?.init?.headers).get("authorization"),"Bearer secret");assert.equal(result.identity,"verified");assert.equal(result.publishStatus.value,"draft");assert.equal(result.processingPhase.value,"complete");
});

test("Facebook status inspection preserves absent visibility and sanitizes provider errors",async()=>{
 const absent:Http=async()=>response(200,{id:"fb-existing",status:{video_status:"processing",processing_phase:{status:"in_progress"}}});
 const result=await new FacebookPublisher({graphApiVersion:"v26.0",fetch:absent}).inspectReelStatus({pageToken:"secret",remoteVideoId:"fb-existing"});
 assert.equal(result.publishStatus.state,"missing");assert.equal(result.processingPhase.value,"in_progress");
 const denied:Http=async()=>response(400,{error:{type:"OAuthException",code:190,message:"bad token https://example.test/?access_token=secret",fbtrace_id:"trace-1"}});
 const error=await new FacebookPublisher({graphApiVersion:"v26.0",fetch:denied}).inspectReelStatus({pageToken:"secret",remoteVideoId:"fb-existing"});
 assert.equal(error.responseState,"provider_error");assert.equal(error.providerError?.code,190);assert.equal(error.providerError?.message?.includes("secret"),false);
});

test("Facebook recovery leaves an in-progress upload unresolved when provider supplies no safe resume offset",async()=>{
 let calls=0;const fetcher:Http=async()=>{calls++;return response(200,{id:"fb-existing",status:{uploading_phase:{status:"in_progress"},publishing_phase:{status:"not_started"}}});};
 await assert.rejects(()=>new FacebookPublisher({graphApiVersion:"v26.0",fetch:fetcher}).recoverDraft({pageId:"page-1",pageToken:"secret",remoteVideoId:"fb-existing",metadata:{title:"Title",description:"Caption",tags:[],language:"en",categoryId:null,madeForKids:false,syntheticMediaDecision:"not_applicable"}}),/facebook_reel_recovery_offset_unavailable/u);assert.equal(calls,1);
});
