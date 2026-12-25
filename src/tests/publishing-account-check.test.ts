import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {initializeSchema} from "../db/schema.js";
import {initializeOperatorAuthSchema,type OperatorPrincipal} from "../operator/api/auth.js";
import {initializePublishingSchema} from "../db/publishing-schema.js";
import {getAccountToken,saveConnectedAccount} from "../core/publishing.js";
import {checkPublishingAccount,MetaGraphHttpError} from "../core/publishing-account-check.js";
import type {Http} from "../core/publishing-providers.js";

const envKeys=["PUBLISHING_TOKEN_ENCRYPTION_KEY","GOOGLE_OAUTH_CLIENT_ID","GOOGLE_OAUTH_CLIENT_SECRET","META_APP_ID","META_APP_SECRET","META_GRAPH_API_VERSION"] as const;
function withEnv(values:Record<string,string>){const before=new Map(envKeys.map(key=>[key,process.env[key]]));for(const key of envKeys)delete process.env[key];Object.assign(process.env,values);return()=>{for(const key of envKeys){const value=before.get(key);if(value===undefined)delete process.env[key];else process.env[key]=value;}};}
function fixture(){const db=new Database(":memory:");db.pragma("foreign_keys=ON");initializeSchema(db);initializeOperatorAuthSchema(db);const actor:OperatorPrincipal={id:"check-admin",username:"check-admin",role:"admin"};db.prepare("INSERT INTO operator_users(id,username,role,password_salt,password_hash) VALUES(?,?,'admin',?,?)").run(actor.id,actor.username,Buffer.alloc(16),Buffer.alloc(64));initializePublishingSchema(db);return{db,actor};}
const ok=(body:unknown)=>new Response(JSON.stringify(body),{status:200,headers:{"content-type":"application/json"}});

test("authenticated YouTube check refreshes, verifies channel and persists rotated credentials without returning them",async()=>{
 const restore=withEnv({PUBLISHING_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,40).toString("base64"),GOOGLE_OAUTH_CLIENT_ID:"test-client",GOOGLE_OAUTH_CLIENT_SECRET:"test-secret"}),f=fixture();
 try{
  const account=saveConnectedAccount(f.db,{platform:"youtube",remoteAccountId:"target-channel",displayName:"Oddly Technical",tasks:[],scopes:["https://www.googleapis.com/auth/youtube.upload","https://www.googleapis.com/auth/youtube.readonly"],token:{accessToken:"old-access",refreshToken:"old-refresh"},tokenExpiresAt:"2000-01-01T00:00:00.000Z"},f.actor);let n=0;
  const transport:Http=async(input)=>{n++;if(n===1){assert.equal(String(input),"https://oauth2.googleapis.com/token");return ok({access_token:"new-access",refresh_token:"rotated-refresh",expires_in:3600});}const url=new URL(String(input));assert.equal(url.hostname,"www.googleapis.com");assert.equal(url.searchParams.get("mine"),"true");return ok({items:[{id:"target-channel"}]});};
  const result=await checkPublishingAccount(f.db,account.id,f.actor,transport);assert.equal(result.identityVerified,true);assert.equal(result.tokenUsable,true);assert.equal(n,2);assert.deepEqual(getAccountToken(f.db,account.id,"youtube"),{accessToken:"new-access",refreshToken:"rotated-refresh",expiresAt:result.tokenExpiresAt});
  const event=f.db.prepare("SELECT actor_operator_id,payload_json FROM publishing_audit_events WHERE account_id=? ORDER BY created_at DESC LIMIT 1").get(account.id) as any;assert.equal(event.actor_operator_id,f.actor.id);assert.equal(event.payload_json.includes("new-access"),false);assert.equal(event.payload_json.includes("rotated-refresh"),false);
 }finally{f.db.close();restore();}
});

test("concurrent YouTube readiness checks single-flight one refresh and retain the rotated token",async()=>{
 const restore=withEnv({PUBLISHING_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,46).toString("base64"),GOOGLE_OAUTH_CLIENT_ID:"test-client",GOOGLE_OAUTH_CLIENT_SECRET:"test-secret"}),f=fixture();
 try{
  const account=saveConnectedAccount(f.db,{platform:"youtube",remoteAccountId:"target-channel",displayName:"Oddly Technical",tasks:[],scopes:["https://www.googleapis.com/auth/youtube.upload","https://www.googleapis.com/auth/youtube.readonly"],token:{accessToken:"old-access",refreshToken:"old-refresh"},tokenExpiresAt:"2000-01-01T00:00:00.000Z"},f.actor);let refreshCalls=0;
  const transport:Http=async(input)=>{const url=new URL(String(input));if(url.hostname==="oauth2.googleapis.com"){refreshCalls++;await new Promise(resolve=>setTimeout(resolve,15));return ok({access_token:"new-access",refresh_token:"rotated-refresh",expires_in:3600});}return ok({items:[{id:"target-channel"}]});};
  await Promise.all([checkPublishingAccount(f.db,account.id,f.actor,transport),checkPublishingAccount(f.db,account.id,f.actor,transport)]);
  assert.equal(refreshCalls,1);assert.equal(getAccountToken(f.db,account.id,"youtube").refreshToken,"rotated-refresh");
 }finally{f.db.close();restore();}
});

test("Facebook check reads token permissions and exact Page tasks; missing scopes fail closed",async()=>{
 const restore=withEnv({PUBLISHING_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,41).toString("base64"),META_APP_ID:"meta-app",META_APP_SECRET:"meta-secret",META_GRAPH_API_VERSION:"v26.0"}),f=fixture();
 try{
  const account=saveConnectedAccount(f.db,{platform:"facebook",remoteAccountId:"page-target",displayName:"Oddly Technical",tasks:["CREATE_CONTENT"],scopes:[],token:{accessToken:"page-token",userAccessToken:"user-token"},tokenExpiresAt:"2099-01-01T00:00:00.000Z"},f.actor);let n=0;
  const transport:Http=async(input,init)=>{n++;const url=new URL(String(input));if(n<=2){assert.equal(url.pathname,"/v26.0/debug_token");assert.equal(url.searchParams.get("input_token"),n===1?"page-token":"user-token");assert.equal(url.searchParams.get("access_token"),"meta-app|meta-secret");return ok({data:{is_valid:true,app_id:"meta-app",type:n===1?"PAGE":"USER",expires_at:Date.now()/1000+3600,data_access_expires_at:Date.now()/1000+7200,scopes:["pages_show_list","pages_read_engagement","pages_manage_posts"]}});}if(n===3){assert.equal(url.pathname,"/v26.0/page-target");assert.equal(url.searchParams.get("fields"),"id,name");assert.equal(new Headers(init?.headers).get("authorization"),"Bearer page-token");return ok({id:"page-target",name:"Oddly Technical"});}assert.equal(url.pathname,"/v26.0/me/accounts");assert.equal(url.searchParams.get("fields"),"id,name,access_token,tasks");assert.equal(new Headers(init?.headers).get("authorization"),"Bearer user-token");return ok({data:[{id:"page-target",name:"Oddly Technical",tasks:["CREATE_CONTENT"]}]});};
  const result=await checkPublishingAccount(f.db,account.id,f.actor,transport);assert.equal(result.identityVerified,true);assert.equal(result.requiredScopesPresent,true);assert.equal(result.requiredPageTaskPresent,true);
  await assert.rejects(()=>checkPublishingAccount(f.db,account.id,f.actor,async(input)=>{const url=new URL(String(input));if(url.pathname.endsWith("debug_token"))return ok({data:{is_valid:true,app_id:"meta-app",expires_at:0,data_access_expires_at:0,scopes:["pages_show_list","pages_read_engagement"]}});throw new Error("unexpected page lookup");}),/facebook_required_permissions_missing:pages_manage_posts/u);const failedAudit=JSON.parse((f.db.prepare("SELECT payload_json FROM publishing_audit_events WHERE account_id=? AND event_type='publishing_account_readiness_checked' ORDER BY created_at DESC,rowid DESC LIMIT 1").get(account.id) as any).payload_json);assert.equal(failedAudit.errorCode,"facebook_required_permissions_missing:pages_manage_posts");
 }finally{f.db.close();restore();}
});

test("Facebook live task check accepts each supported Page task representation",async()=>{
 const restore=withEnv({PUBLISHING_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,45).toString("base64"),META_APP_ID:"meta-app",META_APP_SECRET:"meta-secret",META_GRAPH_API_VERSION:"v26.0"}),f=fixture();
 try{for(const task of ["CREATE_CONTENT","PROFILE_PLUS_CREATE_CONTENT"]){const account=saveConnectedAccount(f.db,{platform:"facebook",remoteAccountId:`page-${task}`,displayName:"Oddly Technical",tasks:[task],scopes:[],token:{accessToken:`page-${task}`,userAccessToken:`user-${task}`},tokenExpiresAt:null},f.actor);let call=0;const result=await checkPublishingAccount(f.db,account.id,f.actor,async(input)=>{call++;const url=new URL(String(input));if(url.pathname.endsWith("debug_token"))return ok({data:{is_valid:true,app_id:"meta-app",expires_at:0,data_access_expires_at:0,scopes:["pages_show_list","pages_read_engagement","pages_manage_posts"]}});if(url.pathname.endsWith("/me/accounts"))return ok({data:[{id:`page-${task}`,name:"Oddly Technical",tasks:[task]}]});return ok({id:`page-${task}`,name:"Oddly Technical"});});assert.equal(result.requiredPageTaskPresent,true);assert.equal(call,4);}}
 finally{f.db.close();restore();}
});

test("Facebook check rejects a mismatched Page identity even when permissions are present",async()=>{
 const restore=withEnv({PUBLISHING_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,42).toString("base64"),META_APP_ID:"meta-app",META_APP_SECRET:"meta-secret",META_GRAPH_API_VERSION:"v26.0"}),f=fixture();
 try{
  const account=saveConnectedAccount(f.db,{platform:"facebook",remoteAccountId:"page-target",displayName:"Oddly Technical",tasks:["CREATE_CONTENT"],scopes:[],token:{accessToken:"page-token",userAccessToken:"user-token"},tokenExpiresAt:null},f.actor);
  await assert.rejects(()=>checkPublishingAccount(f.db,account.id,f.actor,async(input)=>new URL(String(input)).pathname.endsWith("debug_token")?ok({data:{is_valid:true,app_id:"meta-app",expires_at:0,data_access_expires_at:0,scopes:["pages_show_list","pages_read_engagement","pages_manage_posts"]}}):ok({id:"other-page",name:"Other"})),/facebook_page_identity_mismatch/u);
 }finally{f.db.close();restore();}
});

test("Facebook account check requires the encrypted User token for live Page task verification",async()=>{
 const restore=withEnv({PUBLISHING_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,43).toString("base64"),META_APP_ID:"meta-app",META_APP_SECRET:"meta-secret",META_GRAPH_API_VERSION:"v26.0"}),f=fixture();
 try{const account=saveConnectedAccount(f.db,{platform:"facebook",remoteAccountId:"page-target",displayName:"Oddly Technical",tasks:["CREATE_CONTENT"],scopes:[],token:{accessToken:"page-token"},tokenExpiresAt:null},f.actor);let calls=0;await assert.rejects(()=>checkPublishingAccount(f.db,account.id,f.actor,async()=>{calls++;return ok({});}),/facebook_user_access_token_missing_reconnect_required/u);assert.equal(calls,0);}
 finally{f.db.close();restore();}
});

test("Meta HTTP 400 returns sanitized provider diagnostics without token-bearing material",async()=>{
 const restore=withEnv({PUBLISHING_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,44).toString("base64"),META_APP_ID:"meta-app",META_APP_SECRET:"meta-secret-value",META_GRAPH_API_VERSION:"v26.0"}),f=fixture();
 try{const account=saveConnectedAccount(f.db,{platform:"facebook",remoteAccountId:"page-target",displayName:"Oddly Technical",tasks:["CREATE_CONTENT"],scopes:[],token:{accessToken:"page-token-value",userAccessToken:"user-token-value"},tokenExpiresAt:null},f.actor);let call=0;await assert.rejects(()=>checkPublishingAccount(f.db,account.id,f.actor,async(input)=>{call++;if(call<=2)return ok({data:{is_valid:true,app_id:"meta-app",expires_at:0,data_access_expires_at:0,scopes:["pages_show_list","pages_read_engagement","pages_manage_posts"]}});return new Response(JSON.stringify({error:{type:"OAuthException",code:100,error_subcode:33,message:"Unsupported field tasks; token=page-token-value https://graph.facebook.com/?access_token=secret",fbtrace_id:"trace-safe-1"}}),{status:400});}),(error:unknown)=>{assert.ok(error instanceof MetaGraphHttpError);assert.match((error as Error).message,/facebook_page_identity_http_400/u);assert.match((error as Error).message,/OAuthException code=100 subcode=33/u);assert.match((error as Error).message,/fbtrace_id=trace-safe-1/u);assert.match((error as Error).message,/Unsupported field tasks/u);assert.doesNotMatch((error as Error).message,/page-token-value|meta-secret-value|https:\/\/graph\.facebook\.com/u);return true;});const audit=f.db.prepare("SELECT payload_json FROM publishing_audit_events WHERE account_id=? ORDER BY created_at DESC LIMIT 1").get(account.id) as {payload_json:string};assert.match(audit.payload_json,/trace-safe-1/u);assert.doesNotMatch(audit.payload_json,/page-token-value|user-token-value|meta-secret-value/u);}
 finally{f.db.close();restore();}
});
