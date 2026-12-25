import {createHash} from "node:crypto";
export type UploadIntent={channelId:string;videoSha256:string;metadataSha256:string;dedupeKey:string;privacyStatus:"private";title:string;description:string;tags:string[]};
export function planPrivateUpload(channelId:string,video:Uint8Array,metadata:{title:string;description:string;tags:readonly string[]}):UploadIntent{
 if(!/^UC[A-Za-z0-9_-]{22}$/.test(channelId)||video.length<12||video.length>100000000||Buffer.from(video.subarray(4,8)).toString("ascii")!=="ftyp")throw new Error("invalid_upload_media");
 if(!metadata.title.trim()||metadata.title.length>100||Buffer.byteLength(metadata.description)>5000||metadata.tags.length>15||metadata.tags.some(t=>!t.trim()||t.length>60)||metadata.tags.join(",").length>450||/[<>]/.test(metadata.title+metadata.description))throw new Error("invalid_upload_metadata");
 const videoSha256=createHash("sha256").update(video).digest("hex");
 const tags=[...metadata.tags];const metadataSha256=createHash("sha256").update(JSON.stringify({title:metadata.title,description:metadata.description,tags,privacyStatus:"private"})).digest("hex");
 const dedupeKey=createHash("sha256").update(channelId+":"+videoSha256).digest("hex");
 return {channelId,videoSha256,metadataSha256,dedupeKey,privacyStatus:"private",title:metadata.title,description:metadata.description,tags};
}
export function buildResumableRequest(intent:UploadIntent,bytes:number){
 if(intent.privacyStatus!=="private"||!Number.isSafeInteger(bytes)||bytes<12||bytes>100000000)throw new Error("invalid_upload_request");
 return {url:"https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet%2Cstatus",method:"POST" as const,headers:{"Content-Type":"application/json","X-Upload-Content-Type":"video/mp4","X-Upload-Content-Length":String(bytes)},body:JSON.stringify({snippet:{title:intent.title,description:intent.description,tags:intent.tags},status:{privacyStatus:"private"}})};
}
// No network transport until durable approval, OAuth channel binding and upload reconciliation exist.
