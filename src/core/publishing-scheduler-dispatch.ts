import type Database from "better-sqlite3";
import type { PublicationExecutorAdapter } from "./publishing-executor.js";
import { createQueuePublicationDispatcher } from "./publishing-executor.js";
import { createFacebookNewReelLifecycleDispatcher, type FacebookNewReelLifecyclePort } from "./facebook-reel-lifecycle.js";
import { getFacebookNewReelAuthorization } from "./facebook-reel-queue.js";
import { getQueueBoundReleaseIntent } from "./publishing.js";
import { publicPublicationEnabled } from "./publishing.js";
import type { OperatorPrincipal } from "../operator/api/auth.js";
import { hasFacebookNewReelQueueSchema } from "../db/publishing-queue-schema.js";

export type SchedulerLivePorts={
  youtubeAdapter(accountId:string,destinationId:string):Promise<PublicationExecutorAdapter>|PublicationExecutorAdapter;
  facebookLifecyclePort(accountId:string,pageId:string):Promise<FacebookNewReelLifecyclePort>|FacebookNewReelLifecyclePort;
};

function activeAdmin(db:Database.Database,id:string|null|undefined):OperatorPrincipal|null{
  if(!id)return null;
  const row=db.prepare("SELECT id,username,role FROM operator_users WHERE id=? AND role='admin' AND disabled_at IS NULL").get(id) as any;
  return row?{id:row.id,username:row.username,role:row.role}:null;
}

/** Production DI seam. Port factories are invoked only after worker, DB, item and approval gates pass. */
export function createPublishingSchedulerDispatcher(db:Database.Database,input:{enabled:boolean;ports?:SchedulerLivePorts;now?:()=>Date}){
  return async(queueItemId:string,workerId:string,at:Date)=>{
    if(!input.enabled||!input.ports)return{state:"blocked" as const,reason:"provider_execution_disabled"};
    const q=db.prepare(`SELECT platform,account_id,destination_id,${hasFacebookNewReelQueueSchema(db)?"reel_lifecycle_state":"NULL AS reel_lifecycle_state"} FROM publishing_queue_items WHERE id=? AND state='preflight_verification' AND lease_owner=?`).get(queueItemId,workerId) as any;
    if(!q)return{state:"blocked" as const,reason:"publishing_queue_binding_or_due_state_invalid"};
    if(!publicPublicationEnabled(db,q.platform,q.account_id))return{state:"blocked" as const,reason:"public_publication_policy_disabled"};
    if(q.platform==="facebook"){
      if(!q.reel_lifecycle_state||q.reel_lifecycle_state==="LEGACY_STAGED")return{state:"blocked" as const,reason:"facebook_existing_draft_transition_unsupported"};
      const auth=getFacebookNewReelAuthorization(db,queueItemId,at),actor=activeAdmin(db,auth?.intent?.approvedBy);
      if(!actor||auth?.intent?.state!=="approved"||auth.intent.exactBinding!==true)return{state:"blocked" as const,reason:"facebook_new_reel_approval_actor_or_binding_invalid"};
      const port=await input.ports.facebookLifecyclePort(q.account_id,q.destination_id);
      return createFacebookNewReelLifecycleDispatcher(db,port,{publicExecutionEnabled:true,...(input.now?{now:input.now}:{})})(queueItemId,workerId,at);
    }
    const auth=getQueueBoundReleaseIntent(db,queueItemId),actor=activeAdmin(db,auth?.approvedBy);
    if(!actor||auth?.state!=="approved"||auth.exactBinding!==true)return{state:"blocked" as const,reason:"queue_release_approval_actor_or_binding_invalid"};
    const adapter=await input.ports.youtubeAdapter(q.account_id,q.destination_id);
    if(adapter.platform!=="youtube")return{state:"blocked" as const,reason:"provider_adapter_platform_mismatch"};
    return createQueuePublicationDispatcher(db,{actor,adapters:{youtube:adapter},liveDispatchEnabled:true,...(input.now?{now:input.now}:{})})(queueItemId,workerId,at);
  };
}
