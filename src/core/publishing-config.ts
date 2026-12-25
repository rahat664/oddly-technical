import { loadConfigFile } from "../config/loader.js";

/** An explicit process setting wins; the checked-in local publishing policy is the fallback. */
export function metaGraphApiVersion():string{
  const policy=loadConfigFile("publishing-policy.yaml").data as any;
  const value=(process.env.META_GRAPH_API_VERSION?.trim()||policy.facebook?.graphApiVersion||"").trim();
  if(!/^v\d+\.\d+$/u.test(value))throw new Error("meta_graph_api_version_invalid");
  return value;
}

export type YoutubeDisclosureRepairTarget={jobId:string;deliveryId:string;videoId:string;channelId:string};
/** The root policy grants one exact media identity; intent activation is separately audited at runtime. */
export function matchesYoutubeDisclosureRepairTarget(policyTarget:unknown,target:YoutubeDisclosureRepairTarget):boolean{
  if(!policyTarget||typeof policyTarget!=="object")return false;const value=policyTarget as Record<string,unknown>;
  return value.jobId===target.jobId&&value.deliveryId===target.deliveryId&&value.videoId===target.videoId&&value.channelId===target.channelId;
}
export function youtubeDisclosureRepairTargetAllowed(target:YoutubeDisclosureRepairTarget):boolean{
  const policy=loadConfigFile("publishing-policy.yaml").data as any;
  return matchesYoutubeDisclosureRepairTarget(policy.youtube?.disclosureRepairTarget,target);
}
