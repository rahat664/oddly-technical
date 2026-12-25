import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { probeRenderedVideo } from "./render-engine.js";
import { decryptPublishingSecret } from "./publishing-crypto.js";

export type ProviderMetadata = {
  title: string; description: string; tags: string[]; language: string;
  categoryId: string | null; madeForKids: boolean | null; syntheticMediaDecision:"not_applicable"|"disclose"|"review_required";
};
export type Http = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type YouTubeConfig = { apiKeylessBaseUrl?: string; chunkBytes?: number; fetch?: Http };
export type FacebookConfig = { graphApiVersion: string; chunkBytes?: number; draftStatusChecks?: number; draftStatusDelayMs?: number; fetch?: Http };
export type FacebookReelMediaProbe={durationSeconds:number;width:number;height:number;fps:number;videoCodec:string;audioCodec:string};
export function validateFacebookReelMedia(probe:FacebookReelMediaProbe){
  if(!Number.isFinite(probe.durationSeconds)||probe.durationSeconds<4||probe.durationSeconds>60)throw new Error("facebook_reel_duration_out_of_range");
  if(!Number.isSafeInteger(probe.width)||!Number.isSafeInteger(probe.height)||probe.width<540||probe.height<960||Math.abs(probe.width/probe.height-9/16)>0.015)throw new Error("facebook_reel_portrait_dimensions_invalid");
  if(!Number.isFinite(probe.fps)||probe.fps<23)throw new Error("facebook_reel_frame_rate_invalid");
  if(probe.videoCodec!=="h264"||probe.audioCodec!=="aac")throw new Error("facebook_reel_encoding_invalid");
  return {durationSeconds:probe.durationSeconds,width:probe.width,height:probe.height,fps:probe.fps,videoCodec:probe.videoCodec,audioCodec:probe.audioCodec};
}
export type FacebookInitialFinishState="DRAFT"|"PUBLISHED"|"SCHEDULED";
export function facebookLongFormCapability(){return{state:"BLOCKED" as const,reason:"facebook_page_video_contract_unverified" as const,providerCallsAllowed:false as const};}
/** Meta documents state selection during initial finish; this does not transition an existing Reel. */
export function buildFacebookInitialFinishBody(input:{pageId:string;videoId:string;state:FacebookInitialFinishState;newUpload:boolean;authorization?:{approved:boolean;pageId:string;deliveryId:string;artifactSha256:string;metadataRevisionId:string;visibility:"PUBLIC";expiresAt:string};releaseBinding?:{deliveryId:string;artifactSha256:string;metadataRevisionId:string};scheduledPublishTime?:number}){
 if(!input.newUpload)throw new Error("facebook_existing_reel_finish_transition_unsupported");
 if(!input.pageId||!input.videoId||input.videoId.length>256)throw new Error("facebook_finish_video_id_invalid");
 const auth=input.authorization,binding=input.releaseBinding;if(input.state==="PUBLISHED"&&(!auth?.approved||auth.pageId!==input.pageId||!binding||auth.deliveryId!==binding.deliveryId||auth.artifactSha256!==binding.artifactSha256||auth.metadataRevisionId!==binding.metadataRevisionId||! /^[a-f\d]{64}$/iu.test(auth.artifactSha256)||auth.visibility!=="PUBLIC"||!Number.isFinite(Date.parse(auth.expiresAt))||Date.parse(auth.expiresAt)<=Date.now()))throw new Error("facebook_public_finish_authorization_required");
 if(input.state==="SCHEDULED"||input.scheduledPublishTime!==undefined)throw new Error("facebook_scheduled_finish_contract_unverified");
 return {upload_phase:"finish" as const,video_id:input.videoId,video_state:input.state};
}
export type YoutubePublicStatusResource={id:string;snippet?:{channelId?:string};status?:Record<string,unknown>;processingDetails?:{processingStatus?:string}};
/** Builds an exact status-part update while carrying forward writable status properties. */
export function buildYoutubePublicReleaseStatus(input:{video:YoutubePublicStatusResource;expectedVideoId:string;expectedChannelId:string;publishAt?:string;now?:Date}){
 const {video}=input;if(video.id!==input.expectedVideoId||video.snippet?.channelId!==input.expectedChannelId)throw new Error("youtube_release_identity_mismatch");const current=video.status;
 if(!current||current.privacyStatus!=="private")throw new Error("youtube_release_private_video_required");
 if(current.uploadStatus!=="processed"||video.processingDetails?.processingStatus!=="succeeded")throw new Error("youtube_release_processing_not_complete");
 if(typeof current.selfDeclaredMadeForKids!=="boolean")throw new Error("youtube_release_audience_unverified");
 if(typeof current.containsSyntheticMedia!=="boolean"||current.containsSyntheticMedia!==true)throw new Error("youtube_release_synthetic_disclosure_unverified");
 if(current.publishAt!==undefined)throw new Error("youtube_release_existing_schedule_or_history_unsupported");
 const status:Record<string,unknown>={};for(const key of ["privacyStatus","license","embeddable","publicStatsViewable","selfDeclaredMadeForKids","containsSyntheticMedia","madeForKids"]){if(current[key]!==undefined)status[key]=current[key];}
 if(input.publishAt!==undefined){const at=Date.parse(input.publishAt),now=(input.now??new Date()).getTime();if(!Number.isFinite(at)||at<=now)throw new Error("youtube_release_schedule_must_be_future");status.privacyStatus="private";status.publishAt=new Date(at).toISOString();}
 else status.privacyStatus="public";
 return{method:"PUT" as const,part:"status" as const,video:{id:input.expectedVideoId,status}};
}
export type YoutubeDisclosureRepairResource={id:string;snippet?:{channelId?:string};status?:Record<string,unknown>};
export type YoutubeDisclosureRepairUpdateAcknowledgement={body:"parsed"|"unreadable";videoIdPresent:boolean;videoId:string|null;channelIdPresent:boolean;channelId:string|null;privacyStatusPresent:boolean;privacyStatus:string|null;containsSyntheticMediaPresent:boolean;containsSyntheticMedia:boolean|null;containsSyntheticMediaType:"boolean"|"null"|"other"|"missing"|"unavailable"};
function summarizeYoutubeDisclosureRepairUpdateAcknowledgement(body:unknown,readable:boolean):YoutubeDisclosureRepairUpdateAcknowledgement{
 const root=body&&typeof body==="object"&&!Array.isArray(body)?body as Record<string,any>:{};
 const status=root.status&&typeof root.status==="object"&&!Array.isArray(root.status)?root.status as Record<string,unknown>:{};
 const snippet=root.snippet&&typeof root.snippet==="object"&&!Array.isArray(root.snippet)?root.snippet as Record<string,unknown>:{};
 const disclosure=status.containsSyntheticMedia;
 return{body:readable?"parsed":"unreadable",videoIdPresent:Object.hasOwn(root,"id"),videoId:typeof root.id==="string"?root.id:null,channelIdPresent:Object.hasOwn(snippet,"channelId"),channelId:typeof snippet.channelId==="string"?snippet.channelId:null,privacyStatusPresent:Object.hasOwn(status,"privacyStatus"),privacyStatus:typeof status.privacyStatus==="string"?status.privacyStatus:null,containsSyntheticMediaPresent:Object.hasOwn(status,"containsSyntheticMedia"),containsSyntheticMedia:typeof disclosure==="boolean"?disclosure:null,containsSyntheticMediaType:!readable?"unavailable":typeof disclosure==="boolean"?"boolean":Object.hasOwn(status,"containsSyntheticMedia")?disclosure===null?"null":"other":"missing"};
}
/** Validates and builds only; the application intentionally has no live update executor. */
export function buildYoutubeDisclosureRepairRequest(input:{video:YoutubeDisclosureRepairResource;expectedVideoId:string;expectedChannelId:string}){
 const {video}=input;if(video.id!==input.expectedVideoId||video.snippet?.channelId!==input.expectedChannelId)throw new Error("youtube_disclosure_repair_identity_mismatch");
 const current=video.status;if(!current||current.privacyStatus!=="private")throw new Error("youtube_disclosure_repair_private_visibility_required");
 if(current.selfDeclaredMadeForKids!==false)throw new Error("youtube_disclosure_repair_audience_unverified");
 if(current.containsSyntheticMedia===true)throw new Error("youtube_disclosure_already_verified");
 if(current.containsSyntheticMedia!==undefined&&current.containsSyntheticMedia!==null)throw new Error("youtube_disclosure_existing_value_mismatch");
 const status:Record<string,unknown>={};for(const key of ["privacyStatus","license","embeddable","publicStatsViewable","publishAt","selfDeclaredMadeForKids"]){if(current[key]!==undefined)status[key]=current[key];}
 status.privacyStatus="private";status.selfDeclaredMadeForKids=false;status.containsSyntheticMedia=true;
 return {method:"PUT" as const,part:"status" as const,video:{id:input.expectedVideoId,status}};
}
export type UploadResult = { remoteVideoId: string; state: string; verified: unknown };
export type YoutubeMediaCompletionCheck={httpStatus:number;responseItemCount:number;returnedVideoId:string|null;returnedChannelId:string|null;identity:"verified"|"mismatch"|"missing"|"ambiguous";privacy:"verified"|"mismatch"|"missing";selfDeclaredMadeForKids:"verified"|"mismatch"|"missing";madeForKids:"verified"|"mismatch"|"not_returned"|"invalid";uploadStatus:"processed"|"pending"|"failed"|"missing";processingStatus:"succeeded"|"pending"|"failed"|"missing";apiDisclosure:"missing"|"null"|"provider_true"|"provider_false"|"invalid";completionVerified:boolean};
export type FacebookReelStatusObservation={httpStatus:number;responseState:"success"|"provider_error"|"invalid_response";requestedVideoId:string;returnedVideoId:string|null;identity:"verified"|"mismatch"|"missing";videoStatus:{state:"value"|"missing"|"invalid";value:string|null};uploadingPhase:{state:"value"|"missing"|"invalid";value:string|null};processingPhase:{state:"value"|"missing"|"invalid";value:string|null};publishingPhase:{state:"value"|"missing"|"invalid";value:string|null};publishStatus:{state:"value"|"missing"|"invalid";value:string|null};providerError?:{type:string|null;code:number|null;subcode:number|null;traceId:string|null;message:string|null}};

function bearer(token: string) { return { Authorization: `Bearer ${token}` }; }
function jsonHeaders(token: string) { return { ...bearer(token), "Content-Type": "application/json" }; }
function checkResponse(response: Response, label: string) {
  if (!response.ok) throw new Error(`${label}_http_${response.status}`);
}
function safeProviderLabel(value:unknown):{state:"value"|"missing"|"invalid";value:string|null}{if(value===undefined)return{state:"missing",value:null};if(typeof value!=="string"||!value||value.length>80||!/^[A-Za-z0-9 _.-]+$/u.test(value))return{state:"invalid",value:null};return{state:"value",value};}
function safeMetaError(value:any){if(!value||typeof value!=="object")return undefined;const text=(x:unknown)=>typeof x==="string"?x.replace(/(?:access_token|input_token|client_secret|authorization_code)=([^&\s]+)/giu,"[redacted]").replace(/https?:\/\/\S+/gu,"[URL omitted]").replace(/[\r\n\t]+/gu," ").slice(0,300):null;const integer=(x:unknown)=>Number.isSafeInteger(x)?x as number:null;const trace=text(value.fbtrace_id);return{type:text(value.type),code:integer(value.code),subcode:integer(value.error_subcode),traceId:trace&&/^[A-Za-z0-9_-]{1,100}$/u.test(trace)?trace:null,message:text(value.message)};}
function safeGraphVersion(value: string) {
  if (!/^v\d+\.\d+$/u.test(value)) throw new Error("facebook_graph_api_version_must_be_explicit");
  return value;
}
function safeChunkSize(value: number | undefined) {
  const size = value ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(size) || size < 256 * 1024) throw new Error("publishing_chunk_size_invalid");
  return size;
}
function expectedSyntheticDisclosure(decision:ProviderMetadata["syntheticMediaDecision"]):boolean{
  if(decision==="disclose")return true;
  if(decision==="not_applicable")return false;
  throw new Error("youtube_synthetic_media_decision_required");
}
async function source(file: string, expectedSha256: string) {
  const resolved = path.resolve(file);
  const stat=fs.statSync(resolved);
  if (!stat.isFile()) throw new Error("publishing_source_not_file");
  if (stat.size===0) throw new Error("publishing_source_empty");
  if (!/^[a-f0-9]{64}$/u.test(expectedSha256)) throw new Error("publishing_source_expected_hash_invalid");
  const hash=crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(resolved)) hash.update(chunk);
  if(hash.digest("hex")!==expectedSha256)throw new Error("publishing_source_hash_mismatch");
  return {resolved,size:stat.size};
}
function readChunk(fd:number,start:number,length:number){const chunk=Buffer.allocUnsafe(length);let read=0;while(read<length){const count=fs.readSync(fd,chunk,read,length-read,start+read);if(count===0)throw new Error("publishing_source_truncated_during_upload");read+=count;}return chunk;}

/** Resumable YouTube upload. This adapter can only initialize uploads as PRIVATE. */
export class YouTubePublisher {
  private readonly fetcher: Http;
  constructor(private readonly config: YouTubeConfig = {}) { this.fetcher = config.fetch ?? fetch; }

  /** Bounded GET for the exact existing item; no update or upload methods are used. */
  async readDisclosureRepairTarget(input:{token:string;expectedChannelId:string;videoId:string}):Promise<YoutubeDisclosureRepairResource>{
    if(!input.token||!input.videoId||!input.expectedChannelId)throw new Error("youtube_disclosure_repair_read_input_invalid");
    const url=new URL("https://www.googleapis.com/youtube/v3/videos");url.search=new URLSearchParams({part:"snippet,status",id:input.videoId}).toString();
    const response=await this.fetcher(url,{headers:bearer(input.token),signal:AbortSignal.timeout(12_000)});checkResponse(response,"youtube_disclosure_repair_read");const body=await response.json() as any;
    if(!Array.isArray(body.items)||body.items.length!==1)throw new Error("youtube_disclosure_repair_exact_video_not_returned");const video=body.items[0] as YoutubeDisclosureRepairResource;
    if(video?.id!==input.videoId||video?.snippet?.channelId!==input.expectedChannelId)throw new Error("youtube_disclosure_repair_identity_mismatch");
    return video;
  }

  /** Fresh pre-write/post-write read for the exact video. No response fields projection is used. */
  async readDisclosureRepairExecutionTarget(input:{token:string;expectedChannelId:string;videoId:string}):Promise<YoutubeDisclosureRepairResource&{processingDetails?:{processingStatus?:string}}>{
    if(!input.token||!input.videoId||!input.expectedChannelId)throw new Error("youtube_disclosure_repair_read_input_invalid");
    const url=new URL("https://www.googleapis.com/youtube/v3/videos");url.search=new URLSearchParams({part:"snippet,status,processingDetails",id:input.videoId}).toString();
    const response=await this.fetcher(url,{headers:bearer(input.token),signal:AbortSignal.timeout(12_000)});checkResponse(response,"youtube_disclosure_repair_read");const body=await response.json() as any;
    if(!Array.isArray(body.items)||body.items.length!==1)throw new Error("youtube_disclosure_repair_exact_video_not_returned");const video=body.items[0] as YoutubeDisclosureRepairResource&{processingDetails?:{processingStatus?:string}};
    if(video?.id!==input.videoId||video?.snippet?.channelId!==input.expectedChannelId)throw new Error("youtube_disclosure_repair_identity_mismatch");
    return video;
  }

  /** Executes only the exact status-part repair body; it cannot change snippet data or visibility. */
  async updateDisclosureRepair(input:{token:string;request:ReturnType<typeof buildYoutubeDisclosureRepairRequest>}):Promise<{httpStatus:number;acknowledgement:YoutubeDisclosureRepairUpdateAcknowledgement}>{
    if(!input.token||input.request.method!=="PUT"||input.request.part!=="status"||input.request.video.status.privacyStatus!=="private"||input.request.video.status.selfDeclaredMadeForKids!==false||input.request.video.status.containsSyntheticMedia!==true)throw new Error("youtube_disclosure_repair_update_request_invalid");
    const url=new URL("https://www.googleapis.com/youtube/v3/videos");url.search=new URLSearchParams({part:"status"}).toString();
    const response=await this.fetcher(url,{method:"PUT",headers:jsonHeaders(input.token),body:JSON.stringify(input.request.video),signal:AbortSignal.timeout(15_000)});
    if(!response.ok)throw new Error(`youtube_disclosure_repair_update_http_${response.status}`);
    let body:unknown,readable=true;try{body=await response.json();}catch{readable=false;}
    return {httpStatus:response.status,acknowledgement:summarizeYoutubeDisclosureRepairUpdateAcknowledgement(body,readable)};
  }

  /** Explicit owner-authorized release for a newly staged eligible video; callers must reserve durable intent first. */
  async releasePublic(input:{token:string;expectedChannelId:string;videoId:string;publishAt?:string;now?:Date}):Promise<{state:"public"|"scheduled";verified:unknown}>{
    const before=await this.readReleaseTarget(input);const request=buildYoutubePublicReleaseStatus({video:before,expectedVideoId:input.videoId,expectedChannelId:input.expectedChannelId,...(input.publishAt?{publishAt:input.publishAt}:{}),...(input.now?{now:input.now}:{})});
    const url=new URL("https://www.googleapis.com/youtube/v3/videos");url.search=new URLSearchParams({part:"status"}).toString();
    const response=await this.fetcher(url,{method:"PUT",headers:jsonHeaders(input.token),body:JSON.stringify(request.video),signal:AbortSignal.timeout(15_000)});checkResponse(response,"youtube_public_release");
    const ack=await response.json() as any;if(ack?.id!==input.videoId||ack?.snippet?.channelId!==input.expectedChannelId)throw new Error("youtube_release_acknowledgement_identity_mismatch");
    const after=await this.readReleaseTarget(input),scheduled=Boolean(input.publishAt);if(after.status?.selfDeclaredMadeForKids!==before.status?.selfDeclaredMadeForKids||after.status?.containsSyntheticMedia!==true||after.status?.uploadStatus!=="processed"||after.processingDetails?.processingStatus!=="succeeded")throw new Error("youtube_release_status_readback_mismatch");if(scheduled){if(after.status?.privacyStatus!=="private"||Date.parse(String(after.status?.publishAt??""))!==Date.parse(input.publishAt!))throw new Error("youtube_release_schedule_readback_mismatch");return{state:"scheduled",verified:after};}
    if(after.status?.privacyStatus!=="public")throw new Error("youtube_public_visibility_not_verified");return{state:"public",verified:after};
  }

  /** Independent post-write GET used by the durable queue executor. */
  async verifyPublicRelease(input:{token:string;expectedChannelId:string;videoId:string}):Promise<{videoId:string;channelId:string;visibility:"public";evidence:unknown}> {
    const video=await this.readReleaseTarget({token:input.token,expectedChannelId:input.expectedChannelId,videoId:input.videoId});
    if(video.status?.privacyStatus!=="public")throw new Error("youtube_public_visibility_not_verified");
    if(video.status?.uploadStatus!=="processed"||video.processingDetails?.processingStatus!=="succeeded")throw new Error("youtube_release_processing_not_verified");
    if(typeof video.status?.selfDeclaredMadeForKids!=="boolean")throw new Error("youtube_release_audience_unverified");
    if(video.status?.containsSyntheticMedia!==true)throw new Error("youtube_release_synthetic_disclosure_unverified");
    return{videoId:input.videoId,channelId:input.expectedChannelId,visibility:"public",evidence:{id:input.videoId,channelId:input.expectedChannelId,privacyStatus:"public",uploadStatus:video.status.uploadStatus,processingStatus:video.processingDetails?.processingStatus,selfDeclaredMadeForKids:video.status.selfDeclaredMadeForKids,containsSyntheticMedia:true}};
  }

  private async readReleaseTarget(input:{token:string;expectedChannelId:string;videoId:string}):Promise<YoutubePublicStatusResource>{
    const params=new URLSearchParams({part:"snippet,status,processingDetails",id:input.videoId});const response=await this.fetcher(`https://www.googleapis.com/youtube/v3/videos?${params}`,{headers:bearer(input.token),signal:AbortSignal.timeout(12_000)});checkResponse(response,"youtube_release_read");const body=await response.json() as any;
    if(!Array.isArray(body?.items)||body.items.length!==1)throw new Error("youtube_release_exact_video_not_returned");const video=body.items[0] as YoutubePublicStatusResource;if(video?.id!==input.videoId||video?.snippet?.channelId!==input.expectedChannelId)throw new Error("youtube_release_identity_mismatch");return video;
  }

  async upload(input: { token: string; expectedChannelId: string; filePath: string; expectedSha256:string; metadata: ProviderMetadata; uploadUrl?: string; onSession?: (url: string) => Promise<void>; onAcknowledged?: (bytes:number,total:number)=>Promise<void>; onRemoteVideoId?: (id:string)=>Promise<void> }): Promise<UploadResult> {
    if(input.metadata.madeForKids===null)throw new Error("youtube_audience_decision_required");
    const containsSyntheticMedia=expectedSyntheticDisclosure(input.metadata.syntheticMediaDecision);
    const file=await source(input.filePath,input.expectedSha256);
    let session = input.uploadUrl;
    if (!session) {
      const response = await this.fetcher("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false", {
        method: "POST", headers: {
          ...bearer(input.token), "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(file.size), "X-Upload-Content-Type": "video/mp4",
        },
        body: JSON.stringify({
          snippet: { title: input.metadata.title, description: input.metadata.description, tags: input.metadata.tags,
            categoryId: input.metadata.categoryId ?? undefined, defaultLanguage: input.metadata.language },
          status: { privacyStatus: "private", selfDeclaredMadeForKids: input.metadata.madeForKids, containsSyntheticMedia },
        }),
      });
      checkResponse(response, "youtube_upload_init");
      session = response.headers.get("location") ?? undefined;
      if (!session) throw new Error("youtube_upload_session_missing");
      const parsed = new URL(session);
      if (parsed.protocol !== "https:" || parsed.hostname !== "www.googleapis.com") throw new Error("youtube_upload_session_host_invalid");
      await input.onSession?.(session);
    }
    const chunkSize = safeChunkSize(this.config.chunkBytes);
    let result: any;
    // Reconcile the server's acknowledged byte range before sending more data.
    const probe = await this.fetcher(session, { method: "PUT", headers: { ...bearer(input.token), "Content-Length":"0", "Content-Range":`bytes */${file.size}` } });
    let next = 0;
    if (probe.status === 308) {
      const range = probe.headers.get("range");
      if (range) { const match = /^bytes=0-(\d+)$/u.exec(range); if (!match) throw new Error("youtube_upload_range_invalid"); next = Number(match[1]) + 1;if(!Number.isSafeInteger(next)||next>file.size)throw new Error("youtube_upload_range_invalid");await input.onAcknowledged?.(next,file.size); }
    } else { checkResponse(probe,"youtube_upload_resume"); result=await probe.json(); }
    const fd=fs.openSync(file.resolved,"r");
    try { while (!result && next < file.size) {
      const start = next, end = Math.min(start + chunkSize, file.size) - 1;
      const response = await this.fetcher(session, { method: "PUT", headers: {
        ...bearer(input.token), "Content-Type": "video/mp4", "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${file.size}`,
      }, body: readChunk(fd,start,end-start+1) });
      if (response.status === 308) {
        const range = response.headers.get("range");
        if (!range) throw new Error("youtube_upload_acknowledgement_unknown");
        const match = /^bytes=0-(\d+)$/u.exec(range); if (!match) throw new Error("youtube_upload_range_invalid");
        const acknowledged = Number(match[1]) + 1;
        if (!Number.isSafeInteger(acknowledged) || acknowledged <= start || acknowledged > end+1 || acknowledged > file.size) throw new Error("youtube_upload_acknowledgement_invalid");
        next = acknowledged;
        await input.onAcknowledged?.(next,file.size);
        continue;
      }
      checkResponse(response, "youtube_upload_chunk");
      result = await response.json();
      next = file.size;
      await input.onAcknowledged?.(next,file.size);
    }} finally { fs.closeSync(fd); }
    const id = result?.id;
    if (typeof id !== "string" || !id) throw new Error("youtube_upload_remote_id_missing");
    await input.onRemoteVideoId?.(id);
    const verification=await this.verify({token:input.token,expectedChannelId:input.expectedChannelId,remoteVideoId:id,metadata:input.metadata});
    return {remoteVideoId:id,...verification};
  }

  async verify(input:{token:string;expectedChannelId:string;remoteVideoId:string;metadata:ProviderMetadata}):Promise<{state:string;verified:unknown}>{
    if(input.metadata.madeForKids===null)throw new Error("youtube_audience_decision_required");
    const expectedContainsSyntheticMedia=expectedSyntheticDisclosure(input.metadata.syntheticMediaDecision);
    const verify = await this.fetcher(`https://www.googleapis.com/youtube/v3/videos?part=snippet,status,processingDetails&id=${encodeURIComponent(input.remoteVideoId)}`, { headers: bearer(input.token) });
    checkResponse(verify, "youtube_video_verify");
    const body = await verify.json() as any;
    const item = body?.items?.[0];
    if (!item || item.id!==input.remoteVideoId || item.snippet?.channelId !== input.expectedChannelId) throw new Error("youtube_channel_binding_mismatch");
    if (item.status?.privacyStatus !== "private") throw new Error("youtube_private_visibility_not_verified");
    if(typeof item.status?.selfDeclaredMadeForKids!=="boolean")throw new Error("youtube_audience_metadata_missing");
    if(item.status.selfDeclaredMadeForKids!==input.metadata.madeForKids)throw new Error("youtube_audience_metadata_not_verified");
    if(typeof item.status?.containsSyntheticMedia!=="boolean")throw new Error("youtube_synthetic_media_metadata_missing");
    if(item.status.containsSyntheticMedia!==expectedContainsSyntheticMedia)throw new Error("youtube_synthetic_media_metadata_not_verified");
    const processing=item.processingDetails?.processingStatus;
    if (item.status?.uploadStatus === "failed" || item.status?.uploadStatus === "rejected"||processing==="failed") throw new Error("youtube_processing_failed");
    if(!processing)throw new Error("youtube_processing_status_missing");
    return {state:processing==="succeeded"&&item.status?.uploadStatus==="processed"?"staged":"processing",verified:item};
  }

  /** Independent read-only completion inspection. Synthetic-media disclosure is reported separately. */
  async verifyPrivateMediaCompletion(input:{token:string;expectedChannelId:string;remoteVideoId:string;expectedMadeForKids:false}):Promise<YoutubeMediaCompletionCheck>{
    const params=new URLSearchParams({id:input.remoteVideoId,part:"snippet,status,processingDetails"});
    const response=await this.fetcher(`https://www.googleapis.com/youtube/v3/videos?${params.toString()}`,{headers:bearer(input.token),signal:AbortSignal.timeout(12_000)});
    checkResponse(response,"youtube_media_completion_read");
    const body=await response.json() as any;const items=Array.isArray(body?.items)?body.items:[];const item=items.length===1?items[0]:null;
    const returnedVideoId=typeof item?.id==="string"?item.id:null,returnedChannelId=typeof item?.snippet?.channelId==="string"?item.snippet.channelId:null;
    const identity:YoutubeMediaCompletionCheck["identity"]=items.length===0?"missing":items.length!==1?"ambiguous":returnedVideoId!==input.remoteVideoId||returnedChannelId!==input.expectedChannelId?"mismatch":"verified";
    const privacy:YoutubeMediaCompletionCheck["privacy"]=typeof item?.status?.privacyStatus!=="string"?"missing":item.status.privacyStatus==="private"?"verified":"mismatch";
    const selfDeclaredMadeForKids:YoutubeMediaCompletionCheck["selfDeclaredMadeForKids"]=typeof item?.status?.selfDeclaredMadeForKids!=="boolean"?"missing":item.status.selfDeclaredMadeForKids===input.expectedMadeForKids?"verified":"mismatch";
    const madeForKids:YoutubeMediaCompletionCheck["madeForKids"]=item?.status?.madeForKids===undefined?"not_returned":typeof item.status.madeForKids!=="boolean"?"invalid":item.status.madeForKids===input.expectedMadeForKids?"verified":"mismatch";
    const uploadValue=item?.status?.uploadStatus;const uploadStatus:YoutubeMediaCompletionCheck["uploadStatus"]=typeof uploadValue!=="string"||!uploadValue?"missing":uploadValue==="processed"?"processed":uploadValue==="failed"||uploadValue==="rejected"?"failed":"pending";
    const processingValue=item?.processingDetails?.processingStatus;const processingStatus:YoutubeMediaCompletionCheck["processingStatus"]=typeof processingValue!=="string"||!processingValue?"missing":processingValue==="succeeded"?"succeeded":processingValue==="failed"?"failed":"pending";
    const disclosure=item?.status?.containsSyntheticMedia;const apiDisclosure:YoutubeMediaCompletionCheck["apiDisclosure"]=disclosure===undefined?"missing":disclosure===null?"null":typeof disclosure!=="boolean"?"invalid":disclosure?"provider_true":"provider_false";
    const completionVerified=identity==="verified"&&privacy==="verified"&&selfDeclaredMadeForKids==="verified"&&(madeForKids==="verified"||madeForKids==="not_returned")&&uploadStatus==="processed"&&processingStatus==="succeeded";
    return {httpStatus:response.status,responseItemCount:items.length,returnedVideoId,returnedChannelId,identity,privacy,selfDeclaredMadeForKids,madeForKids,uploadStatus,processingStatus,apiDisclosure,completionVerified};
  }
}

/** Stages a Facebook Page Reel as DRAFT. Public and scheduled modes are intentionally absent. */
export class FacebookPublisher {
  private readonly fetcher: Http;
  private readonly version: string;
  constructor(private readonly config: FacebookConfig) { this.version = safeGraphVersion(config.graphApiVersion); this.fetcher = config.fetch ?? fetch; }

  /** One bounded read-only status lookup for an existing Reel. Never starts or finishes an upload. */
  async inspectReelStatus(input:{pageToken:string;remoteVideoId:string}):Promise<FacebookReelStatusObservation>{
    const url=`https://graph.facebook.com/${this.version}/${encodeURIComponent(input.remoteVideoId)}?fields=status`;
    const response=await this.fetcher(url,{headers:bearer(input.pageToken),signal:AbortSignal.timeout(12_000)});
    let body:any;try{body=await response.json()}catch{return{httpStatus:response.status,responseState:"invalid_response",requestedVideoId:input.remoteVideoId,returnedVideoId:null,identity:"missing",videoStatus:{state:"missing",value:null},uploadingPhase:{state:"missing",value:null},processingPhase:{state:"missing",value:null},publishingPhase:{state:"missing",value:null},publishStatus:{state:"missing",value:null},...(response.ok?{}:{providerError:{type:null,code:null,subcode:null,traceId:null,message:null}})}}
    if(!response.ok){const providerError=safeMetaError(body?.error);return{httpStatus:response.status,responseState:"provider_error",requestedVideoId:input.remoteVideoId,returnedVideoId:typeof body?.id==="string"?body.id:null,identity:"missing",videoStatus:{state:"missing",value:null},uploadingPhase:{state:"missing",value:null},processingPhase:{state:"missing",value:null},publishingPhase:{state:"missing",value:null},publishStatus:{state:"missing",value:null},...(providerError?{providerError}:{})};}
    const returnedVideoId=typeof body?.id==="string"&&body.id.length<=256?body.id:null,status=body?.status&&typeof body.status==="object"?body.status:null;
    const phase=(parent:any,key:string)=>safeProviderLabel(parent&&Object.prototype.hasOwnProperty.call(parent,key)?parent[key]:undefined);
    const videoStatus=phase(status,"video_status"),uploadingPhase=phase(status?.uploading_phase,"status"),processingPhase=phase(status?.processing_phase,"status"),publishingPhase=phase(status?.publishing_phase,"status"),publishStatus=phase(status?.publishing_phase,"publish_status");
    return{httpStatus:response.status,responseState:status?"success":"invalid_response",requestedVideoId:input.remoteVideoId,returnedVideoId,identity:!returnedVideoId?"missing":returnedVideoId===input.remoteVideoId?"verified":"mismatch",videoStatus,uploadingPhase,processingPhase,publishingPhase,publishStatus};
  }

  async uploadDraft(input: { pageId: string; pageToken: string; filePath: string; expectedSha256:string; metadata: ProviderMetadata; onSession?: (url:string)=>Promise<void>; onRemoteVideoId?: (id:string)=>Promise<void> }): Promise<UploadResult> {
    return this.uploadNewReel(input,"DRAFT");
  }

  /** Publishes only as the first finish of a new Reel and only with an exact, unexpired authorization. */
  async uploadNewPublicReel(input:{pageId:string;pageToken:string;filePath:string;expectedSha256:string;metadata:ProviderMetadata;deliveryId:string;metadataRevisionId:string;authorization:{approved:boolean;pageId:string;deliveryId:string;artifactSha256:string;metadataRevisionId:string;visibility:"PUBLIC";expiresAt:string};onSession?:(url:string)=>Promise<void>;onRemoteVideoId?:(id:string)=>Promise<void>}):Promise<UploadResult>{
    return this.uploadNewReel(input,"PUBLISHED",input.authorization,{deliveryId:input.deliveryId,artifactSha256:input.expectedSha256,metadataRevisionId:input.metadataRevisionId});
  }

  /** Performs exactly one provider start. The caller must durably reserve first and persist the returned ID/session before any upload bytes. */
  async startNewReel(input:{pageId:string;pageToken:string}):Promise<{videoId:string;uploadUrl:string}>{
    if(!input.pageId||!input.pageToken)throw new Error("facebook_reel_start_credentials_missing");
    const response=await this.fetcher(`https://graph.facebook.com/${this.version}/${encodeURIComponent(input.pageId)}/video_reels`,{method:"POST",headers:jsonHeaders(input.pageToken),body:JSON.stringify({upload_phase:"start",access_token:input.pageToken})});
    checkResponse(response,"facebook_reel_start");let body:any;try{body=await response.json()}catch{throw new Error("facebook_reel_start_response_invalid");}
    if(typeof body?.video_id!=="string"||! /^[A-Za-z0-9_-]{1,256}$/u.test(body.video_id)||typeof body?.upload_url!=="string")throw new Error("facebook_reel_upload_session_invalid");
    const uploadUrl=new URL(body.upload_url);if(uploadUrl.protocol!=="https:"||uploadUrl.hostname!=="rupload.facebook.com")throw new Error("facebook_upload_host_invalid");
    return{videoId:body.video_id,uploadUrl:uploadUrl.toString()};
  }

  /** One-shot transfer to the exact persisted session. An uncertain response is never retried here. */
  async transferExistingNewReel(input:{pageId:string;pageToken:string;videoId:string;uploadUrlCiphertext:string;filePath:string;expectedSha256:string}):Promise<{httpStatus:number;success:true;bytes:number;media:ReturnType<typeof validateFacebookReelMedia>}>{
    if(!input.pageId||!input.pageToken||!/^[A-Za-z0-9_-]{1,256}$/u.test(input.videoId))throw new Error("facebook_reel_transfer_binding_invalid");
    // Decryption occurs only in the provider adapter immediately before the exact transfer.
    const uploadUrl=new URL(decryptPublishingSecret(input.uploadUrlCiphertext));if(uploadUrl.protocol!=="https:"||uploadUrl.hostname!=="rupload.facebook.com")throw new Error("facebook_upload_host_invalid");
    const file=await source(input.filePath,input.expectedSha256);if(path.extname(file.resolved).toLowerCase()!==".mp4")throw new Error("facebook_reel_mp4_required");
    const media=validateFacebookReelMedia(probeRenderedVideo(file.resolved));
    const bytes=fs.readFileSync(file.resolved);if(bytes.length!==file.size||crypto.createHash("sha256").update(bytes).digest("hex")!==input.expectedSha256)throw new Error("publishing_source_hash_mismatch");
    const response=await this.fetcher(uploadUrl,{method:"POST",headers:{Authorization:`OAuth ${input.pageToken}`,"Content-Type":"application/octet-stream",offset:"0",file_size:String(bytes.length)},body:bytes,signal:AbortSignal.timeout(120_000)});
    checkResponse(response,"facebook_reel_transfer");let body:any;try{body=await response.json()}catch{throw new Error("facebook_reel_transfer_response_unknown");}
    if(body?.success!==true)throw new Error("facebook_reel_transfer_acknowledgement_missing");
    return{httpStatus:response.status,success:true,bytes:bytes.length,media};
  }

  /** First finish for a new Reel only. Existing finished Drafts must not call this method. */
  async finishNewReelPublished(input:{pageId:string;pageToken:string;videoId:string;title:string;description:string;authorization:{approved:boolean;pageId:string;deliveryId:string;artifactSha256:string;metadataRevisionId:string;visibility:"PUBLIC";expiresAt:string};releaseBinding:{deliveryId:string;artifactSha256:string;metadataRevisionId:string}}):Promise<{httpStatus:number;accepted:true;videoId:string|null}>{
    const body=buildFacebookInitialFinishBody({pageId:input.pageId,videoId:input.videoId,state:"PUBLISHED",newUpload:true,authorization:input.authorization,releaseBinding:input.releaseBinding});
    const response=await this.fetcher(`https://graph.facebook.com/${this.version}/${encodeURIComponent(input.pageId)}/video_reels`,{method:"POST",headers:jsonHeaders(input.pageToken),body:JSON.stringify({...body,title:input.title,description:input.description,access_token:input.pageToken}),signal:AbortSignal.timeout(20_000)});
    checkResponse(response,"facebook_reel_finish");let result:any;try{result=await response.json()}catch{throw new Error("facebook_reel_finish_outcome_unknown");}
    if(result?.success!==true)throw new Error("facebook_reel_finish_acknowledgement_missing");
    if(typeof result.video_id==="string"&&result.video_id!==input.videoId)throw new Error("facebook_reel_finish_identity_mismatch");
    return{httpStatus:response.status,accepted:true,videoId:typeof result.video_id==="string"?result.video_id:null};
  }

  /** Bounded read-only verification; finish acknowledgment alone never proves publication. */
  async verifyNewReelPublished(input:{pageId:string;pageToken:string;videoId:string;checks?:number;delayMs?:number}):Promise<{verified:true;videoId:string;pageId:string;evidence:{returnedVideoId:string;uploadingStatus:string;processingStatus:string;publishingStatus:string;publishStatus:string;pageBinding:"page_scoped_start"}}>{
    if(!input.pageId||!input.pageToken||!/^[A-Za-z0-9_-]{1,256}$/u.test(input.videoId))throw new Error("facebook_reel_verify_binding_invalid");
    const checks=input.checks??3,delay=input.delayMs??500;if(!Number.isSafeInteger(checks)||checks<1||checks>5||!Number.isSafeInteger(delay)||delay<0||delay>5000)throw new Error("facebook_reel_verify_config_invalid");
    let last:any=null;
    for(let attempt=0;attempt<checks;attempt++){
      const response=await this.fetcher(`https://graph.facebook.com/${this.version}/${encodeURIComponent(input.videoId)}?fields=id,status`,{headers:bearer(input.pageToken),signal:AbortSignal.timeout(12_000)});checkResponse(response,"facebook_reel_publication_verify");
      try{last=await response.json()}catch{throw new Error("facebook_reel_publication_status_invalid");}
      if(last?.id!==input.videoId)throw new Error("facebook_reel_publication_identity_mismatch");if(!last?.status||typeof last.status!=="object")throw new Error("facebook_reel_publication_status_missing");
      const s=last.status,upload=String(s.uploading_phase?.status??"").toLowerCase(),processing=String(s.processing_phase?.status??"").toLowerCase(),publishing=String(s.publishing_phase?.status??"").toLowerCase(),publish=String(s.publishing_phase?.publish_status??"").toLowerCase();
      if([upload,processing,publishing,publish].includes("error"))throw new Error("facebook_reel_provider_reports_failure");
      if(upload==="complete"&&processing==="complete"&&publishing==="complete"&&publish==="published")return{verified:true,videoId:input.videoId,pageId:input.pageId,evidence:{returnedVideoId:input.videoId,uploadingStatus:upload,processingStatus:processing,publishingStatus:publishing,publishStatus:publish,pageBinding:"page_scoped_start"}};
      if(attempt+1<checks&&delay)await new Promise(resolve=>setTimeout(resolve,delay));
    }
    const status=last?.status??{};if(String(status.publishing_phase?.publish_status??"").toLowerCase()==="draft")throw new Error("facebook_reel_unexpected_draft_after_public_finish");
    throw new Error("facebook_reel_publication_not_verified");
  }

  private async uploadNewReel(input: { pageId: string; pageToken: string; filePath: string; expectedSha256:string; metadata: ProviderMetadata; onSession?: (url:string)=>Promise<void>; onRemoteVideoId?: (id:string)=>Promise<void> },finishState:"DRAFT"|"PUBLISHED",authorization?:{approved:boolean;pageId:string;deliveryId:string;artifactSha256:string;metadataRevisionId:string;visibility:"PUBLIC";expiresAt:string},releaseBinding?:{deliveryId:string;artifactSha256:string;metadataRevisionId:string}): Promise<UploadResult> {
    if(input.metadata.syntheticMediaDecision==="review_required")throw new Error("facebook_synthetic_media_decision_required");
    if(finishState==="PUBLISHED")buildFacebookInitialFinishBody({pageId:input.pageId,videoId:"pending-new-reel",state:"PUBLISHED",newUpload:true,authorization:authorization!,releaseBinding:releaseBinding!});
    const file=await source(input.filePath,input.expectedSha256);
    const root = `https://graph.facebook.com/${this.version}`;
    const session = await this.startNewReel({pageId:input.pageId,pageToken:input.pageToken});const uploadUrl=new URL(session.uploadUrl);
    await input.onSession?.(session.uploadUrl);
    await input.onRemoteVideoId?.(session.videoId);
    const chunkSize = safeChunkSize(this.config.chunkBytes);
    const fd=fs.openSync(file.resolved,"r");
    try { for (let offset = 0; offset < file.size; offset += chunkSize) {
      const chunk = readChunk(fd,offset,Math.min(chunkSize,file.size-offset));
      const transferred = await this.fetcher(uploadUrl, { method: "POST", headers: {
        Authorization: `OAuth ${input.pageToken}`, "Content-Type": "application/octet-stream",
        offset: String(offset), file_size: String(file.size),
      }, body: chunk });
      checkResponse(transferred, "facebook_reel_transfer");
      const acknowledgment = await transferred.json() as any;
      if (acknowledgment.success === false) throw new Error("facebook_reel_transfer_rejected");
    }} finally { fs.closeSync(fd); }
    const finish = await this.fetcher(`${root}/${encodeURIComponent(input.pageId)}/video_reels`, {
      method: "POST", headers: jsonHeaders(input.pageToken),
      body: JSON.stringify({ ...buildFacebookInitialFinishBody({pageId:input.pageId,videoId:session.videoId,state:finishState,newUpload:true,...(authorization&&releaseBinding?{authorization,releaseBinding}:{})}),
        title: input.metadata.title, description: input.metadata.description, access_token: input.pageToken }),
    });
    checkResponse(finish, "facebook_reel_finish");
    const finished = await finish.json() as any;
    if (finished.success !== true && finished.video_id !== session.videoId) throw new Error("facebook_reel_finish_unconfirmed");
    if(finishState==="PUBLISHED"){
      const verified=await this.verifyPublished({pageToken:input.pageToken,remoteVideoId:session.videoId});return{remoteVideoId:session.videoId,state:"published",verified:verified.verified};
    }
    const verified=await this.verifyDraft({pageId:input.pageId,pageToken:input.pageToken,remoteVideoId:session.videoId});return { remoteVideoId: session.videoId, state: verified.state, verified: verified.verified };
  }

  async verifyPublished(input:{pageToken:string;remoteVideoId:string}):Promise<{verified:unknown}>{
    const response=await this.fetcher(`https://graph.facebook.com/${this.version}/${encodeURIComponent(input.remoteVideoId)}?fields=id,status`,{headers:bearer(input.pageToken),signal:AbortSignal.timeout(12_000)});checkResponse(response,"facebook_publication_verify");const body=await response.json() as any;if(body?.id!==input.remoteVideoId||!body.status||typeof body.status!=="object")throw new Error("facebook_publication_identity_unverified");const status=body.status;if(String(status.publishing_phase?.publish_status??"").toLowerCase()!=="published")throw new Error("facebook_public_visibility_not_verified");if(String(status.processing_phase?.status??"").toLowerCase()!=="complete"&&String(status.video_status??"").toLowerCase()!=="ready")throw new Error("facebook_publication_processing_not_complete");return{verified:body};
  }

  /** A Reel is non-public only when Meta's publishing_phase explicitly reports draft. */
  async verifyDraft(input:{pageId:string;pageToken:string;remoteVideoId:string}):Promise<{state:"processing"|"draft";verified:unknown}>{
    const checks=this.config.draftStatusChecks??3,delay=this.config.draftStatusDelayMs??500;
    if(!Number.isSafeInteger(checks)||checks<1||checks>5||!Number.isSafeInteger(delay)||delay<0||delay>5000)throw new Error("facebook_draft_poll_config_invalid");
    const root=`https://graph.facebook.com/${this.version}`;let last:any;
    for(let attempt=0;attempt<checks;attempt++){
      const response=await this.fetcher(`${root}/${encodeURIComponent(input.remoteVideoId)}?fields=id,status`,{headers:bearer(input.pageToken)});
      checkResponse(response,"facebook_reel_verify");last=await response.json() as any;
      if(last.id!==input.remoteVideoId)throw new Error("facebook_reel_identity_mismatch");
      const status=last.status;
      if(!status||typeof status!=="object")throw new Error("facebook_reel_status_invalid");
      const publishStatus=String(status.publishing_phase?.publish_status??"").toLowerCase();
      if(publishStatus==="published"||publishStatus==="scheduled")throw new Error("facebook_reel_nonpublic_state_violated");
      if(publishStatus==="error"||status.processing_phase?.status==="error"||status.publishing_phase?.status==="error")throw new Error("facebook_reel_processing_failed");
      if(publishStatus==="draft"){
        const processingComplete=status.processing_phase?.status==="complete"||String(status.video_status??"").toLowerCase()==="ready";
        return {state:processingComplete?"draft":"processing",verified:last};
      }
      if(attempt+1<checks&&delay)await new Promise(resolve=>setTimeout(resolve,delay));
    }
    throw new Error("facebook_draft_visibility_not_verified");
  }

  /** Reconciles an existing Reel only. It never creates a replacement upload session. */
  async recoverDraft(input:{pageId:string;pageToken:string;remoteVideoId:string;metadata:ProviderMetadata}):Promise<{state:"processing"|"draft";verified:unknown}>{
    const root=`https://graph.facebook.com/${this.version}`;
    const response=await this.fetcher(`${root}/${encodeURIComponent(input.remoteVideoId)}?fields=id,status`,{headers:bearer(input.pageToken)});
    checkResponse(response,"facebook_reel_recovery_status");
    const body=await response.json() as any;
    if(body?.id!==input.remoteVideoId||!body.status||typeof body.status!=="object")throw new Error("facebook_reel_recovery_status_invalid");
    const status=body.status;
    const publish=String(status.publishing_phase?.publish_status??"").toLowerCase();
    const upload=String(status.uploading_phase?.status??"").toLowerCase();
    if(publish==="published"||publish==="scheduled")throw new Error("facebook_reel_nonpublic_state_violated");
    if(publish==="draft")return this.verifyDraft({pageId:input.pageId,pageToken:input.pageToken,remoteVideoId:input.remoteVideoId});
    // A previous finish may have succeeded even when its response was lost. Recovery is
    // deliberately read-only: never repeat finish or create a second Reel automatically.
    if(upload==="complete"&&String(status.publishing_phase?.status??"").toLowerCase()==="not_started")throw new Error("facebook_reel_finish_outcome_unresolved_operator_review_required");
    if(upload==="in_progress")throw new Error("facebook_reel_recovery_offset_unavailable");
    throw new Error("facebook_reel_recovery_state_ambiguous");
  }
}
