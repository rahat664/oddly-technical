import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {getPublishingLivePilotReadiness} from '../core/publishing-live-pilot-readiness.js';
import {getAccountToken} from '../core/publishing.js';

const databasePath=path.resolve(process.argv[2]??'data/harness.db');
const db=new Database(databasePath,{readonly:true,fileMustExist:true});
const has=(name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const query=(sql:string,...args:any[])=>db.prepare(sql).all(...args);
const report:any={generatedAt:new Date().toISOString(),databasePath,integrity:db.pragma('quick_check'),providerWrites:0};
report.environmentPresence=Object.fromEntries(['PUBLISHING_TOKEN_ENCRYPTION_KEY','GOOGLE_OAUTH_CLIENT_ID','GOOGLE_OAUTH_CLIENT_SECRET','META_APP_ID','META_APP_SECRET'].map(name=>[name,Boolean(process.env[name])]));
report.services=await Promise.all([['operator','http://127.0.0.1:4310/api/health'],['dashboard','http://127.0.0.1:5173'],['llm','http://127.0.0.1:8080/health'],['search','http://127.0.0.1:8888']].map(async([name,url])=>{
 try{const response=await fetch(url!,{signal:AbortSignal.timeout(5000)});return {name,url,status:response.status,reachable:response.ok};}
 catch{return {name,url,reachable:false};}
}));
report.jobs=query('SELECT id,topic,status,current_stage FROM jobs');
report.failedStages=query("SELECT id,job_id,stage,status,attempt,error FROM stage_runs WHERE status='failed' ORDER BY rowid DESC LIMIT 20");
report.researchRuns=has('research_discovery_runs')?query('SELECT * FROM research_discovery_runs ORDER BY rowid DESC LIMIT 5').map((r:any)=>Object.fromEntries(Object.entries(r).filter(([k])=>/^(id|job_id|status|stop_reason|error|started_at|finished_at)$/.test(k)))):[];
report.productionSchedule=has('autonomous_production_config')?query('SELECT enabled,timezone,schedule_local_time,daily_limit,content_mode,auto_editorial_approval_enabled FROM autonomous_production_config'):[];
if(has('publishing_accounts')){
 report.publishing=getPublishingLivePilotReadiness(db);
 report.credentials=query("SELECT id,platform FROM publishing_accounts WHERE status='connected'").map((r:any)=>{
  try{getAccountToken(db,r.id,r.platform);return {...r,decryption:'pass'};}
  catch(e){return {...r,decryption:'blocked',reason:e instanceof Error&&/^[a-z_]+$/.test(e.message)?e.message:'credential_unavailable'};}
 });
}
report.media=query("SELECT id,job_id,output_json FROM stage_runs WHERE stage='render' AND status='completed' ORDER BY rowid DESC LIMIT 3").map((r:any)=>{
 const output=JSON.parse(r.output_json),video=output.video;
 if(!video?.path)return {stageRunId:r.id,reason:'video_manifest_missing'};
 const file=path.resolve(video.path),exists=fs.existsSync(file);
 if(!exists)return {stageRunId:r.id,jobId:r.job_id,exists:false};
 const actualSha256=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 const probe=spawnSync('ffprobe',['-v','error','-show_entries','format=duration:stream=codec_name,codec_type,width,height,r_frame_rate','-of','json',file],{encoding:'utf8',windowsHide:true,timeout:20_000});
 return {stageRunId:r.id,jobId:r.job_id,path:video.path,exists,hashMatches:actualSha256===video.sha256,sha256:actualSha256,probe:probe.status===0?JSON.parse(probe.stdout):{error:'ffprobe_failed'},targetDurationPass:video.durationSeconds>=30&&video.durationSeconds<=45};
});
db.close();
const destination=path.resolve('data/readiness',report.generatedAt.slice(0,10),report.generatedAt.replace(/[:.]/g,'-')+'-'+path.basename(databasePath)+'.json');
report.evidencePath=destination;
fs.mkdirSync(path.dirname(destination),{recursive:true});fs.writeFileSync(destination,JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
