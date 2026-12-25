import type Database from "better-sqlite3";
import {assertProductionApproved,checkedArtifact,PublishingPlatformSchema} from "./publishing.js";

/** Builds an editable suggestion only from the approved script and its persisted citations. */
export function suggestPublishingMetadata(db:Database.Database,jobId:string,artifactId:string,platformValue:unknown){
 const platform=PublishingPlatformSchema.parse(platformValue);
 assertProductionApproved(db,jobId,artifactId);checkedArtifact(db,jobId,artifactId);
 const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(jobId) as any;
 if(!job||job.status!=="completed"||job.current_stage!==null)throw new Error("publishing_job_not_terminal_completed");
 const render=db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='render' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(jobId) as {output_json:string|null}|undefined;
 const rendered=render?.output_json?JSON.parse(render.output_json):null;if(rendered?.video?.artifactId!==artifactId)throw new Error("publishing_artifact_is_not_approved_final_render");
 const run=db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(jobId) as {output_json:string|null}|undefined;
 const script=run?.output_json?JSON.parse(run.output_json):null;
 const narration=script?.content?.fullNarration,citations=script?.citations;
 if(typeof narration!=="string"||!narration.trim()||!Array.isArray(citations)||!citations.length)throw new Error("publishing_approved_script_citations_unavailable");
 const claimIds=[...new Set(citations.map((x:any)=>x?.claimId).filter((x:unknown):x is string=>typeof x==="string"))];
 const sourceUrls=[...new Set(citations.map((x:any)=>x?.sourceUrl).filter((x:unknown):x is string=>typeof x==="string"&&/^https:\/\//u.test(x)))];
 if(!claimIds.length||!sourceUrls.length||citations.some((x:any)=>!claimIds.includes(x?.claimId)||!sourceUrls.includes(x?.sourceUrl)))throw new Error("publishing_approved_script_citation_binding_invalid");
 const sourceAttribution=sourceUrls.join("\n");
 const description=`${narration.trim()}\n\nSources:\n${sourceUrls.map(url=>`- ${url}`).join("\n")}${platform==="facebook"?"\n\n#QRCode #ErrorCorrection":""}`;
 return {platform,sourceArtifactId:artifactId,title:platform==="youtube"?"How QR Code Error Correction Helps":"What QR Code Error Correction Can Do",description,tags:platform==="youtube"?["QR Code","error correction","technology"]:[],language:script.content.language??"en",categoryId:null,audience:{madeForKids:null,syntheticMediaDecision:"review_required" as const},sourceAttribution,claimIds,thumbnailArtifactId:null,reviewStatus:"DRAFT_REQUIRES_HUMAN_REVIEW" as const};
}
