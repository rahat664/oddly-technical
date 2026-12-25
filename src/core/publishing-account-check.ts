import type Database from "better-sqlite3";
import type {OperatorPrincipal} from "../operator/api/auth.js";
import {auditPublishingAccountCheck,getAccountToken,updatePublishingAccountToken} from "./publishing.js";
import {refreshYouTubeAccessToken,verifyYouTubeChannelIdentity} from "./publishing-oauth.js";
import {metaGraphApiVersion} from "./publishing-config.js";
import type {Http} from "./publishing-providers.js";

const fetcher:Http=async(input,init)=>fetch(input,{...init,signal:init?.signal??AbortSignal.timeout(12_000)});
// Refreshes are single-flight per account within a process. This prevents two
// simultaneous deliveries from racing and overwriting a rotated refresh token.
const youtubeRefreshes=new Map<string,Promise<any>>();
function verifiedMetaExpiry(value:unknown,label:string):string|null{
 if(value===undefined||value===null||value==="")throw new Error(`${label}_expiry_unverified`);
 const seconds=typeof value==="number"?value:typeof value==="string"?Number(value):Number.NaN;
 if(!Number.isFinite(seconds)||seconds<0)throw new Error(`${label}_expiry_invalid`);
 if(seconds===0)return null;
 const ms=seconds*1000,date=new Date(ms);if(!Number.isFinite(ms)||!Number.isFinite(date.getTime()))throw new Error(`${label}_expiry_invalid`);if(ms<=Date.now())throw new Error(`${label}_expired`);
 return date.toISOString();
}
const required=(name:string)=>{const value=process.env[name]?.trim();if(!value)throw new Error(`${name.toLowerCase()}_missing`);return value;};
function redactMessage(value:string,secrets:string[]){let out=value;for(const secret of secrets.filter(Boolean)){out=out.split(secret).join("[redacted]");try{out=out.split(encodeURIComponent(secret)).join("[redacted]");}catch{/* keep the raw-value redaction */}}return out.replace(/(?:access_token|input_token|client_secret|authorization_code)=([^&\s]+)/giu,"$1=[redacted]").replace(/\b(?:EA|EAA)[A-Za-z0-9]{24,}\b/gu,"[redacted token]").replace(/https?:\/\/\S+/gu,"[URL omitted]").replace(/[\r\n\t]+/gu," ").slice(0,400);}
export class MetaGraphHttpError extends Error{
 constructor(readonly details:{label:string;httpStatus:number;type:string|null;code:number|null;subcode:number|null;fbtraceId:string|null;safeMessage:string}){super(`${details.label}_http_${details.httpStatus}: Meta ${details.type??"Graph API"}${details.code===null?"":` code=${details.code}`}${details.subcode===null?"":` subcode=${details.subcode}`}${details.fbtraceId?` fbtrace_id=${details.fbtraceId}`:""}${details.safeMessage?` message=${details.safeMessage}`:""}`);this.name="MetaGraphHttpError";}
}
async function json(response:Response,label:string,secrets:string[]=[]){if(!response.ok){let e:any;try{e=(await response.clone().json() as any)?.error;}catch{/* non-JSON provider response */}const n=(v:unknown)=>v===undefined||v===null||v===""?null:Number.isInteger(Number(v))?Number(v):null;throw new MetaGraphHttpError({label,httpStatus:response.status,type:typeof e?.type==="string"?redactMessage(e.type,secrets):null,code:n(e?.code),subcode:n(e?.error_subcode),fbtraceId:typeof e?.fbtrace_id==="string"?redactMessage(e.fbtrace_id,secrets):null,safeMessage:typeof e?.message==="string"?redactMessage(e.message,secrets):""});}return await response.json() as any;}

/** Explicit authenticated check. No tokens, OAuth codes or app secrets are returned or audited. */
export async function checkPublishingAccount(db:Database.Database,accountId:string,actor:OperatorPrincipal,transport:Http=fetcher){
 const row=db.prepare("SELECT id,platform,remote_account_id,display_name,status,token_expires_at,tasks_json FROM publishing_accounts WHERE id=?").get(accountId) as any;
 if(!row||row.status!=="connected")throw new Error("publishing_account_unavailable");
 try{
  const token=getAccountToken(db,accountId,row.platform);
  if(row.platform==="youtube"){
   let expiresAt=row.token_expires_at as string|null;
   if(typeof token.refreshToken!=="string")throw new Error("youtube_refresh_token_missing_reconnect_required");
   if(!expiresAt||Date.parse(expiresAt)<=Date.now()+60_000){
    let refresh=youtubeRefreshes.get(accountId);
    if(!refresh){
      refresh=(async()=>{const refreshed=await refreshYouTubeAccessToken(token,transport);const refreshedExpiry=String(refreshed.expiresAt);updatePublishingAccountToken(db,accountId,refreshed,refreshedExpiry,actor);return refreshed;})();
      youtubeRefreshes.set(accountId,refresh);
    }
    try { const refreshed=await refresh; expiresAt=String(refreshed.expiresAt); await verifyYouTubeChannelIdentity(String(refreshed.accessToken),row.remote_account_id,transport); }
    finally { if(youtubeRefreshes.get(accountId)===refresh) youtubeRefreshes.delete(accountId); }
   }else { if(typeof token.accessToken!=="string"||!token.accessToken)throw new Error("youtube_access_token_missing"); await verifyYouTubeChannelIdentity(token.accessToken,row.remote_account_id,transport); }
   const scopes=JSON.parse((db.prepare("SELECT scopes_json FROM publishing_accounts WHERE id=?").get(accountId) as any).scopes_json) as string[];
   const requiredScopes=["https://www.googleapis.com/auth/youtube.upload","https://www.googleapis.com/auth/youtube.readonly"];
   const missingScopes=requiredScopes.filter(scope=>!scopes.includes(scope));if(missingScopes.length)throw new Error(`youtube_required_scopes_missing:${missingScopes.join(",")}`);
   const result={platform:"youtube",accountId,remoteAccountId:row.remote_account_id,displayName:row.display_name,identityVerified:true,tokenUsable:true,tokenExpiresAt:expiresAt,requiredScopesPresent:true,requiredPageTaskPresent:null};
   auditPublishingAccountCheck(db,accountId,actor,{ok:true,...result});return result;
  }
  if(row.platform!=="facebook")throw new Error("publishing_platform_invalid");
  const version=metaGraphApiVersion(),appId=required("META_APP_ID"),appSecret=required("META_APP_SECRET"),pageToken=String(token.accessToken??""),userToken=typeof token.userAccessToken==="string"?token.userAccessToken:"";
  if(!pageToken)throw new Error("facebook_page_token_missing");
  if(!userToken)throw new Error("facebook_user_access_token_missing_reconnect_required");
  const debugToken=async(inputToken:string,label:string)=>{const debugUrl=new URL(`https://graph.facebook.com/${version}/debug_token`);debugUrl.search=new URLSearchParams({input_token:inputToken,access_token:`${appId}|${appSecret}`}).toString();return (await json(await transport(debugUrl),label,[inputToken,appSecret,`${appId}|${appSecret}`])).data;};
  const pageTokenData=await debugToken(pageToken,"facebook_page_token_debug");
  if(pageTokenData?.is_valid!==true)throw new Error("facebook_page_token_invalid");
  if(pageTokenData.app_id!==appId)throw new Error("facebook_page_token_app_mismatch");
  if(typeof pageTokenData.type==="string"&&pageTokenData.type!=="PAGE")throw new Error("facebook_page_token_type_mismatch");
  const userTokenData=await debugToken(userToken,"facebook_user_token_debug");
  if(userTokenData?.is_valid!==true)throw new Error("facebook_user_token_invalid_reconnect_required");
  if(userTokenData.app_id!==appId)throw new Error("facebook_user_token_app_mismatch_reconnect_required");
  if(typeof userTokenData.type==="string"&&userTokenData.type!=="USER")throw new Error("facebook_user_token_type_mismatch_reconnect_required");
  const granted=new Set(Array.isArray(userTokenData.scopes)?userTokenData.scopes.filter((x:unknown)=>typeof x==="string"):[]);
  const requiredScopes=["pages_show_list","pages_read_engagement","pages_manage_posts"];
  const missingScopes=requiredScopes.filter(scope=>!granted.has(scope));
  if(missingScopes.length)throw new Error(`facebook_required_permissions_missing:${missingScopes.join(",")}`);
  const userGrantTargets=Array.isArray(userTokenData.granular_scopes)?userTokenData.granular_scopes:[];for(const scope of requiredScopes){const grant=userGrantTargets.find((x:any)=>x?.scope===scope);if(grant&&Array.isArray(grant.target_ids)&&!grant.target_ids.includes(row.remote_account_id))throw new Error(`facebook_permission_target_missing:${scope}`);}
  const expiry=verifiedMetaExpiry(pageTokenData.expires_at,"facebook_page_token");
  const userExpiry=verifiedMetaExpiry(userTokenData.expires_at,"facebook_user_token");
  const dataAccessExpiry=verifiedMetaExpiry(userTokenData.data_access_expires_at,"facebook_data_access");
  const pageUrl=`https://graph.facebook.com/${version}/${encodeURIComponent(row.remote_account_id)}?fields=id,name`;
  const page=await json(await transport(pageUrl,{headers:{Authorization:`Bearer ${pageToken}`}}),"facebook_page_identity",[pageToken,appSecret]);
  if(page.id!==row.remote_account_id||page.name!==row.display_name)throw new Error("facebook_page_identity_mismatch");
  const pagesUrl=new URL(`https://graph.facebook.com/${version}/me/accounts`);pagesUrl.searchParams.set("fields","id,name,access_token,tasks");
  const pages=await json(await transport(pagesUrl,{headers:{Authorization:`Bearer ${userToken}`}}),"facebook_managed_pages",[userToken,pageToken,appSecret]);
  if(!Array.isArray(pages.data))throw new Error("facebook_managed_pages_response_invalid");
  const managedPage=pages.data.find((x:any)=>x?.id===row.remote_account_id);
  if(!managedPage||managedPage.name!==row.display_name)throw new Error("facebook_managed_page_identity_mismatch");
  const tasks:string[]=Array.isArray(managedPage.tasks)?managedPage.tasks.filter((x:unknown):x is string=>typeof x==="string"):[];
  const contentTasks:ReadonlySet<string>=new Set(["CREATE_CONTENT","PROFILE_PLUS_CREATE_CONTENT"]);
  if(!tasks.some(task=>contentTasks.has(task)))throw new Error("facebook_page_create_content_task_required");
  const finiteExpiry=[expiry,userExpiry,dataAccessExpiry].filter((x):x is string=>x!==null).map(Date.parse);const result={platform:"facebook",accountId,remoteAccountId:row.remote_account_id,displayName:row.display_name,identityVerified:true,tokenUsable:true,apiVersion:version,requiredScopesPresent:true,requiredPageTaskPresent:true,tokenExpiresAt:finiteExpiry.length?new Date(Math.min(...finiteExpiry)).toISOString():null};
  auditPublishingAccountCheck(db,accountId,actor,{ok:true,...result,scopes:requiredScopes,tasks:tasks.filter(task=>contentTasks.has(task))});return result;
 }catch(error){
  const message=error instanceof Error?error.message:"publishing_account_check_failed";
  const missingPermission=message.match(/^facebook_required_permissions_missing:([a-z_,]+)$/u)?.[1]?.split(",").filter(scope=>["pages_show_list","pages_read_engagement","pages_manage_posts"].includes(scope));
  const code=missingPermission?.length?`facebook_required_permissions_missing:${missingPermission.join(",")}`:message.split(":")[0];
  const provider=error instanceof MetaGraphHttpError?{type:error.details.type,code:error.details.code,subcode:error.details.subcode,fbtraceId:error.details.fbtraceId,message:error.details.safeMessage,httpStatus:error.details.httpStatus}:undefined;
  auditPublishingAccountCheck(db,accountId,actor,{ok:false,platform:row.platform,remoteAccountId:row.remote_account_id,errorCode:code,...(provider?{provider}: {})});
  throw error;
 }
}
