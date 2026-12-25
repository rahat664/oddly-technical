import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { getDatabasePath } from "../db/database.js";
import { hasPublishingQueueSchema, hasPublishingSchedulerWorkerSchema } from "../db/publishing-queue-schema.js";
import { PublishingSchedulerWorker, schedulerWorkerConfigFromEnv } from "../core/publishing-scheduler-worker.js";
import { createPublishingSchedulerDispatcher } from "../core/publishing-scheduler-dispatch.js";
import { getAccountToken } from "../core/publishing.js";
import { FacebookPublisher, YouTubePublisher } from "../core/publishing-providers.js";
import { facebookPublisherLifecyclePort } from "../core/facebook-reel-lifecycle.js";
import { metaGraphApiVersion } from "../core/publishing-config.js";
import { verifyYouTubeChannelIdentity } from "../core/publishing-oauth.js";

const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
async function main(){
  const config=schedulerWorkerConfigFromEnv();
  if(!config.enabled){console.log("Publishing scheduler is disabled. Set SCHEDULER_ENABLED=true for an explicit local DRY_RUN worker start.");return;}
  const db=new Database(getDatabasePath());db.pragma("foreign_keys=ON");db.pragma("busy_timeout=5000");
  let worker:PublishingSchedulerWorker|undefined,stopRequested=false,wake:(()=>void)|undefined,pollTimer:NodeJS.Timeout|undefined,stopFileTimer:NodeJS.Timeout|undefined;
  const stop=()=>{stopRequested=true;if(pollTimer)clearTimeout(pollTimer);pollTimer=undefined;wake?.();};
  process.once("SIGINT",stop);process.once("SIGTERM",stop);
  try{
    const stopFile=process.env.SCHEDULER_STOP_FILE?path.resolve(process.env.SCHEDULER_STOP_FILE):null;
    if(stopFile){stopFileTimer=setInterval(()=>{try{if(fs.existsSync(stopFile)){fs.unlinkSync(stopFile);stop();}}catch{/* Retry the stop request on the next poll. */}},250);}
    if(!hasPublishingQueueSchema(db)||!hasPublishingSchedulerWorkerSchema(db))throw new Error("publishing_scheduler_schema_unavailable_run_audited_migration");
    const dispatcher=createPublishingSchedulerDispatcher(db,{enabled:config.providerExecutionAuthorized,ports:{
      youtubeAdapter(accountId,destinationId){
        const account=db.prepare("SELECT remote_account_id,scopes_json,token_expires_at,status FROM publishing_accounts WHERE id=? AND platform='youtube'").get(accountId) as any;
        if(!account||account.status!=="connected"||account.remote_account_id!==destinationId)throw new Error("youtube_connected_destination_mismatch");
        let scopes:string[]=[];try{scopes=JSON.parse(account.scopes_json);}catch{/* fail closed */}
        if(!scopes.includes("https://www.googleapis.com/auth/youtube.force-ssl"))throw new Error("youtube_force_ssl_scope_missing");
        if(account.token_expires_at&&Date.parse(account.token_expires_at)<=Date.now())throw new Error("youtube_access_token_expired_refresh_required");
        const credential=getAccountToken(db,accountId,"youtube"),token=typeof credential?.accessToken==="string"?credential.accessToken:"";
        if(!token)throw new Error("youtube_access_token_missing");
        const publisher=new YouTubePublisher();
        return{platform:"youtube" as const,async execute(identity:any){await verifyYouTubeChannelIdentity(token,destinationId);await publisher.releasePublic({token,expectedChannelId:destinationId,videoId:identity.remoteVideoId,now:new Date()});return{remoteVideoId:identity.remoteVideoId,destinationId,visibility:"public" as const};},async verify(identity:any){const proof=await publisher.verifyPublicRelease({token,expectedChannelId:destinationId,videoId:identity.remoteVideoId});return{remoteVideoId:proof.videoId,destinationId:proof.channelId,visibility:proof.visibility,url:`https://www.youtube.com/watch?v=${encodeURIComponent(proof.videoId)}`};}};
      },
      facebookLifecyclePort(accountId,pageId){
        const account=db.prepare("SELECT remote_account_id,status FROM publishing_accounts WHERE id=? AND platform='facebook'").get(accountId) as any;
        if(!account||account.status!=="connected"||account.remote_account_id!==pageId)throw new Error("facebook_connected_page_mismatch");
        const credential=getAccountToken(db,accountId,"facebook"),token=typeof credential?.accessToken==="string"?credential.accessToken:"";
        if(!token)throw new Error("facebook_page_access_token_missing");
        return facebookPublisherLifecyclePort(new FacebookPublisher({graphApiVersion:metaGraphApiVersion()}),token);
      }
    }});
    worker=new PublishingSchedulerWorker(db,config,()=>new Date(),dispatcher);const status=await worker.start();
    console.log(JSON.stringify({event:"scheduler_started",workerId:status.workerId,processId:process.pid,mode:(db.prepare("SELECT mode FROM publishing_scheduler_config WHERE id='local'").get() as any).mode,initialCycle:status.lastCycleResult,providerExecution:"DISABLED",databasePath:getDatabasePath()}));
    while(!stopRequested){
      await new Promise<void>(resolve=>{wake=resolve;pollTimer=setTimeout(()=>{wake=undefined;pollTimer=undefined;resolve();},config.pollIntervalSeconds*1000);});
      if(stopRequested)break;
      try{const cycle=await worker.tick();console.log(JSON.stringify({event:"scheduler_cycle",...cycle,providerCalls:0}));}
      catch(error){const code=error instanceof Error?error.message:"scheduler_cycle_failed";console.error(JSON.stringify({event:"scheduler_stopped_safely",reason:code,providerCalls:0}));break;}
    }
  }finally{
    if(worker){try{const released=worker.stop();if(released)console.log(JSON.stringify({event:"scheduler_stopped",providerExecution:"DISABLED"}));}catch(error){console.error(JSON.stringify({event:"scheduler_stop_diagnostic",reason:error instanceof Error?error.message:"unknown"}));}}
    if(stopFileTimer)clearInterval(stopFileTimer);process.removeListener("SIGINT",stop);process.removeListener("SIGTERM",stop);db.close();
  }
}
main().catch(error=>{console.error(error instanceof Error?error.message:"publishing_scheduler_failed");process.exitCode=1;});
