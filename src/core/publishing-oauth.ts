import crypto from "node:crypto";
import type Database from "better-sqlite3";
import type {OperatorPrincipal} from "../operator/api/auth.js";
import {assertActiveOperator} from "../operator/api/auth.js";
import {decryptPublishingSecret,encryptPublishingSecret} from "./publishing-crypto.js";
import {saveConnectedAccount} from "./publishing.js";
import {preserveCredentialBeforeKeyChange} from "./publishing-credential-recovery.js";
import type {Http} from "./publishing-providers.js";
import {metaGraphApiVersion} from "./publishing-config.js";

type Platform="youtube"|"facebook";
type Candidate={remoteAccountId:string;displayName:string;tasks:string[];scopes:string[];token:Record<string,unknown>;expiresAt:string|null;verifiedAppId?:string};
type FacebookReauthorizationFlow={mode:"reauthorize";accountId:string;remoteAccountId:string;expectedDisplayName:string;expectedUpdatedAt:string;expectedTokenCiphertextHash:string;expectedSnapshotHash:string;returnJobId:string};
type YouTubeGrantFlow={mode:"youtube_incremental_grant";accountId:string;remoteAccountId:string;expectedDisplayName:string;expectedUpdatedAt:string;expectedTokenCiphertextHash:string;expectedSnapshotHash:string;returnJobId:string;verifier:string};
type YouTubeReauthorizationFlow={mode:"youtube_reauthorization";accountId:string;remoteAccountId:string;expectedDisplayName:string;expectedUpdatedAt:string;expectedTokenCiphertextHash:string;expectedSnapshotHash:string;returnJobId:string;verifier:string};
type Pending={platform:Platform;candidates:Candidate[];flow?:FacebookReauthorizationFlow;youtubeGrant?:Omit<YouTubeGrantFlow,"verifier">;youtubeReauthorization?:Omit<YouTubeReauthorizationFlow,"verifier">};
export type FacebookTokenLifetime={state:"finite";expiresAt:string}|{state:"no_fixed_expiry"};
const YOUTUBE_CHANNEL_PAGE_SIZE=50;
const YOUTUBE_CHANNEL_MAX_PAGES=20;
const now=()=>new Date().toISOString();
const hash=(s:string)=>crypto.createHash("sha256").update(s).digest("hex");
function oauthAudit(db:Database.Database,actorId:string,type:string,payload:unknown){db.prepare("INSERT INTO publishing_audit_events(id,actor_operator_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?)").run(crypto.randomUUID(),actorId,type,JSON.stringify(payload),now());}
function accountOauthAudit(db:Database.Database,actorId:string,accountId:string,type:string,payload:unknown){db.prepare("INSERT INTO publishing_audit_events(id,account_id,actor_operator_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?,?)").run(crypto.randomUUID(),accountId,actorId,type,JSON.stringify(payload),now());}
const fetcher:Http=async(input,init)=>fetch(input,init);
function required(name:string){const value=process.env[name]?.trim();if(!value)throw new Error(`${name.toLowerCase()}_missing`);return value;}
function callbackUri(platform:Platform){const uri=new URL(required(platform==="youtube"?"GOOGLE_OAUTH_REDIRECT_URI":"META_OAUTH_REDIRECT_URI"));if(!["http:","https:"].includes(uri.protocol)||!(["127.0.0.1","localhost","[::1]"].includes(uri.hostname))||uri.pathname!==`/api/publishing/oauth/${platform}/callback`)throw new Error("publishing_oauth_redirect_must_be_exact_loopback_callback");return uri.toString();}
function savePending(db:Database.Database,state:string,pending:Pending){const sealed=encryptPublishingSecret(JSON.stringify(pending));const changed=db.prepare("UPDATE publishing_oauth_states SET verifier_ciphertext=? WHERE state_hash=? AND consumed_at IS NOT NULL AND expires_at>? AND verifier_ciphertext IS NOT NULL").run(sealed,hash(state),now()).changes;if(changed!==1)throw new Error("publishing_oauth_state_expired_or_consumed");}
async function parseJson(response:Response,label:string){if(!response.ok){let providerCode="";try{const body=await response.clone().json() as any;if(typeof body?.error==="string"&&/^[a-z_]+$/u.test(body.error))providerCode=`_${body.error}`;}catch{/* Keep provider response bodies out of errors and logs. */}throw new Error(`${label}${providerCode}_http_${response.status}`);}return await response.json() as any;}
export type FacebookOAuthDiagnostic={stage:string;code:string;endpointPath?:string;httpStatus?:number;provider?:{type:string|null;code:number|null;subcode:number|null;fbtraceId:string|null;message:string};details?:Record<string,unknown>};
export class FacebookOAuthFailure extends Error{constructor(readonly diagnostic:FacebookOAuthDiagnostic){super(diagnostic.code);this.name="FacebookOAuthFailure";}}
function facebookFailure(stage:string,code:string,details?:Record<string,unknown>):never{throw new FacebookOAuthFailure({stage,code,...(details?{details}:{})});}
function sanitizeMetaMessage(value:string,secrets:string[]){let out=value;for(const secret of secrets.filter(Boolean)){out=out.split(secret).join("[redacted]");try{out=out.split(encodeURIComponent(secret)).join("[redacted]");}catch{/* retain raw redaction */}}return out.replace(/https?:\/\/\S+/giu,"[URL omitted]").replace(/(access_token|input_token|client_secret|authorization_code|code)=([^&\s]+)/giu,"$1=[redacted]").replace(/\b(?:EA|EAA)[A-Za-z0-9]{24,}\b/gu,"[redacted token]").replace(/[\r\n\t]+/gu," ").slice(0,320);}
export function facebookOAuthDiagnostic(error:unknown):FacebookOAuthDiagnostic{
 if(error instanceof FacebookOAuthFailure)return error.diagnostic;
 const message=error instanceof Error?error.message:"facebook_reauthorization_callback_failed";
 const code=/^facebook_[a-z0-9_:.-]{1,180}$/iu.test(message)?message:"facebook_reauthorization_callback_failed";
 const stage=code.includes("permission")?"permission_grants":code.includes("page_task")||code.includes("create_content")?"page_task_authorization":code.includes("page_identity")||code.includes("target_page")?"page_identity":code.includes("page_token")?"page_token_validation":code.includes("user_token")?"user_token_validation":code.includes("long_lived")?"long_lived_user_token_exchange":code.includes("oauth_token")?"authorization_code_exchange":code.includes("page_list")||code.includes("managed_page")?"page_listing":"callback_validation";
 return {stage,code};
}
function providerInteger(value:unknown):number|null{return value===undefined||value===null||value===""||!Number.isInteger(Number(value))?null:Number(value);}
async function facebookJson(transport:Http,input:string|URL,init:RequestInit|undefined,stage:string,secrets:string[]=[]){
 const endpointPath=(()=>{try{return new URL(String(input)).pathname.slice(0,240)}catch{return undefined}})();
 let response:Response;try{response=await transport(input,init);}catch{facebookFailure(stage,`facebook_${stage}_transport_failed`);}
 if(!response!.ok){let source:any;try{source=(await response!.clone().json() as any)?.error;}catch{/* provider may return non-JSON */}
  const detail=source&&typeof source==="object"?source:{},provider={type:typeof detail.type==="string"?sanitizeMetaMessage(detail.type,secrets):null,code:providerInteger(detail.code),subcode:providerInteger(detail.error_subcode),fbtraceId:typeof detail.fbtrace_id==="string"?sanitizeMetaMessage(detail.fbtrace_id,secrets):null,message:typeof detail.message==="string"?sanitizeMetaMessage(detail.message,secrets):""};
  const code=`facebook_${stage}_http_${response!.status}`;throw new FacebookOAuthFailure({stage,code,...(endpointPath?{endpointPath}:{}),httpStatus:response!.status,provider,details:{pageFound:null}});
 }
 try{return await response!.json() as any;}catch{facebookFailure(stage,`facebook_${stage}_response_invalid`);}
}
function requireFacebookTokenDebug(data:any,kind:"USER"|"PAGE",appId:string,stage:string,context:Record<string,unknown>={}){
 if(data?.is_valid!==true)facebookFailure(stage,`facebook_${kind.toLowerCase()}_token_invalid`,{...context,observedValid:data?.is_valid===true});
 if(data.app_id!==appId)facebookFailure(stage,`facebook_${kind.toLowerCase()}_token_app_mismatch`,{...context,expectedAppId:appId,observedAppId:typeof data.app_id==="string"?data.app_id:null});
 if(typeof data.type==="string"&&data.type!==kind)facebookFailure(stage,`facebook_${kind.toLowerCase()}_token_type_mismatch`,{...context,expectedTokenType:kind,observedTokenType:data.type});
 if(Number(data.expires_at)>0&&Number(data.expires_at)*1000<=Date.now())facebookFailure(stage,`facebook_${kind.toLowerCase()}_token_expired`,{...context,expiresAt:new Date(Number(data.expires_at)*1000).toISOString()});
}
function metaLifetime(value:unknown,kind:"user_token"|"page_token"|"data_access",stage:string):FacebookTokenLifetime|{state:"unknown"}{
 if(value===undefined||value===null||value==="")return {state:"unknown"};
 const seconds=typeof value==="number"?value:typeof value==="string"&&value.trim()?Number(value):Number.NaN;
 if(!Number.isFinite(seconds)||seconds<0)facebookFailure(stage,`facebook_${kind}_expiry_invalid`,{expiryKind:kind,expiryState:"invalid"});
 if(seconds===0)return {state:"no_fixed_expiry"};
 const ms=seconds*1000,date=new Date(ms);if(!Number.isFinite(ms)||!Number.isFinite(date.getTime()))facebookFailure(stage,`facebook_${kind}_expiry_invalid`,{expiryKind:kind,expiryState:"invalid"});if(ms<=Date.now())facebookFailure(stage,`facebook_${kind}_expired`,{expiryKind:kind,expiresAtState:"expired"});
 return {state:"finite",expiresAt:date.toISOString()};
}
function exchangedLifetime(value:unknown,stage:string):FacebookTokenLifetime|undefined{
 if(value===undefined||value===null||value===0||value==="0")return undefined;
 const seconds=typeof value==="number"?value:typeof value==="string"&&value.trim()?Number(value):Number.NaN;
 if(!Number.isFinite(seconds)||seconds<=0)facebookFailure(stage,"facebook_exchanged_token_expiry_invalid",{expiresInPresent:true});
 const expiry=Date.now()+seconds*1000,date=new Date(expiry);if(!Number.isFinite(expiry)||!Number.isFinite(date.getTime()))facebookFailure(stage,"facebook_exchanged_token_expiry_invalid",{expiresInPresent:true});
 return {state:"finite",expiresAt:date.toISOString()};
}
function resolveUserLifetime(debugExpiry:unknown,exchange:FacebookTokenLifetime|undefined,stage:string,expiresInState:"absent"|"zero"|"positive"):FacebookTokenLifetime{
 const provider=metaLifetime(debugExpiry,"user_token",stage);
 if(provider.state==="unknown"){if(exchange)return exchange;facebookFailure(stage,"facebook_user_token_expiry_unverified",{expiresInState,expiresAtState:debugExpiry===undefined||debugExpiry===null?"absent":"invalid",debugTokenSucceeded:true});}
 if(provider.state==="no_fixed_expiry")return exchange??provider;
 if(exchange?.state==="finite"&&Date.parse(exchange.expiresAt)<Date.parse(provider.expiresAt))return exchange;
 return provider;
}
function requiredMetaLifetime(value:unknown,kind:"page_token"|"data_access",stage:string):FacebookTokenLifetime{
 const lifetime=metaLifetime(value,kind,stage);if(lifetime.state==="unknown")facebookFailure(stage,`facebook_${kind}_expiry_unverified`,{expiryKind:kind,expiryState:"absent_or_invalid",...(kind==="data_access"?{dataAccessExpiresAtState:"absent"}:{})});return lifetime;
}
function earliestExpiry(...lifetimes:FacebookTokenLifetime[]):string|null{
 const finite=lifetimes.filter((x):x is Extract<FacebookTokenLifetime,{state:"finite"}>=>x.state==="finite").map(x=>x.expiresAt);
 return finite.length?new Date(Math.min(...finite.map(Date.parse))).toISOString():null;
}
function checkFacebookScopes(userTokenData:any,pageId:string){
 const required=["pages_show_list","pages_read_engagement","pages_manage_posts"],observed=Array.isArray(userTokenData?.scopes)?userTokenData.scopes.filter((x:unknown):x is string=>typeof x==="string"):[],missing=required.filter(scope=>!observed.includes(scope));
 if(missing.length)facebookFailure("permission_grants",`facebook_reauthorization_permissions_missing:${missing.join(",")}`,{requiredPermissions:required,observedPermissions:observed,missingPermissions:missing,pageFound:null});
 const granular=Array.isArray(userTokenData?.granular_scopes)?userTokenData.granular_scopes:[];
 for(const scope of required){const entry=granular.find((x:any)=>x?.scope===scope);if(entry&&Array.isArray(entry.target_ids)&&!entry.target_ids.includes(pageId))facebookFailure("permission_target",`facebook_reauthorization_page_permission_target_missing:${scope}`,{permission:scope,expectedPageId:pageId,observedTargetIds:entry.target_ids.filter((x:unknown):x is string=>typeof x==="string")});}
 return {required,observed};
}
type FacebookUserProof={appId:string;requiredScopes:string[];observedScopes:string[];userLifetime:FacebookTokenLifetime;dataAccessLifetime:FacebookTokenLifetime;userId:string};
function expiryObservation(value:unknown):"absent"|"zero"|"future"|"expired"|"invalid"{if(value===undefined||value===null||value==="")return "absent";const seconds=typeof value==="number"?value:typeof value==="string"&&value.trim()?Number(value):Number.NaN;if(!Number.isFinite(seconds)||seconds<0)return "invalid";if(seconds===0)return "zero";return seconds*1000>Date.now()?"future":"expired";}
async function verifyFacebookUserAccess(userAccessToken:string,pageId:string,exchangeLifetime:FacebookTokenLifetime|undefined,expiresInState:"absent"|"zero"|"positive",transport:Http=fetcher):Promise<FacebookUserProof>{
 const version=metaGraphApiVersion(),appId=required("META_APP_ID"),appSecret=required("META_APP_SECRET"),stage="user_token_validation";
 const debugUrl=new URL(`https://graph.facebook.com/${version}/debug_token`);debugUrl.search=new URLSearchParams({input_token:userAccessToken,access_token:`${appId}|${appSecret}`}).toString();let debug:any;try{debug=await facebookJson(transport,debugUrl,undefined,"user_token_debug",[userAccessToken,appSecret,`${appId}|${appSecret}`]);}catch(error){if(error instanceof FacebookOAuthFailure)throw new FacebookOAuthFailure({...error.diagnostic,details:{...error.diagnostic.details,expiresInState,debugTokenSucceeded:false}});throw error;}
 if(!debug||typeof debug!=="object"||!debug.data||typeof debug.data!=="object")facebookFailure("user_token_debug","facebook_user_token_debug_response_invalid",{expiresInState,debugTokenSucceeded:true});const user=debug.data,observed={pageFound:null,expiresInState,debugTokenSucceeded:true,expiresAtState:expiryObservation(user.expires_at),dataAccessExpiresAtState:expiryObservation(user.data_access_expires_at)};requireFacebookTokenDebug(user,"USER",appId,stage,observed);const grants=checkFacebookScopes(user,pageId);
 const userUrl=new URL(`https://graph.facebook.com/${version}/me`);userUrl.searchParams.set("fields","id");const identity=await facebookJson(transport,userUrl,{headers:{Authorization:`Bearer ${userAccessToken}`}},"user_identity",[userAccessToken,appSecret]);
 if(typeof identity?.id!=="string"||(typeof user.user_id==="string"&&identity.id!==user.user_id))facebookFailure("user_identity","facebook_reauthorization_user_identity_mismatch",{pageFound:null,debugUserId:typeof user.user_id==="string"?user.user_id:null,identityReturned:Boolean(identity?.id)});
 const userLifetime=resolveUserLifetime(user.expires_at,exchangeLifetime,stage,expiresInState);
 const dataAccessLifetime=requiredMetaLifetime(user.data_access_expires_at,"data_access","data_access_validation");
 return {appId,requiredScopes:grants.required,observedScopes:grants.observed,userLifetime,dataAccessLifetime,userId:identity.id};
}
function accessExpiry(seconds:unknown){const n=Number(seconds);return Number.isFinite(n)&&n>0?new Date(Date.now()+n*1000).toISOString():null;}

export function startPublishingOAuth(db:Database.Database,platform:Platform,actor:OperatorPrincipal){
 return startOAuth(db,platform,actor);
}

/** Incrementally requests YouTube edit scope while binding consent to the existing channel row. */
export function startYouTubeEditAuthorization(db:Database.Database,accountId:string,returnJobId:string,actor:OperatorPrincipal){
 assertActiveOperator(db,actor);
 if(!/^[0-9a-f-]{36}$/iu.test(accountId)||!/^[0-9a-f-]{36}$/iu.test(returnJobId))throw new Error("youtube_incremental_authorization_target_invalid");
 const account=db.prepare("SELECT id,platform,remote_account_id,display_name,status,updated_at,token_ciphertext,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(accountId) as any;
 if(!account||account.platform!=="youtube"||account.status!=="connected")throw new Error("youtube_incremental_authorization_account_unavailable");
 if(!db.prepare("SELECT 1 FROM jobs WHERE id=?").get(returnJobId))throw new Error("youtube_incremental_authorization_job_unavailable");
 const token=JSON.parse(decryptPublishingSecret(account.token_ciphertext));if(typeof token.refreshToken!=="string"||!token.refreshToken)throw new Error("youtube_incremental_authorization_refresh_token_missing");
 const flow={mode:"youtube_incremental_grant" as const,accountId,remoteAccountId:account.remote_account_id,expectedDisplayName:account.display_name,expectedUpdatedAt:account.updated_at,expectedTokenCiphertextHash:hash(account.token_ciphertext),expectedSnapshotHash:hash(JSON.stringify([account.id,account.platform,account.remote_account_id,account.display_name,account.status,account.updated_at,account.token_ciphertext,account.token_expires_at,account.tasks_json,account.scopes_json])),returnJobId};
 return startOAuth(db,"youtube",actor,undefined,flow);
}

/** Starts YouTube reauthorization without decrypting the legacy token record. */
export function startYouTubeReauthorization(db:Database.Database,accountId:string,returnJobId:string|undefined,actor:OperatorPrincipal){
 assertActiveOperator(db,actor);
 if(!/^[0-9a-f-]{36}$/iu.test(accountId)||returnJobId!==undefined&&!/^[0-9a-f-]{36}$/iu.test(returnJobId))throw new Error("youtube_reauthorization_target_invalid");
 const account=db.prepare("SELECT id,platform,remote_account_id,display_name,status,updated_at,token_ciphertext,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(accountId) as any;
 if(!account||account.platform!=="youtube"||account.status!=="connected")throw new Error("youtube_reauthorization_account_unavailable");
 const flow={mode:"youtube_reauthorization" as const,accountId,remoteAccountId:account.remote_account_id,expectedDisplayName:account.display_name,expectedUpdatedAt:account.updated_at,expectedTokenCiphertextHash:hash(account.token_ciphertext),expectedSnapshotHash:hash(JSON.stringify([account.id,account.platform,account.remote_account_id,account.display_name,account.status,account.updated_at,account.token_ciphertext,account.token_expires_at,account.tasks_json,account.scopes_json])),returnJobId:returnJobId??""};
 return startOAuth(db,"youtube",actor,undefined,undefined,flow);
}

/** Starts an authenticated reauthorization bound to the exact existing Facebook account row. */
export function startFacebookReauthorization(db:Database.Database,accountId:string,returnJobId:string,actor:OperatorPrincipal){
 assertActiveOperator(db,actor);
 if(!/^[0-9a-f-]{36}$/iu.test(accountId)||!/^[0-9a-f-]{36}$/iu.test(returnJobId))throw new Error("facebook_reauthorization_target_invalid");
 const account=db.prepare("SELECT id,platform,remote_account_id,display_name,status,updated_at,token_ciphertext,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(accountId) as any;
 if(!account||account.platform!=="facebook"||account.status!=="connected")throw new Error("facebook_reauthorization_account_unavailable");
 if(!db.prepare("SELECT 1 FROM jobs WHERE id=?").get(returnJobId))throw new Error("facebook_reauthorization_job_unavailable");
 const flow:FacebookReauthorizationFlow={mode:"reauthorize",accountId,remoteAccountId:account.remote_account_id,expectedDisplayName:account.display_name,expectedUpdatedAt:account.updated_at,expectedTokenCiphertextHash:hash(account.token_ciphertext),expectedSnapshotHash:hash(JSON.stringify([account.id,account.platform,account.remote_account_id,account.display_name,account.status,account.updated_at,account.token_ciphertext,account.token_expires_at,account.tasks_json,account.scopes_json])),returnJobId};
 return startOAuth(db,"facebook",actor,flow);
}

function startOAuth(db:Database.Database,platform:Platform,actor:OperatorPrincipal,flow?:FacebookReauthorizationFlow,youtubeGrant?:Omit<YouTubeGrantFlow,"verifier">,youtubeReauthorization?:Omit<YouTubeReauthorizationFlow,"verifier">){
 const redirectUri=callbackUri(platform),state=crypto.randomBytes(32).toString("base64url"),expiresAt=new Date(Date.now()+10*60_000).toISOString();let verifier:string|undefined;
 const params=new URLSearchParams({client_id:required(platform==="youtube"?"GOOGLE_OAUTH_CLIENT_ID":"META_APP_ID"),redirect_uri:redirectUri,response_type:"code",state});let authorizeUrl:string;
 if(platform==="youtube"){
  verifier=crypto.randomBytes(48).toString("base64url");const challenge=crypto.createHash("sha256").update(verifier).digest("base64url");
  params.set("scope",youtubeGrant?"https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl":"https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly");params.set("include_granted_scopes","true");params.set("access_type","offline");params.set("prompt","consent select_account");params.set("code_challenge",challenge);params.set("code_challenge_method","S256");authorizeUrl=`https://accounts.google.com/o/oauth2/v2/auth?${params}`;
 }else{
  const version=metaGraphApiVersion();params.set("scope","pages_show_list,pages_read_engagement,pages_manage_posts");authorizeUrl=`https://www.facebook.com/${version}/dialog/oauth?${params}`;
 }
 const encrypted=encryptPublishingSecret(platform==="youtube"?(youtubeGrant?JSON.stringify({...youtubeGrant,verifier:verifier!}):youtubeReauthorization?JSON.stringify({...youtubeReauthorization,verifier:verifier!}):verifier!):JSON.stringify(flow??{mode:"connect",platform:"facebook"}));
 const tx=db.transaction(()=>{db.prepare("INSERT INTO publishing_oauth_states(state_hash,platform,operator_id,verifier_ciphertext,created_at,expires_at) VALUES(?,?,?,?,?,?)").run(hash(state),platform,actor.id,encrypted,now(),expiresAt);const mode=youtubeGrant?"youtube_incremental_authorization_started":youtubeReauthorization?"youtube_reauthorization_started":flow?"facebook_reauthorization_started":"publishing_oauth_started";oauthAudit(db,actor.id,mode,{platform,stateHashPrefix:hash(state).slice(0,12),expiresAt,...((flow||youtubeGrant||youtubeReauthorization)?{accountId:(flow??youtubeGrant??youtubeReauthorization)!.accountId,remoteAccountId:(flow??youtubeGrant??youtubeReauthorization)!.remoteAccountId,returnJobId:(flow??youtubeGrant??youtubeReauthorization)!.returnJobId}:{})});});tx.immediate();
 return {authorizeUrl,state,expiresAt};
}

/** Live provider checks required before refreshed Facebook credentials may replace the existing connection. */
export async function verifyFacebookReauthorizationCandidate(input:{pageId:string;pageName:string;userAccessToken:string;pageAccessToken:string;tasks:unknown;transport?:Http;userProof?:FacebookUserProof}){
 const transport=input.transport??fetcher,version=metaGraphApiVersion(),appId=required("META_APP_ID"),appSecret=required("META_APP_SECRET");
 if(!input.pageId||!input.pageName||!input.userAccessToken||!input.pageAccessToken)facebookFailure("candidate_validation","facebook_reauthorization_candidate_invalid");
 const debug=async(token:string,stage:string)=>{const url=new URL(`https://graph.facebook.com/${version}/debug_token`);url.search=new URLSearchParams({input_token:token,access_token:`${appId}|${appSecret}`}).toString();const result=await facebookJson(transport,url,undefined,stage,[token,appSecret,`${appId}|${appSecret}`]);if(!result||typeof result!=="object"||!result.data||typeof result.data!=="object")facebookFailure(stage,`facebook_${stage}_response_invalid`);return result.data;};
  const userProof=input.userProof??await verifyFacebookUserAccess(input.userAccessToken,input.pageId,undefined,"absent",transport);
 if(userProof.appId!==appId)facebookFailure("user_token_validation","facebook_user_token_app_mismatch",{expectedAppId:appId,observedAppId:userProof.appId,pageFound:null});
  const page=await debug(input.pageAccessToken,"page_token_debug");requireFacebookTokenDebug(page,"PAGE",appId,"page_token_validation",{pageFound:true,requiredPermissions:userProof.requiredScopes,observedPermissions:userProof.observedScopes});const pageLifetime=requiredMetaLifetime(page.expires_at,"page_token","page_token_validation");
 const identityUrl=new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(input.pageId)}`);identityUrl.searchParams.set("fields","id,name");
 const identity=await facebookJson(transport,identityUrl,{headers:{Authorization:`Bearer ${input.pageAccessToken}`}},"page_identity",[input.pageAccessToken,appSecret]);
 if(identity?.id!==input.pageId||identity?.name!==input.pageName)facebookFailure("page_identity","facebook_reauthorization_page_identity_mismatch",{expectedPageId:input.pageId,pageFound:identity?.id===input.pageId,expectedPageName:input.pageName,observedPageName:typeof identity?.name==="string"?identity.name:null,requiredPermissions:userProof.requiredScopes,observedPermissions:userProof.observedScopes});
 const tasks=Array.isArray(input.tasks)?input.tasks.filter((x:unknown):x is string=>typeof x==="string"):[];
 if(!tasks.some(x=>x==="CREATE_CONTENT"||x==="PROFILE_PLUS_CREATE_CONTENT"))facebookFailure("page_task_authorization","facebook_reauthorization_create_content_task_required",{requiredTasks:["CREATE_CONTENT","PROFILE_PLUS_CREATE_CONTENT"],observedTasks:tasks,pageFound:true});
  return {appId,scopes:userProof.requiredScopes,tasks,userLifetime:userProof.userLifetime,dataAccessLifetime:userProof.dataAccessLifetime,pageLifetime,expiresAt:earliestExpiry(userProof.userLifetime,userProof.dataAccessLifetime,pageLifetime)};
}

async function listFacebookPages(transport:Http,version:string,userAccessToken:string,expectedPageId?:string,permissionEvidence?:{requiredPermissions:string[];observedPermissions:string[]},redactionSecrets:string[]=[]){
 const path=`/${version}/me/accounts`,pages:any[]=[],seenCursors=new Set<string>();let after:string|undefined;
 for(let index=0;index<20;index++){
  const url=new URL(`https://graph.facebook.com${path}`);url.searchParams.set("fields","id,name,access_token,tasks");url.searchParams.set("access_token",userAccessToken);if(after)url.searchParams.set("after",after);
  let result:any;try{result=await facebookJson(transport,url,undefined,"page_listing",[userAccessToken,...redactionSecrets]);}catch(error){if(error instanceof FacebookOAuthFailure)throw new FacebookOAuthFailure({...error.diagnostic,details:{pageFound:null,...permissionEvidence,...error.diagnostic.details}});throw error;}
  if(!Array.isArray(result?.data))facebookFailure("page_listing","facebook_reauthorization_page_list_response_invalid",{targetPageId:expectedPageId??null,pageFound:false});
  pages.push(...result.data);
  if(expectedPageId&&result.data.some((p:any)=>p?.id===expectedPageId))return pages;
  const next=result?.paging?.next;if(!next)return pages;
  let cursor=typeof result?.paging?.cursors?.after==="string"?result.paging.cursors.after:null;
  if(!cursor){try{const nextUrl=new URL(next,"https://graph.facebook.com");if(nextUrl.origin!=="https://graph.facebook.com"||nextUrl.pathname!==path)facebookFailure("page_listing","facebook_reauthorization_pagination_link_invalid");cursor=nextUrl.searchParams.get("after");}catch(error){if(error instanceof FacebookOAuthFailure)throw error;facebookFailure("page_listing","facebook_reauthorization_pagination_link_invalid");}}
  if(!cursor||seenCursors.has(cursor))facebookFailure("page_listing","facebook_reauthorization_pagination_cursor_invalid",{pageFound:false,...permissionEvidence});
  if(index===19)facebookFailure("page_listing","facebook_reauthorization_page_list_limit_exceeded",{pagesScanned:index+1,pageFound:false,...permissionEvidence});seenCursors.add(cursor);after=cursor;
 }
 return pages;
}

export async function completePublishingOAuthCallback(db:Database.Database,platform:Platform,state:string,code:string,transport:Http=fetcher){
 if(!/^[A-Za-z0-9_-]{40,100}$/u.test(state)||!code||code.length>4096)throw new Error("publishing_oauth_callback_invalid");
 const claim=db.transaction(()=>{const row=db.prepare("SELECT operator_id,platform,verifier_ciphertext,expires_at,consumed_at FROM publishing_oauth_states WHERE state_hash=?").get(hash(state)) as any;if(!row||row.platform!==platform||row.consumed_at||Date.parse(row.expires_at)<=Date.now())throw new Error("publishing_oauth_state_invalid_expired_or_replayed");const changed=db.prepare("UPDATE publishing_oauth_states SET consumed_at=? WHERE state_hash=? AND consumed_at IS NULL").run(now(),hash(state)).changes;if(changed!==1)throw new Error("publishing_oauth_state_replayed");return row;}).immediate();
 const actorRow=db.prepare("SELECT id,username,role FROM operator_users WHERE id=? AND disabled_at IS NULL").get(claim.operator_id) as OperatorPrincipal|undefined;if(!actorRow)throw new Error("publishing_oauth_operator_unavailable");
 const redirectUri=callbackUri(platform);let pending:Pending;
 if(platform==="youtube"){
  let verifier:string,grantFlow:YouTubeGrantFlow|undefined,reauthorizationFlow:YouTubeReauthorizationFlow|undefined;const stored=decryptPublishingSecret(claim.verifier_ciphertext);try{const parsed=JSON.parse(stored);if(parsed?.mode==="youtube_incremental_grant"&&typeof parsed.verifier==="string"){grantFlow=parsed as YouTubeGrantFlow;verifier=grantFlow.verifier;}else if(parsed?.mode==="youtube_reauthorization"&&typeof parsed.verifier==="string"){reauthorizationFlow=parsed as YouTubeReauthorizationFlow;verifier=reauthorizationFlow.verifier;}else verifier=stored;}catch{verifier=stored;}const clientId=required("GOOGLE_OAUTH_CLIENT_ID"),clientSecret=required("GOOGLE_OAUTH_CLIENT_SECRET");
  const tokenResponse=await transport("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({code,client_id:clientId,client_secret:clientSecret,redirect_uri:redirectUri,grant_type:"authorization_code",code_verifier:verifier})});
  const tokens=await parseJson(tokenResponse,"google_oauth_token_exchange");if(typeof tokens.access_token!=="string"||(!grantFlow&&typeof tokens.refresh_token!=="string")||!Number.isFinite(Number(tokens.expires_in)))throw new Error("google_oauth_token_response_invalid");
  const scopes=new Set(String(tokens.scope??"").split(" "));if(!scopes.has("https://www.googleapis.com/auth/youtube.upload")||!scopes.has("https://www.googleapis.com/auth/youtube.readonly")||(grantFlow&&!scopes.has("https://www.googleapis.com/auth/youtube.force-ssl")))throw new Error(grantFlow?"google_youtube_edit_scope_not_granted":"google_required_youtube_scopes_not_granted");
  let grantPending:Omit<YouTubeGrantFlow,"verifier">|undefined,grantRefreshToken:string|undefined;
 if(grantFlow||reauthorizationFlow){const flow=grantFlow??reauthorizationFlow!,current=db.prepare("SELECT id,platform,remote_account_id,display_name,status,updated_at,token_ciphertext,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(flow.accountId) as any;if(!current||current.platform!=="youtube"||current.status!=="connected"||current.remote_account_id!==flow.remoteAccountId||current.display_name!==flow.expectedDisplayName||current.updated_at!==flow.expectedUpdatedAt||hash(current.token_ciphertext)!==flow.expectedTokenCiphertextHash||hash(JSON.stringify([current.id,current.platform,current.remote_account_id,current.display_name,current.status,current.updated_at,current.token_ciphertext,current.token_expires_at,current.tasks_json,current.scopes_json]))!==flow.expectedSnapshotHash)throw new Error(grantFlow?"youtube_incremental_authorization_account_changed":"youtube_reauthorization_account_changed");if(grantFlow){const savedToken=JSON.parse(decryptPublishingSecret(current.token_ciphertext));grantRefreshToken=typeof tokens.refresh_token==="string"&&tokens.refresh_token?tokens.refresh_token:savedToken.refreshToken;}else grantRefreshToken=typeof tokens.refresh_token==="string"&&tokens.refresh_token?tokens.refresh_token:undefined;if(typeof grantRefreshToken!=="string"||!grantRefreshToken)throw new Error(grantFlow?"youtube_incremental_refresh_token_unavailable":"youtube_reauthorization_refresh_token_missing");if(grantFlow)grantPending={mode:"youtube_incremental_grant",accountId:grantFlow.accountId,remoteAccountId:grantFlow.remoteAccountId,expectedDisplayName:grantFlow.expectedDisplayName,expectedUpdatedAt:grantFlow.expectedUpdatedAt,expectedTokenCiphertextHash:grantFlow.expectedTokenCiphertextHash,expectedSnapshotHash:grantFlow.expectedSnapshotHash,returnJobId:grantFlow.returnJobId};}
  const channelItems:any[]=[],seenPageTokens=new Set<string>();let pageToken:string|undefined;
  for(let page=0;page<YOUTUBE_CHANNEL_MAX_PAGES;page++){
   const channelUrl=new URL("https://www.googleapis.com/youtube/v3/channels");channelUrl.searchParams.set("part","id,snippet");channelUrl.searchParams.set("mine","true");channelUrl.searchParams.set("maxResults",String(YOUTUBE_CHANNEL_PAGE_SIZE));if(pageToken)channelUrl.searchParams.set("pageToken",pageToken);
   const channels=await parseJson(await transport(channelUrl,{headers:{Authorization:`Bearer ${tokens.access_token}`}}),"youtube_channel_identity");
   if(channels.items!==undefined&&!Array.isArray(channels.items))throw new Error("youtube_channel_list_response_invalid");
   channelItems.push(...(channels.items??[]));
   const next=channels.nextPageToken;if(next===undefined||next===null||next==="")break;
   if(typeof next!=="string"||seenPageTokens.has(next))throw new Error("youtube_channel_pagination_invalid");
   if(page===YOUTUBE_CHANNEL_MAX_PAGES-1)throw new Error("youtube_channel_page_limit_exceeded");
   seenPageTokens.add(next);pageToken=next;
  }
  const candidates=channelItems.filter((x:any)=>typeof x.id==="string"&&typeof x.snippet?.title==="string").map((x:any):Candidate=>({remoteAccountId:x.id,displayName:x.snippet.title,tasks:[],scopes:[...scopes],token:{accessToken:tokens.access_token,refreshToken:grantRefreshToken??tokens.refresh_token,tokenType:tokens.token_type},expiresAt:accessExpiry(tokens.expires_in)}));
  if(!candidates.length)throw new Error("youtube_authorized_channel_not_found");const reauthPending=reauthorizationFlow?{mode:"youtube_reauthorization" as const,accountId:reauthorizationFlow.accountId,remoteAccountId:reauthorizationFlow.remoteAccountId,expectedDisplayName:reauthorizationFlow.expectedDisplayName,expectedUpdatedAt:reauthorizationFlow.expectedUpdatedAt,expectedTokenCiphertextHash:reauthorizationFlow.expectedTokenCiphertextHash,expectedSnapshotHash:reauthorizationFlow.expectedSnapshotHash,returnJobId:reauthorizationFlow.returnJobId}:undefined;pending={platform,candidates,...(grantPending?{youtubeGrant:grantPending}:{}),...(reauthPending?{youtubeReauthorization:reauthPending}:{})};
 }else{
  const version=metaGraphApiVersion(),appId=required("META_APP_ID"),appSecret=required("META_APP_SECRET");
  const tokenUrl=new URL(`https://graph.facebook.com/${version}/oauth/access_token`);tokenUrl.search=new URLSearchParams({client_id:appId,client_secret:appSecret,redirect_uri:redirectUri,code}).toString();
  const shortToken=await facebookJson(transport,tokenUrl,undefined,"authorization_code_exchange",[appSecret,code]);if(typeof shortToken?.access_token!=="string")facebookFailure("authorization_code_exchange","facebook_oauth_token_response_invalid");
  const longUrl=new URL(`https://graph.facebook.com/${version}/oauth/access_token`);longUrl.search=new URLSearchParams({grant_type:"fb_exchange_token",client_id:appId,client_secret:appSecret,fb_exchange_token:shortToken.access_token}).toString();
  const tokens=await facebookJson(transport,longUrl,undefined,"long_lived_user_token_exchange",[appSecret,shortToken.access_token]);if(typeof tokens?.access_token!=="string")facebookFailure("long_lived_user_token_exchange","facebook_oauth_long_lived_token_invalid");
    const expiresInState=tokens.expires_in===undefined||tokens.expires_in===null||tokens.expires_in===""?"absent":Number(tokens.expires_in)===0?"zero":"positive";const exchangeLifetime=exchangedLifetime(tokens.expires_in,"long_lived_user_token_exchange");
  const decoded=decryptPublishingSecret(claim.verifier_ciphertext);let flow:FacebookReauthorizationFlow|undefined;
  if(decoded.startsWith("{")){const parsed=JSON.parse(decoded) as any;if(parsed?.mode==="reauthorize"&&parsed.platform===undefined)flow=parsed as FacebookReauthorizationFlow;}
    let userProof:FacebookUserProof|undefined;if(flow){try{userProof=await verifyFacebookUserAccess(tokens.access_token,flow.remoteAccountId,exchangeLifetime,expiresInState,transport);}catch(error){if(error instanceof FacebookOAuthFailure){const debugTokenSucceeded=typeof error.diagnostic.details?.debugTokenSucceeded==="boolean"?error.diagnostic.details.debugTokenSucceeded:error.diagnostic.stage!=="user_token_debug";throw new FacebookOAuthFailure({...error.diagnostic,details:{...error.diagnostic.details,expiresInState,debugTokenSucceeded}});}throw error;}}
   const pagesToUse=await listFacebookPages(transport,version,tokens.access_token,flow?.remoteAccountId,userProof?{requiredPermissions:userProof.requiredScopes,observedPermissions:userProof.observedScopes}:undefined,[appSecret]);
  if(flow&&!pagesToUse.some((p:any)=>p?.id===flow!.remoteAccountId))facebookFailure("page_listing","facebook_reauthorization_target_page_not_found",{targetPageId:flow.remoteAccountId,pageFound:false,pagesScanned:pagesToUse.length,requiredPermissions:userProof?.requiredScopes,observedPermissions:userProof?.observedScopes});
  const candidates:Candidate[]=[];
  // Reauthorization is bound to one existing Page. Other managed Pages returned
  // on preceding pagination pages are not candidates and must not be verified
  // against the target Page's expected identity.
  const selectedPages=flow?pagesToUse.filter((p:any)=>p?.id===flow!.remoteAccountId):pagesToUse;
  for(const p of selectedPages){
   if(flow&&p?.id===flow.remoteAccountId&&(typeof p.name!=="string"||typeof p.access_token!=="string"))facebookFailure("page_listing","facebook_reauthorization_target_page_record_incomplete",{targetPageId:flow.remoteAccountId,pageFound:true,hasName:typeof p.name==="string",hasPageToken:typeof p.access_token==="string",requiredPermissions:userProof?.requiredScopes,observedPermissions:userProof?.observedScopes});
   if(typeof p?.id!=="string"||typeof p?.name!=="string"||typeof p?.access_token!=="string")continue;
   const tasks=Array.isArray(p.tasks)?p.tasks.filter((x:unknown):x is string=>typeof x==="string"):[];
    let scopes=String(tokens.granted_scopes??"").split(",").filter(Boolean),expiresAt=exchangeLifetime?.state==="finite"?exchangeLifetime.expiresAt:null,verifiedAppId:string|undefined,verifiedLifetime:Record<string,FacebookTokenLifetime>|undefined;
   if(flow){
     if(p.name!==flow.expectedDisplayName)facebookFailure("page_identity","facebook_reauthorization_page_identity_mismatch",{expectedPageId:flow.remoteAccountId,pageFound:true,expectedPageName:flow.expectedDisplayName,observedPageName:p.name,requiredPermissions:userProof?.requiredScopes,observedPermissions:userProof?.observedScopes});
     const proof=await verifyFacebookReauthorizationCandidate({pageId:flow.remoteAccountId,pageName:flow.expectedDisplayName,userAccessToken:tokens.access_token,pageAccessToken:p.access_token,tasks,transport,...(userProof?{userProof}:{})});
     scopes=proof.scopes;expiresAt=proof.expiresAt;verifiedAppId=proof.appId;verifiedLifetime={userAccessToken:proof.userLifetime,dataAccess:proof.dataAccessLifetime,pageAccessToken:proof.pageLifetime};
   }
   candidates.push({remoteAccountId:p.id,displayName:p.name,tasks,scopes,token:{accessToken:p.access_token,userAccessToken:tokens.access_token,...(verifiedLifetime?{lifetime:verifiedLifetime}:{})},expiresAt,...(verifiedAppId?{verifiedAppId}:{})});
  }
  if(!candidates.length)facebookFailure("page_listing",flow?"facebook_reauthorization_expected_page_not_returned":"facebook_manageable_page_not_found",{targetPageId:flow?.remoteAccountId??null,pageFound:false,requiredPermissions:userProof?.requiredScopes,observedPermissions:userProof?.observedScopes});
  if(flow&&candidates.length!==1)facebookFailure("page_listing","facebook_reauthorization_page_selection_ambiguous",{targetPageId:flow.remoteAccountId,pageFound:true,candidateCount:candidates.length});
  pending={platform,candidates,...(flow?{flow}:{})};
 }
 const tx=db.transaction(()=>{savePending(db,state,pending);oauthAudit(db,actorRow.id,"publishing_oauth_callback_completed",{platform,stateHashPrefix:hash(state).slice(0,12),candidateCount:pending.candidates.length});});tx.immediate();return {operator:actorRow,platform,candidateCount:pending.candidates.length};
}

/** Records a denied or failed callback without altering connected-account credentials. */
export function failPublishingOAuthCallback(db:Database.Database,platform:Platform,state:string,reason:"cancelled"|"failed",diagnostic?:FacebookOAuthDiagnostic){
 if(!/^[A-Za-z0-9_-]{40,100}$/u.test(state))return {returnJobId:null as string|null,accountId:null as string|null,flowType:null as string|null};
 const tx=db.transaction(()=>{const row=db.prepare("SELECT operator_id,platform,verifier_ciphertext,expires_at,consumed_at FROM publishing_oauth_states WHERE state_hash=?").get(hash(state)) as any;if(!row||row.platform!==platform||!row.verifier_ciphertext)return {returnJobId:null,accountId:null,flowType:null};let flow:FacebookReauthorizationFlow|undefined,grant:YouTubeGrantFlow|undefined;try{const decoded=decryptPublishingSecret(row.verifier_ciphertext);if(decoded.startsWith("{")){const value=JSON.parse(decoded);if(value?.mode==="reauthorize"&&value.platform===undefined)flow=value as FacebookReauthorizationFlow;if(value?.mode==="youtube_incremental_grant")grant=value as YouTubeGrantFlow;}}catch{/* Never expose state payload or credentials. */}
  db.prepare("UPDATE publishing_oauth_states SET consumed_at=COALESCE(consumed_at,?),verifier_ciphertext=NULL WHERE state_hash=? AND platform=? AND verifier_ciphertext IS NOT NULL").run(now(),hash(state),platform);
  const actor=db.prepare("SELECT id FROM operator_users WHERE id=? AND disabled_at IS NULL").get(row.operator_id) as {id:string}|undefined;if(actor){const bound=flow??grant,event=flow?`facebook_reauthorization_${reason}`:grant?`youtube_incremental_authorization_${reason}`:`publishing_oauth_${reason}`,payload={platform,stateHashPrefix:hash(state).slice(0,12),...(bound?{accountId:bound.accountId,remoteAccountId:bound.remoteAccountId}:{}),...(diagnostic?{failure:diagnostic}:{})};if(bound)accountOauthAudit(db,actor.id,bound.accountId,event,payload);else oauthAudit(db,actor.id,event,payload);}
  return {returnJobId:(flow??grant)?.returnJobId??null,accountId:(flow??grant)?.accountId??null,flowType:flow?"facebook_reauthorization":grant?"youtube_incremental_grant":null,diagnostic:diagnostic??null};
 });return tx.immediate();
}

export function pendingPublishingOAuthAccounts(db:Database.Database,state:string,actor:OperatorPrincipal){
 const row=db.prepare("SELECT operator_id,platform,verifier_ciphertext,expires_at,consumed_at FROM publishing_oauth_states WHERE state_hash=?").get(hash(state)) as any;
 if(!row)throw new Error("publishing_oauth_pending_state_not_found");
 if(row.operator_id!==actor.id)throw new Error("publishing_oauth_pending_operator_mismatch");
 if(Date.parse(row.expires_at)<=Date.now())throw new Error("publishing_oauth_pending_state_expired");
 if(!row.consumed_at)throw new Error("publishing_oauth_callback_not_completed");
 if(!row.verifier_ciphertext)throw new Error("publishing_oauth_pending_candidates_unavailable");
 const pending=JSON.parse(decryptPublishingSecret(row.verifier_ciphertext)) as Pending;
 if(pending.youtubeGrant){const target=pending.youtubeGrant,candidates=pending.candidates.filter(c=>c.remoteAccountId===target.remoteAccountId&&c.displayName===target.expectedDisplayName&&c.scopes.includes("https://www.googleapis.com/auth/youtube.force-ssl"));if(candidates.length!==1)throw new Error("youtube_incremental_authorization_verified_target_unavailable");return {platform:"youtube" as const,mode:"incremental_authorization" as const,returnJobId:target.returnJobId,reauthorizationTarget:{remoteAccountId:target.remoteAccountId,displayName:target.expectedDisplayName},accounts:candidates.map(c=>({remoteAccountId:c.remoteAccountId,displayName:c.displayName,tasks:c.tasks,scopes:c.scopes}))};}
 if(pending.youtubeReauthorization){const target=pending.youtubeReauthorization,candidates=pending.candidates.filter(c=>c.remoteAccountId===target.remoteAccountId&&c.displayName===target.expectedDisplayName&&c.scopes.includes("https://www.googleapis.com/auth/youtube.upload")&&c.scopes.includes("https://www.googleapis.com/auth/youtube.readonly"));if(candidates.length!==1)throw new Error("youtube_reauthorization_verified_target_unavailable");return {platform:"youtube" as const,mode:"reauthorize" as const,returnJobId:target.returnJobId,reauthorizationTarget:{remoteAccountId:target.remoteAccountId,displayName:target.expectedDisplayName},accounts:candidates.map(c=>({remoteAccountId:c.remoteAccountId,displayName:c.displayName,tasks:c.tasks,scopes:c.scopes}))};}
 if(pending.flow){const target=pending.flow,candidates=pending.candidates.filter(c=>c.remoteAccountId===target.remoteAccountId&&c.displayName===target.expectedDisplayName&&c.verifiedAppId===required("META_APP_ID")&&c.tasks.some(task=>task==="CREATE_CONTENT"||task==="PROFILE_PLUS_CREATE_CONTENT")&&["pages_show_list","pages_read_engagement","pages_manage_posts"].every(scope=>c.scopes.includes(scope)));if(candidates.length!==1)throw new Error("facebook_reauthorization_verified_target_candidate_unavailable");return {platform:pending.platform,mode:"reauthorize" as const,returnJobId:target.returnJobId,reauthorizationTarget:{remoteAccountId:target.remoteAccountId,displayName:target.expectedDisplayName},accounts:candidates.map(c=>({remoteAccountId:c.remoteAccountId,displayName:c.displayName,tasks:c.tasks,scopes:c.scopes}))};}
 return {platform:pending.platform,mode:"connect" as const,returnJobId:null,reauthorizationTarget:null,accounts:pending.candidates.map(c=>({remoteAccountId:c.remoteAccountId,displayName:c.displayName,tasks:c.tasks,scopes:c.scopes}))};
}

async function trySelectYoutubeReauthorization(db:Database.Database,state:string,remoteAccountId:string,actor:OperatorPrincipal,transport:Http){
 const row=db.prepare("SELECT operator_id,platform,verifier_ciphertext,expires_at,consumed_at FROM publishing_oauth_states WHERE state_hash=?").get(hash(state)) as any;
 if(!row||row.platform!=="youtube"||row.operator_id!==actor.id||!row.consumed_at||!row.verifier_ciphertext||Date.parse(row.expires_at)<=Date.now())return null;
 let pending:Pending;try{pending=JSON.parse(decryptPublishingSecret(row.verifier_ciphertext)) as Pending;}catch{return null;}
 const f=pending.youtubeReauthorization;if(!f)return null;const selected=pending.candidates.find(c=>c.remoteAccountId===remoteAccountId);if(!selected)throw new Error("publishing_oauth_account_not_in_authorized_selection");
 if(remoteAccountId!==f.remoteAccountId||selected.displayName!==f.expectedDisplayName||!selected.scopes.includes("https://www.googleapis.com/auth/youtube.upload")||!selected.scopes.includes("https://www.googleapis.com/auth/youtube.readonly"))throw new Error("youtube_reauthorization_binding_invalid");
 if(typeof selected.token.refreshToken!=="string"||!selected.token.refreshToken)throw new Error("youtube_reauthorization_refresh_token_missing");await verifyYouTubeChannelIdentity(String(selected.token.accessToken??""),f.remoteAccountId,transport);
 const tx=db.transaction(()=>{assertActiveOperator(db,actor);const current=db.prepare("SELECT id,platform,remote_account_id,display_name,status,updated_at,token_ciphertext,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(f.accountId) as any;if(!current||current.platform!=="youtube"||current.remote_account_id!==f.remoteAccountId||current.display_name!==f.expectedDisplayName||current.status!=="connected"||current.updated_at!==f.expectedUpdatedAt||hash(current.token_ciphertext)!==f.expectedTokenCiphertextHash||hash(JSON.stringify([current.id,current.platform,current.remote_account_id,current.display_name,current.status,current.updated_at,current.token_ciphertext,current.token_expires_at,current.tasks_json,current.scopes_json]))!==f.expectedSnapshotHash)throw new Error("youtube_reauthorization_stale_account_conflict");const sealed=encryptPublishingSecret(JSON.stringify(selected.token));preserveCredentialBeforeKeyChange(db,"youtube",f.remoteAccountId,JSON.parse(sealed).keyId);const changed=db.prepare("UPDATE publishing_accounts SET scopes_json=?,token_ciphertext=?,token_key_id=?,token_expires_at=?,updated_at=? WHERE id=? AND token_ciphertext=?").run(JSON.stringify(selected.scopes),sealed,JSON.parse(sealed).keyId,selected.expiresAt,now(),f.accountId,current.token_ciphertext).changes;if(changed!==1)throw new Error("youtube_reauthorization_stale_account_conflict");accountOauthAudit(db,actor.id,f.accountId,"youtube_account_reauthorized",{accountId:f.accountId,remoteAccountId:f.remoteAccountId,channelIdentityVerified:true,legacyCiphertextPreserved:true});const result=db.prepare("SELECT id,platform,remote_account_id,display_name,status,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(f.accountId) as any;const changedState=db.prepare("UPDATE publishing_oauth_states SET verifier_ciphertext=NULL WHERE state_hash=? AND operator_id=? AND verifier_ciphertext IS NOT NULL").run(hash(state),actor.id).changes;if(changedState!==1)throw new Error("publishing_oauth_selection_conflict");return {id:result.id,platform:result.platform,remoteAccountId:result.remote_account_id,displayName:result.display_name,status:result.status,tokenExpiresAt:result.token_expires_at,tasks:JSON.parse(result.tasks_json),scopes:JSON.parse(result.scopes_json),reauthorized:true as const,returnJobId:f.returnJobId};});return tx.immediate();
}

export async function selectPublishingOAuthAccount(db:Database.Database,state:string,remoteAccountId:string,actor:OperatorPrincipal,transport:Http=fetcher):Promise<ReturnType<typeof saveConnectedAccount>&{reauthorized?:true;returnJobId?:string}>{
 const youtubeReauth=await trySelectYoutubeReauthorization(db,state,remoteAccountId,actor,transport);if(youtubeReauth)return youtubeReauth as any;
 const row=db.prepare("SELECT operator_id,platform,verifier_ciphertext,expires_at,consumed_at FROM publishing_oauth_states WHERE state_hash=?").get(hash(state)) as any;
 if(!row||row.operator_id!==actor.id||!row.consumed_at||!row.verifier_ciphertext||Date.parse(row.expires_at)<=Date.now())throw new Error("publishing_oauth_pending_selection_unavailable");
 const pending=JSON.parse(decryptPublishingSecret(row.verifier_ciphertext)) as Pending;let selected=pending.candidates.find(c=>c.remoteAccountId===remoteAccountId);if(!selected)throw new Error("publishing_oauth_account_not_in_authorized_selection");
 if(pending.youtubeGrant){const f=pending.youtubeGrant;if(remoteAccountId!==f.remoteAccountId||selected.displayName!==f.expectedDisplayName||!selected.scopes.includes("https://www.googleapis.com/auth/youtube.force-ssl"))throw new Error("youtube_incremental_authorization_binding_invalid");await verifyYouTubeChannelIdentity(String(selected.token.accessToken??""),f.remoteAccountId,transport);const tx=db.transaction(()=>{assertActiveOperator(db,actor);const current=db.prepare("SELECT id,platform,remote_account_id,display_name,status,updated_at,token_ciphertext,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(f.accountId) as any;if(!current||current.platform!=="youtube"||current.remote_account_id!==f.remoteAccountId||current.display_name!==f.expectedDisplayName||current.status!=="connected"||current.updated_at!==f.expectedUpdatedAt||hash(current.token_ciphertext)!==f.expectedTokenCiphertextHash||hash(JSON.stringify([current.id,current.platform,current.remote_account_id,current.display_name,current.status,current.updated_at,current.token_ciphertext,current.token_expires_at,current.tasks_json,current.scopes_json]))!==f.expectedSnapshotHash)throw new Error("youtube_incremental_authorization_stale_account_conflict");const active=(db.prepare("SELECT count(*) n FROM publishing_deliveries WHERE account_id=? AND status IN ('uploading','processing')").get(f.accountId) as {n:number}).n;if(active)throw new Error("youtube_incremental_authorization_active_delivery_conflict");const sealed=encryptPublishingSecret(JSON.stringify(selected!.token));const changed=db.prepare("UPDATE publishing_accounts SET scopes_json=?,token_ciphertext=?,token_key_id=?,token_expires_at=?,updated_at=? WHERE id=? AND platform='youtube' AND remote_account_id=? AND status='connected' AND updated_at=? AND token_ciphertext=?").run(JSON.stringify(selected!.scopes),sealed,JSON.parse(sealed).keyId,selected!.expiresAt,now(),f.accountId,f.remoteAccountId,f.expectedUpdatedAt,current.token_ciphertext).changes;if(changed!==1)throw new Error("youtube_incremental_authorization_stale_account_conflict");accountOauthAudit(db,actor.id,f.accountId,"youtube_incremental_authorization_succeeded",{accountId:f.accountId,remoteAccountId:f.remoteAccountId,scopes:selected!.scopes,channelIdentityVerified:true,refreshTokenPreserved:Boolean(selected!.token.refreshToken)});const result=db.prepare("SELECT id,platform,remote_account_id,display_name,status,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(f.accountId) as any;const changedState=db.prepare("UPDATE publishing_oauth_states SET verifier_ciphertext=NULL WHERE state_hash=? AND operator_id=? AND verifier_ciphertext IS NOT NULL").run(hash(state),actor.id).changes;if(changedState!==1)throw new Error("publishing_oauth_selection_conflict");return {id:result.id,platform:result.platform,remoteAccountId:result.remote_account_id,displayName:result.display_name,status:result.status,tokenExpiresAt:result.token_expires_at,tasks:JSON.parse(result.tasks_json),scopes:JSON.parse(result.scopes_json),reauthorized:true as const,returnJobId:f.returnJobId};});return tx.immediate();}
 if(pending.platform==="facebook"&&!pending.flow){
  const userAccessToken=selected.token.userAccessToken,pageAccessToken=selected.token.accessToken;
  if(typeof userAccessToken!=="string"||typeof pageAccessToken!=="string")throw new Error("facebook_fresh_connection_tokens_missing");
  const userProof=await verifyFacebookUserAccess(userAccessToken,selected.remoteAccountId,undefined,"absent",transport);
  const proof=await verifyFacebookReauthorizationCandidate({pageId:selected.remoteAccountId,pageName:selected.displayName,userAccessToken,pageAccessToken,tasks:selected.tasks,transport,userProof});
  selected={...selected,scopes:proof.scopes,expiresAt:proof.expiresAt,verifiedAppId:proof.appId,token:{...selected.token,lifetime:{userAccessToken:userProof.userLifetime,dataAccess:userProof.dataAccessLifetime,pageAccessToken:proof.pageLifetime}}};
 }
 const tx=db.transaction(()=>{
  assertActiveOperator(db,actor);
  let account:ReturnType<typeof saveConnectedAccount>;
  if(pending.flow){
   assertActiveOperator(db,actor);const f=pending.flow;
   if(pending.platform!=="facebook"||remoteAccountId!==f.remoteAccountId||selected.verifiedAppId!==required("META_APP_ID"))throw new Error("facebook_reauthorization_verified_binding_invalid");
   const current=db.prepare("SELECT id,platform,remote_account_id,display_name,status,updated_at,token_ciphertext,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(f.accountId) as any;
   if(!current||current.platform!=="facebook"||current.remote_account_id!==f.remoteAccountId||current.status!=="connected"||current.updated_at!==f.expectedUpdatedAt||hash(current.token_ciphertext)!==f.expectedTokenCiphertextHash||hash(JSON.stringify([current.id,current.platform,current.remote_account_id,current.display_name,current.status,current.updated_at,current.token_ciphertext,current.token_expires_at,current.tasks_json,current.scopes_json]))!==f.expectedSnapshotHash)throw new Error("facebook_reauthorization_stale_account_conflict");
   const active=(db.prepare("SELECT count(*) AS n FROM publishing_deliveries WHERE account_id=? AND status IN ('uploading','processing')").get(f.accountId) as {n:number}).n;if(active)throw new Error("facebook_reauthorization_active_delivery_conflict");
   const sealed=encryptPublishingSecret(JSON.stringify(selected.token)),changed=db.prepare("UPDATE publishing_accounts SET display_name=?,tasks_json=?,scopes_json=?,token_ciphertext=?,token_key_id=?,token_expires_at=?,status='connected',updated_at=? WHERE id=? AND platform='facebook' AND remote_account_id=? AND status='connected' AND updated_at=? AND token_ciphertext=?").run(selected.displayName,JSON.stringify(selected.tasks),JSON.stringify(selected.scopes),sealed,JSON.parse(sealed).keyId,selected.expiresAt,now(),f.accountId,f.remoteAccountId,f.expectedUpdatedAt,current.token_ciphertext).changes;
   if(changed!==1)throw new Error("facebook_reauthorization_stale_account_conflict");
   accountOauthAudit(db,actor.id,f.accountId,"facebook_account_reauthorized",{accountId:f.accountId,remoteAccountId:f.remoteAccountId,appId:selected.verifiedAppId,scopes:selected.scopes,tasks:selected.tasks});
   const raw=db.prepare("SELECT id,platform,remote_account_id,display_name,status,token_expires_at,tasks_json,scopes_json FROM publishing_accounts WHERE id=?").get(f.accountId) as any;
   account={id:raw.id,platform:raw.platform,remoteAccountId:raw.remote_account_id,displayName:raw.display_name,status:raw.status,tokenExpiresAt:raw.token_expires_at,tasks:JSON.parse(raw.tasks_json),scopes:JSON.parse(raw.scopes_json)};
  }else account=saveConnectedAccount(db,{platform:pending.platform,remoteAccountId:selected.remoteAccountId,displayName:selected.displayName,tasks:selected.tasks,scopes:selected.scopes,token:selected.token,tokenExpiresAt:selected.expiresAt},actor);
  const changed=db.prepare("UPDATE publishing_oauth_states SET verifier_ciphertext=NULL WHERE state_hash=? AND operator_id=? AND verifier_ciphertext IS NOT NULL").run(hash(state),actor.id).changes;if(changed!==1)throw new Error("publishing_oauth_selection_conflict");return pending.flow?Object.assign(account,{reauthorized:true as const,returnJobId:pending.flow.returnJobId}):account;
 });return tx.immediate();
}

export async function refreshYouTubeAccessToken(accountToken:any,transport:Http=fetcher){
 if(typeof accountToken.refreshToken!=="string")throw new Error("youtube_refresh_token_missing_reconnect_required");
 const response=await transport("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:required("GOOGLE_OAUTH_CLIENT_ID"),client_secret:required("GOOGLE_OAUTH_CLIENT_SECRET"),refresh_token:accountToken.refreshToken,grant_type:"refresh_token"})});
 const next=await parseJson(response,"google_oauth_refresh");if(typeof next.access_token!=="string"||!Number.isFinite(Number(next.expires_in))||Number(next.expires_in)<=0)throw new Error("google_oauth_refresh_response_invalid");return {...accountToken,accessToken:next.access_token,...(typeof next.refresh_token==="string"&&next.refresh_token?{refreshToken:next.refresh_token}:{}),...(typeof next.token_type==="string"?{tokenType:next.token_type}:{}),expiresAt:accessExpiry(next.expires_in)};
}

/** Confirms a token still identifies the exact channel bound to the connected account. */
export async function verifyYouTubeChannelIdentity(accessToken:string,expectedChannelId:string,transport:Http=fetcher){
 if(!accessToken||!expectedChannelId)throw new Error("youtube_identity_check_input_invalid");
 const url=new URL("https://www.googleapis.com/youtube/v3/channels");url.search=new URLSearchParams({part:"id",mine:"true",maxResults:"50"}).toString();
 const body=await parseJson(await transport(url,{headers:{Authorization:`Bearer ${accessToken}`}}),"youtube_channel_identity");
 if(!Array.isArray(body.items))throw new Error("youtube_channel_identity_response_invalid");
 if(!body.items.some((item:any)=>item?.id===expectedChannelId))throw new Error("youtube_channel_identity_mismatch");
 return {verified:true,channelId:expectedChannelId};
}
