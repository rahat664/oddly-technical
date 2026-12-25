import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import path from "node:path";
import type Database from "better-sqlite3";
import { openDatabase } from "../../db/database.js";
import { openOperatorAuthDatabase, openOperatorReadOnlyDatabase } from "./database.js";
import { sendArtifactContent } from "./artifact-content.js";
import { applyAdvance, applyApprovalDecision, applyManualScriptSubmission, applyResearchClaimReview, applyResearchDiscoveryRecovery, applyAssetPlanningRecovery, applyFailedResearchExecutionRecovery, applyRenderQaRework, applyRetry, applyRunStage, applyOrchestrationPause, applyOrchestrationResume, applyOrchestrationStart } from "./actions.js";
import { StageExecutionManager, executableStages, listExecutions, recoverInterruptedExecutions } from "./stage-execution.js";
import { hasOperatorExecutionSchema, hasOperatorOrchestrationSchema } from "../../db/operator-execution-schema.js";
import { OrchestrationManager } from "./orchestration.js";
import * as q from "./queries.js";
import { getManualScriptSubmissionContext } from "../../core/manual-script-submission.js";
import { OPERATOR_SESSION_COOKIE, createOperatorSession, hasOperatorAuthSchema, isLoopbackAddress, loginRateLimit, resolveOperatorSession, revokeOperatorSession, tokenFromCookieHeader, validateCsrf, type OperatorPrincipal } from "./auth.js";
import { inspectAssetPlanningWorkers, type AssetPlanningWorkerInspection } from "../../db/asset-planning-recovery.js";
import { inspectFailedResearchExecutionRecovery, inspectResearchExecutionWorkers, type ResearchWorkerInspection } from "../../db/operator-research-execution-recovery.js";
import { hasPublishingSchema } from "../../db/publishing-schema.js";
import { hasPublishingQueueSchema, hasPublishingSchedulerWorkerSchema } from "../../db/publishing-queue-schema.js";
import { cancelPublishingQueueItem, configureLocalPublishingScheduler, createPublishingQueueItem, getPublishingQueueMediaEligibility, listPublishingQueue, listPublishingQueueEvents, pauseLocalPublishingScheduler, reschedulePublishingQueueItem } from "../../core/publishing-queue.js";
import { getSchedulerWorkerStatus } from "../../core/publishing-scheduler-worker.js";
import { approveQueueBoundReleaseAuthorization, approvePublicReleaseAuthorization, attestYoutubeStudioDisclosure, cancelPublicReleaseAuthorization, classifyYoutubePrivateMedia, createPublishingDelivery, createPublishingMetadataRevision, decideQueueBoundReleaseAuthorization, disconnectPublishingAccount, getAccountToken, getPublicReleaseReadiness, getPublishingDeliveryReadiness, getQueueBoundReleaseIntent, listPublishingAccounts, listPublishingDeliveries, listPublishingMetadata, reconcileYoutubeDisclosureRepairExecution, rejectPublicReleaseAuthorization, requestPublicReleaseAuthorization, requestQueueBoundReleaseAuthorization, reviewPublishingMetadata } from "../../core/publishing.js";
import { executeYoutubeDisclosureRepair, inspectAmbiguousFacebookReel, previewYoutubeDisclosureRepair, recoverPrivatePublishingDelivery, runPrivatePublishingDelivery, verifyPrivatePublishingDelivery, verifyYoutubePrivateMediaCompletion } from "../../core/run-publishing-delivery.js";
import { checkPublishingAccount } from "../../core/publishing-account-check.js";
import { suggestPublishingMetadata } from "../../core/publishing-metadata-suggestion.js";
import { completePublishingOAuthCallback, facebookOAuthDiagnostic, failPublishingOAuthCallback, pendingPublishingOAuthAccounts, selectPublishingOAuthAccount, startFacebookReauthorization, startPublishingOAuth, startYouTubeEditAuthorization, startYouTubeReauthorization } from "../../core/publishing-oauth.js";
import { metaGraphApiVersion, youtubeDisclosureRepairTargetAllowed } from "../../core/publishing-config.js";
import { activateYoutubeDisclosureRepair, decideYoutubeDisclosureRepairReview, requestYoutubeDisclosureRepairReview } from "../../core/publishing.js";
import { createFacebookOAuthCallbackProxy, loadFacebookCallbackTlsConfig } from "./facebook-oauth-callback-proxy.js";
import { approveFacebookNewReelAuthorization, decideFacebookNewReelAuthorization, getFacebookNewReelAuthorization, requestFacebookNewReelAuthorization } from "../../core/facebook-reel-queue.js";
import { hasFacebookNewReelDeliverySchema, hasFacebookNewReelQueueSchema } from "../../db/publishing-queue-schema.js";
import { FacebookPublisher } from "../../core/publishing-providers.js";
import { facebookPublisherLifecyclePort, reconcileFacebookNewReelReadOnly } from "../../core/facebook-reel-lifecycle.js";
import { getPublishingLivePilotReadiness } from "../../core/publishing-live-pilot-readiness.js";
import { createOperatorJob, JobCreationError } from "./job-creation.js";
import { hasAutonomousProductionSchema } from "../../db/autonomous-production-schema.js";
import { hasAutonomousEditorialProgressionSchema } from "../../db/autonomous-editorial-schema.js";
import { activateAutonomousEditorialPolicy } from "../../core/autonomous-editorial-progression.js";
import { isAutonomousEditorialStageActivated } from "../../db/autonomous-editorial-schema.js";
import { activateAutonomousResearchSourcePolicy, getActiveAutonomousResearchSourcePolicy, getAutonomousResearchSourceRuntimeState } from "../../core/autonomous-research-source-policy.js";
import { hasAutonomousResearchSourceRuntimeSchema } from "../../db/autonomous-research-source-runtime-schema.js";
import { cancelAutonomousProductionRun, cancelAutonomousResearchSourcePolicyDraft, configureAutonomousProduction, createAutonomousEditorialPolicy, createAutonomousResearchSourcePolicyRevision, decideAutonomousEditorialPolicy, getAutonomousEditorialGovernance, getAutonomousEditorialPolicy, getAutonomousProductionConfig, listAutonomousProductionAudit, listAutonomousProductionRuns } from "../../core/autonomous-production.js";
import { localScheduleToUtc } from "../../core/publishing-queue.js";
import { refreshAuthorizedResearchSource } from "../../core/research-source-refresh.js";
import { listTopicCandidatesByBatch } from "../../db/topic-candidates.js";
import { OPERATOR_API_BUILD_ID, OPERATOR_API_REQUIRED_CAPABILITIES } from "./runtime-contract.js";

const json = (res: http.ServerResponse, status: number, body: unknown) => { res.statusCode = status; res.setHeader("Content-Type", "application/json; charset=utf-8"); res.end(JSON.stringify(body)); };
const error = (res: http.ServerResponse, status: number, code: string, message: string) => json(res, status, { error: { code, message } });
const decode = (value: string): string | null => { try { return decodeURIComponent(value); } catch { return null; } };
const actionsEnabledFromEnv = () => process.env.OPERATOR_ACTIONS_ENABLED === "true";
const executionEnabledFromEnv = () => process.env.OPERATOR_EXECUTION_ENABLED === "true";
const orchestrationEnabledFromEnv = () => process.env.OPERATOR_ORCHESTRATION_ENABLED === "true";
const readBody = (req: http.IncomingMessage): Promise<string> => new Promise((resolve, reject) => { let body = ""; req.on("data", chunk => { body += chunk; if (body.length > 128000) { reject(new Error("Request body too large")); req.destroy(); } }); req.on("end", () => resolve(body)); req.on("error", reject); });
const loopbackHost = (value: string | undefined) => { if (!value) return false; try { const host = new URL(`http://${value}`).hostname.replace(/^\[|\]$/gu, ""); return host === "127.0.0.1" || host === "localhost" || host === "::1"; } catch { return false; } };
export type OperatorServerOptions = { actionsEnabled?: boolean; executionEnabled?: boolean; orchestrationEnabled?: boolean; writableDb?: Database.Database; authDb?: Database.Database; executionManager?: StageExecutionManager; orchestrationManager?: OrchestrationManager; expectedOrigin?: string; expectedHost?: string; assetPlanningWorkerInspector?: (jobId:string)=>AssetPlanningWorkerInspection; researchWorkerInspector?: (jobId:string,stageRunId:string)=>ResearchWorkerInspection };

function cookieHeader(token: string, req: http.IncomingMessage, clear = false): string {
    const secure = Boolean((req.socket as typeof req.socket & { encrypted?: boolean }).encrypted);
    return `${OPERATOR_SESSION_COOKIE}=${clear ? "" : token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : 8 * 60 * 60}${secure ? "; Secure" : ""}`;
}

function sessionFromRequest(db: Database.Database, req: http.IncomingMessage) {
    return resolveOperatorSession(db, tokenFromCookieHeader(req.headers.cookie));
}

function requestLoopback(req: http.IncomingMessage): boolean {
    return isLoopbackAddress(req.socket.remoteAddress) && loopbackHost(req.headers.host);
}

export function createOperatorServer(db: Database.Database = openOperatorReadOnlyDatabase(), options: OperatorServerOptions = {}): http.Server {
    const actionsEnabled = options.actionsEnabled ?? actionsEnabledFromEnv();
    const executionEnabled = options.executionEnabled ?? executionEnabledFromEnv();
    const orchestrationEnabled = options.orchestrationEnabled ?? orchestrationEnabledFromEnv();
    const writableDb = options.writableDb;
    const authDb = options.authDb ?? writableDb;
    const authStore = authDb ?? db;
    // Preflight is read-only and remains available when execution is disabled.
    // start() is only reachable through the guarded mutation route and uses the writable DB.
    const executionManager = options.executionManager ?? new StageExecutionManager(writableDb ?? db);
    const orchestrationManager = options.orchestrationManager ?? new OrchestrationManager(writableDb ?? db, executionManager);
    const expectedOrigin = options.expectedOrigin ?? (process.env.OPERATOR_WEB_ORIGIN ?? "http://127.0.0.1:5173");
    const expectedHost = options.expectedHost;
    const inspectPlanningWorkers = options.assetPlanningWorkerInspector ?? inspectAssetPlanningWorkers;
    const inspectResearchWorkers = options.researchWorkerInspector ?? inspectResearchExecutionWorkers;
    return http.createServer(async (req, res) => {
        try {
            const method = req.method ?? "GET";
            let url: URL;
            try { url = new URL(req.url ?? "/", "http://operator.local"); } catch { return error(res, 400, "invalid_url", "Malformed URL"); }
            const parts = url.pathname.split("/").filter(Boolean).map(decode);
            if (parts.some(part => part === null)) return error(res, 400, "invalid_url_encoding", "Malformed URL encoding");
            const p = parts as string[];
            if (p[0] !== "api") return error(res, 404, "not_found", "Route not found");
            if (p[1] === "auth" && p[2] === "login" && p.length === 3 && method === "POST") {
                if (!requestLoopback(req)) return error(res, 403, "loopback_required", "Password login is available only through the local loopback interface");
                if (req.headers.origin !== expectedOrigin || (expectedHost && req.headers.host?.toLowerCase() !== expectedHost.toLowerCase())) return error(res, 403, "origin_rejected", "Login origin is not allowed");
                if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return error(res, 415, "json_required", "Login requires application/json");
                if (!authDb || !hasOperatorAuthSchema(authStore)) return error(res, 503, "operator_auth_not_initialized", "Operator authentication storage is unavailable; initialize the local administrator first");
                const remote = req.socket.remoteAddress;
                const limit = loginRateLimit(remote);
                if (!limit.allowed) { res.setHeader("Retry-After", String(limit.retryAfterSeconds)); return error(res, 429, "login_rate_limited", "Too many login attempts. Wait before trying again."); }
                let credentials: any;
                try { credentials = JSON.parse(await readBody(req)); } catch { return error(res, 400, "invalid_json", "Login request must be valid JSON"); }
                if (!credentials || typeof credentials !== "object" || Array.isArray(credentials) || Object.keys(credentials).some(key => !["username", "password"].includes(key))) return error(res, 400, "invalid_login_request", "Login requires only username and password");
                const session = await createOperatorSession(authStore, credentials.username, credentials.password, remote);
                if (!session) {
                    const post = loginRateLimit(remote);
                    if (!post.allowed) { res.setHeader("Retry-After", String(post.retryAfterSeconds)); return error(res, 429, "login_rate_limited", "Too many login attempts. Wait before trying again."); }
                    return error(res, 401, "invalid_credentials", "Username or password is incorrect");
                }
                res.setHeader("Set-Cookie", cookieHeader(session.token, req));
                return json(res, 200, { authenticated: true, operator: session.operator, csrfToken: session.csrfToken, expiresAt: session.expiresAt });
            }
            if (p[1] === "auth" && p[2] === "session" && p.length === 3 && method === "GET") {
                const session = sessionFromRequest(authStore, req);
                return json(res, 200, session ? { authenticated: true, operator: { id: session.id, username: session.username, role: session.role }, csrfToken: session.csrfToken, expiresAt: session.expiresAt } : { authenticated: false, operator: null, csrfToken: null, expiresAt: null });
            }
            if (p[1] === "auth" && p[2] === "logout" && p.length === 3 && method === "POST") {
                if (!requestLoopback(req) || req.headers.origin !== expectedOrigin) return error(res, 403, "origin_rejected", "Logout origin is not allowed");
                if (!authDb) return error(res, 503, "operator_auth_storage_unavailable", "Session revocation storage is unavailable");
                const token = tokenFromCookieHeader(req.headers.cookie);
                const session = sessionFromRequest(authStore, req);
                if (!session || !token) return error(res, 401, "session_expired", "Your operator session has expired. Log in again.");
                if (!validateCsrf(authStore, token, String(req.headers["x-csrf-token"] ?? ""))) return error(res, 403, "csrf_rejected", "The request could not be verified");
                revokeOperatorSession(authStore, token);
                res.setHeader("Set-Cookie", cookieHeader("", req, true));
                return json(res, 200, { loggedOut: true });
            }
            if (p[1] === "publishing" && p[2] === "oauth" && p[3] && p[4] === "callback" && p.length === 5 && method === "GET") {
                if(!requestLoopback(req))return error(res,403,"loopback_required","OAuth callbacks are accepted only on the local loopback interface");
                const state=url.searchParams.get("state")??"",code=url.searchParams.get("code")??"",providerError=url.searchParams.get("error");
                const frontend=new URL("/publishing/oauth/callback",expectedOrigin);
                if(providerError){const failed=failPublishingOAuthCallback(authStore,p[3] as "youtube"|"facebook",state,"cancelled");if(failed.returnJobId){const back=new URL(`/jobs/${encodeURIComponent(failed.returnJobId)}`,expectedOrigin);back.searchParams.set(failed.flowType==="youtube_incremental_grant"?"youtubeEditAuthorization":"facebookReauthorization","failed");back.searchParams.set("accountId",failed.accountId??"");back.searchParams.set("reason","cancelled");res.statusCode=303;res.setHeader("Location",back.toString());return res.end();}frontend.searchParams.set("status","denied");res.statusCode=303;res.setHeader("Location",frontend.toString());return res.end();}
                try{const result=await completePublishingOAuthCallback(authStore,p[3] as "youtube"|"facebook",state,code);frontend.searchParams.set("state",state);res.statusCode=303;res.setHeader("Location",frontend.toString());return res.end();}
                catch(e){const diagnostic=p[3]==="facebook"?facebookOAuthDiagnostic(e):undefined;const failed=failPublishingOAuthCallback(authStore,p[3] as "youtube"|"facebook",state,"failed",diagnostic);if(failed.returnJobId){const back=new URL(`/jobs/${encodeURIComponent(failed.returnJobId)}`,expectedOrigin);back.searchParams.set(failed.flowType==="youtube_incremental_grant"?"youtubeEditAuthorization":"facebookReauthorization","failed");back.searchParams.set("accountId",failed.accountId??"");back.searchParams.set("reason",diagnostic?.code??(e instanceof Error?e.message:"oauth_callback_failed"));if(failed.flowType!=="youtube_incremental_grant")back.searchParams.set("stage",diagnostic?.stage??"callback_validation");const details=diagnostic?.details??{};for(const key of ["expiresInState","debugTokenSucceeded","expiresAtState","dataAccessExpiresAtState"] as const){const value=details[key];if(typeof value==="string"||typeof value==="boolean")back.searchParams.set(key,String(value));}if(diagnostic?.httpStatus)back.searchParams.set("httpStatus",String(diagnostic.httpStatus));if(diagnostic?.provider?.code!==null&&diagnostic?.provider?.code!==undefined)back.searchParams.set("metaCode",String(diagnostic.provider.code));if(diagnostic?.provider?.subcode!==null&&diagnostic?.provider?.subcode!==undefined)back.searchParams.set("metaSubcode",String(diagnostic.provider.subcode));res.statusCode=303;res.setHeader("Location",back.toString());return res.end();}frontend.searchParams.set("status","failed");frontend.searchParams.set("reason",diagnostic?.code??(e instanceof Error?e.message:"oauth_callback_failed"));res.statusCode=303;res.setHeader("Location",frontend.toString());return res.end();}
            }
            if (p[1] === "publishing" && p[2] === "oauth" && p[3] === "pending" && p.length === 4 && method === "GET") {
                const operator=sessionFromRequest(authStore,req);if(!operator)return error(res,401,"session_expired","An authenticated operator session is required");
                if(!hasPublishingSchema(db))return error(res,503,"publishing_schema_unavailable","Publishing schema migration is required");
                try{return json(res,200,pendingPublishingOAuthAccounts(db,url.searchParams.get("state")??"",{id:operator.id,username:operator.username,role:operator.role}));}catch(e){return error(res,409,"publishing_oauth_selection_unavailable",e instanceof Error?e.message:"Selection unavailable");}
            }
            if (p.length === 2 && p[1] === "capabilities" && method === "GET") {
                const session = sessionFromRequest(authStore, req);
                return json(res, 200, { actionsEnabled, executionEnabled: actionsEnabled && executionEnabled, orchestrationEnabled: actionsEnabled && executionEnabled && orchestrationEnabled, authenticatedIdentityAvailable: Boolean(session), currentOperator: session ? { id: session.id, username: session.username, role: session.role } : null, executableStages });
            }
            const isAction = p[1] === "actions";
            if (isAction && method !== "POST") return error(res, 405, "method_not_allowed", "Only POST is supported for actions");
            if (!isAction && method !== "GET") return error(res, 405, "method_not_allowed", "Only GET is supported");
            if (isAction) {
                if (!actionsEnabled) return error(res, 403, "actions_disabled", "Operator actions are disabled");
                if (!writableDb) return error(res, 503, "actions_unavailable", "Writable operator database is unavailable");
                if (!requestLoopback(req)) return error(res, 403, "loopback_required", "Operator actions are available only through the local loopback interface");
                if (req.headers.origin !== expectedOrigin) return error(res, 403, "origin_rejected", "Mutation origin is not allowed");
                if (expectedHost && req.headers.host?.toLowerCase() !== expectedHost.toLowerCase()) return error(res, 403, "host_rejected", "Mutation host is not allowed");
                if (!hasOperatorAuthSchema(writableDb)) return error(res, 503, "operator_auth_not_initialized", "Operator authentication has not been initialized");
                const token = tokenFromCookieHeader(req.headers.cookie);
                const operator = sessionFromRequest(authStore, req);
                if (!operator || !token) return error(res, 401, "session_expired", "An authenticated operator session is required");
                if (!validateCsrf(authStore, token, String(req.headers["x-csrf-token"] ?? ""))) return error(res, 403, "csrf_rejected", "The request could not be verified");
                if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return error(res, 415, "json_required", "Mutation requests require application/json");
                const principal: OperatorPrincipal = { id: operator.id, username: operator.username, role: operator.role };
                if (p[2] === "autonomous-production") {
                    if (operator.role !== "admin") return error(res,403,"administrator_required","An authenticated administrator is required");
                    if (!hasAutonomousProductionSchema(writableDb)) return error(res,503,"autonomous_production_schema_unavailable","Run the separately audited autonomous-production schema migration first");
                    if(p[3]==="editorial-progression"&&p.length===4){if(!hasAutonomousEditorialProgressionSchema(writableDb))return error(res,503,"autonomous_editorial_schema_unavailable","Run the separately reviewed additive Phase 6B schema migration first");let body:any;try{body=JSON.parse(await readBody(req));}catch{return error(res,400,"invalid_json","Request body must be valid JSON");}if(typeof body.enabled!=="boolean")return error(res,400,"autonomous_editorial_activation_invalid","Enable must be explicit");return json(res,200,activateAutonomousEditorialPolicy(writableDb,principal,{enabled:body.enabled,policyId:typeof body.policyId==="string"?body.policyId:undefined,policyVersion:Number(body.policyVersion),rationale:String(body.rationale??"")}));}
                    if(p[3]==="research-source-policy-runtime"&&p.length===4){if(!hasAutonomousResearchSourceRuntimeSchema(writableDb))return error(res,503,"autonomous_source_runtime_schema_unavailable","Apply the separately audited isolated research-source runtime migration before source policy activation");let body:any;try{body=JSON.parse(await readBody(req));}catch{return error(res,400,"invalid_json","Request body must be valid JSON");}if(typeof body.enabled!=="boolean")return error(res,400,"autonomous_source_activation_invalid","Enable must be explicit");return json(res,200,activateAutonomousResearchSourcePolicy(writableDb,principal,{enabled:body.enabled,policyId:typeof body.policyId==="string"?body.policyId:undefined,policyVersion:Number(body.policyVersion),definitionSha256:typeof body.definitionSha256==="string"?body.definitionSha256:undefined,expectedCurrentPolicyId:typeof body.expectedCurrentPolicyId==="string"?body.expectedCurrentPolicyId:null,expectedCurrentPolicyVersion:Number.isInteger(body.expectedCurrentPolicyVersion)?body.expectedCurrentPolicyVersion:null,expectedCurrentDefinitionSha256:typeof body.expectedCurrentDefinitionSha256==="string"?body.expectedCurrentDefinitionSha256:null,rationale:String(body.rationale??"")}));}
                    let body:any;try{body=JSON.parse(await readBody(req));}catch{return error(res,400,"invalid_json","Request body must be valid JSON");}
                    try {
                        if(p[3]==="config"&&p.length===4){if(typeof body.enabled!=="boolean"||typeof body.emergencyPaused!=="boolean")return error(res,400,"autonomous_config_invalid","Enable and emergency pause must be explicit booleans");return json(res,200,configureAutonomousProduction(writableDb,principal,{enabled:body.enabled,emergencyPaused:body.emergencyPaused,scheduleLocalTime:String(body.scheduleLocalTime??""),dailyLimit:Number(body.dailyLimit),timezone:String(body.timezone??"Asia/Dhaka")}));}
                        if(p[3]==="policies"&&p[4]==="revision"&&p.length===5)return json(res,201,createAutonomousResearchSourcePolicyRevision(writableDb,principal,{basePolicyId:String(body.basePolicyId??""),basePolicyVersion:Number(body.basePolicyVersion),baseDefinitionSha256:String(body.baseDefinitionSha256??""),definition:body.definition}));
                        if(p[3]==="policies"&&p[4]&&p[5]==="cancel-draft"&&p.length===6){if(typeof body.definitionSha256!=="string")return error(res,400,"autonomous_policy_hash_required","Draft cancellation requires the exact reviewed definition SHA-256");return json(res,200,cancelAutonomousResearchSourcePolicyDraft(writableDb,principal,{policyId:p[4],version:Number(body.version),expectedDefinitionSha256:body.definitionSha256,rationale:String(body.rationale??"")}));}
                        if(p[3]==="policies"&&p[4]==="create"&&p.length===5)return json(res,201,createAutonomousEditorialPolicy(writableDb,principal,body.definition));
                        if(p[3]==="policies"&&p[4]&&p[5]==="decision"&&p.length===6){if(body.decision!=="approved"&&body.decision!=="revoked")return error(res,400,"autonomous_policy_decision_invalid","Decision must be approved or revoked");if(typeof body.definitionSha256!=="string")return error(res,400,"autonomous_policy_hash_required","Approval and revocation require the reviewed definition SHA-256");return json(res,200,decideAutonomousEditorialPolicy(writableDb,principal,{policyId:p[4],version:Number(body.version),decision:body.decision,rationale:String(body.rationale??""),expectedDefinitionSha256:body.definitionSha256}));}
                        if(p[3]==="runs"&&p[4]&&p[5]==="cancel"&&p.length===6)return json(res,200,cancelAutonomousProductionRun(writableDb,principal,p[4]));
                        return error(res,404,"not_found","Route not found");
                    } catch(e) { return error(res,409,"autonomous_production_action_rejected",e instanceof Error?e.message:"Autonomous production action rejected"); }
                }
                if (p[2] === "publishing") {
                    if (!hasPublishingSchema(writableDb)) return error(res, 503, "publishing_schema_unavailable", "Publishing schema migration is required before publishing actions");
                    let body: any; try { body = JSON.parse(await readBody(req)); } catch { return error(res,400,"invalid_json","Request body must be valid JSON"); }
                    try {
                        if(p[3]==="oauth"&&p[4]==="start"&&p.length===5){if(body.platform!=="youtube"&&body.platform!=="facebook")return error(res,400,"publishing_platform_invalid","Platform must be youtube or facebook");if(body.platform==="youtube"){const accountId=typeof body.accountId==="string"&&body.accountId?body.accountId:(db.prepare("SELECT id FROM publishing_accounts WHERE platform='youtube' AND status='connected' ORDER BY updated_at DESC LIMIT 2").all() as {id:string}[]).length===1?(db.prepare("SELECT id FROM publishing_accounts WHERE platform='youtube' AND status='connected' ORDER BY updated_at DESC LIMIT 1").get() as {id:string}).id:undefined;if(accountId)return json(res,200,startYouTubeReauthorization(writableDb,accountId,typeof body.returnJobId==="string"?body.returnJobId:typeof body.jobId==="string"?body.jobId:undefined,principal));}return json(res,200,startPublishingOAuth(writableDb,body.platform,principal));}
                        if(p[3]==="accounts"&&p[4]&&p[5]==="youtube-edit-authorization"&&p.length===6)return json(res,200,startYouTubeEditAuthorization(writableDb,p[4],String(body.returnJobId??""),principal));
                        if(p[3]==="oauth"&&p[4]==="complete"&&p.length===5){const selection:any=await selectPublishingOAuthAccount(writableDb,String(body.state??""),String(body.remoteAccountId??""),principal);const {reauthorized,returnJobId,...account}=selection;return json(res,200,reauthorized?{account,reauthorized,returnJobId}:{account});}
                        if(p[3]==="accounts"&&p[4]&&p[5]==="reauthorize"&&p.length===6){return json(res,200,startFacebookReauthorization(writableDb,p[4],String(body.returnJobId??""),principal));}
                        if (p[3] === "accounts" && p[4] && p[5] === "verify" && p.length === 6) return json(res,200,await checkPublishingAccount(writableDb,p[4],principal));
                        if(p[3]==="deliveries"&&p[4]&&p[5]==="youtube-disclosure-repair"&&p.length===6)return json(res,201,requestYoutubeDisclosureRepairReview(writableDb,{jobId:String(body.jobId??""),deliveryId:p[4],videoId:String(body.videoId??""),channelId:String(body.channelId??"")},principal));
                        if(p[3]==="deliveries"&&p[4]&&p[5]==="youtube-disclosure-repair"&&p[6]==="decision"&&p.length===7)return json(res,200,decideYoutubeDisclosureRepairReview(writableDb,{jobId:String(body.jobId??""),deliveryId:p[4],intentId:String(body.intentId??""),approved:body.approved===true,videoId:String(body.videoId??""),channelId:String(body.channelId??"")},principal));
                        if(p[3]==="deliveries"&&p[4]&&p[5]==="youtube-disclosure-repair"&&p[6]==="activate"&&p.length===7){const target={jobId:String(body.jobId??""),deliveryId:p[4],intentId:String(body.intentId??""),videoId:String(body.videoId??""),channelId:String(body.channelId??"")};return json(res,200,activateYoutubeDisclosureRepair(writableDb,{...target,confirmedVideoId:String(body.confirmedVideoId??""),confirmActivation:body.confirmActivation===true},principal,youtubeDisclosureRepairTargetAllowed(target)));}
                        if(p[3]==="deliveries"&&p[4]&&p[5]==="youtube-disclosure-repair"&&p[6]==="execute"&&p.length===7){const target={jobId:String(body.jobId??""),deliveryId:p[4],intentId:String(body.intentId??""),videoId:String(body.videoId??""),channelId:String(body.channelId??"")};return json(res,200,await executeYoutubeDisclosureRepair(writableDb,{...target,confirmedVideoId:String(body.confirmedVideoId??""),authorizeProviderWrite:body.authorizeProviderWrite===true},principal,{enabled:youtubeDisclosureRepairTargetAllowed(target)}));}
                        if (p[3] === "accounts" && p[4] && p[5] === "disconnect" && p.length === 6) { disconnectPublishingAccount(writableDb,p[4],principal); return json(res,200,{disconnected:true}); }
                        return error(res,404,"not_found","Route not found");
                    } catch(e) { return error(res,409,"publishing_action_rejected",e instanceof Error?e.message:"Publishing action rejected"); }
                }
                if (p[2] === "jobs" && p[3] === "create" && p.length === 4) {
                    if (operator.role !== "admin") return error(res,403,"administrator_required","An authenticated administrator is required to create a job");
                    let body: unknown;
                    try { body = JSON.parse(await readBody(req)); } catch { return error(res,400,"invalid_json","Request body must be valid JSON"); }
                    try {
                        const result = createOperatorJob(writableDb, body, principal);
                        return json(res, result.created ? 201 : 200, { ...result, productionSideEffects: { approvalsCreated: 0, publishingRecordsCreated: 0, providerCalls: 0 } });
                    } catch (e) {
                        if (e instanceof JobCreationError) return error(res,e.status,e.code,e.message);
                        if (e && typeof e === "object" && "issues" in e) return error(res,400,"job_request_invalid","Review the topic and production settings, then try again");
                        return error(res,409,"job_creation_rejected",e instanceof Error?e.message:"Job creation was rejected");
                    }
                }
                const actionJob = p[3];
                if (p[2] !== "jobs" || !actionJob) return error(res, 404, "not_found", "Route not found");
                let body: unknown;
                try { body = JSON.parse(await readBody(req)); } catch { return error(res, 400, "invalid_json", "Request body must be valid JSON"); }
                try {
                    if (p[4] === "run-stage" && p.length === 5) {
                        if (!executionEnabled) return error(res, 403, "execution_disabled", "Stage execution is disabled");
                        if (orchestrationManager.list(actionJob).some(item => ["running","waiting_approval","blocked_prerequisite","paused_failure","paused_operator","interrupted"].includes(item.status))) return error(res,409,"orchestration_active","Resolve or pause the active orchestration before running a stage manually");
                        if (!executionManager) return error(res, 503, "execution_unavailable", "Stage execution is unavailable");
                        return json(res, 202, await applyRunStage(executionManager, actionJob, body));
                    }
                    if (p[4] === "research-execution-recovery" && p.length === 5) {
                        if (operator.role !== "admin") return error(res,403,"administrator_required","An authenticated administrator is required to recover a failed Research execution");
                        return json(res,200,applyFailedResearchExecutionRecovery(writableDb,actionJob,body,principal,inspectResearchWorkers));
                    }
                    if (p[4] === "orchestration" && p.length === 6 && p[5] === "start") {
                        if (!executionEnabled || !orchestrationEnabled) return error(res, 403, "orchestration_disabled", "Orchestration requires explicitly enabled actions, execution, and orchestration controls");
                        if (!orchestrationManager) return error(res, 503, "orchestration_unavailable", "Writable orchestration service is unavailable");
                        return json(res, 202, await applyOrchestrationStart(orchestrationManager,actionJob,body));
                    }
                    if (p[4] === "orchestration" && p.length === 6 && p[5] === "resume") {
                        if (!executionEnabled || !orchestrationEnabled) return error(res, 403, "orchestration_disabled", "Orchestration is disabled");
                        if (!orchestrationManager) return error(res, 503, "orchestration_unavailable", "Writable orchestration service is unavailable");
                        return json(res, 202, await applyOrchestrationResume(orchestrationManager,actionJob,body));
                    }
                    if (p[4] === "orchestration" && p.length === 6 && p[5] === "pause") {
                        if (!executionEnabled || !orchestrationEnabled) return error(res, 403, "orchestration_disabled", "Orchestration is disabled");
                        if (!orchestrationManager) return error(res, 503, "orchestration_unavailable", "Writable orchestration service is unavailable");
                        return json(res, 202, applyOrchestrationPause(orchestrationManager,actionJob,body));
                    }
                    const activeOrchestration=orchestrationManager.list(actionJob).find(item => ["running","waiting_approval","blocked_prerequisite","paused_failure","paused_operator","interrupted"].includes(item.status));
                    const recoveryDuringFailure=activeOrchestration?.status==="paused_failure"&&(p[4]==="retry"||p[4]==="render-qa");
                    if (!recoveryDuringFailure && (p[4] === "advance" || p[4] === "retry" || p[4] === "run-stage" || p[4] === "render-qa") && activeOrchestration) return error(res,409,"orchestration_active","Resolve or pause the active orchestration before using another pipeline action");
                    if (p[4] === "publishing" && p.length >= 6) {
                        if (!hasPublishingSchema(writableDb)) return error(res,503,"publishing_schema_unavailable","Publishing schema migration is required before publishing actions");
                        const publishBody=body as any;
                        if(p[5]==="queue"&&p.length===6){if(!hasPublishingQueueSchema(writableDb)||!hasPublishingSchedulerWorkerSchema(writableDb))return error(res,503,"publishing_scheduler_schema_unavailable","The additive audited scheduler-worker migration is required before queue writes");return json(res,201,createPublishingQueueItem(writableDb,{jobId:actionJob,deliveryId:String(publishBody.deliveryId??""),contentMode:publishBody.contentMode,scheduledAtLocal:String(publishBody.scheduledAtLocal??""),timezone:publishBody.timezone,sequenceNumber:Number(publishBody.sequenceNumber??1),parentDeliveryId:publishBody.parentDeliveryId??null},principal));}
                        if(p[5]==="queue"&&p[6]==="scheduler"&&p[7]==="config"&&p.length===8){if(!hasPublishingQueueSchema(writableDb))return error(res,503,"publishing_queue_schema_unavailable","The additive publishing queue migration is required");if(publishBody.schedulerEnabled===true&&!hasPublishingSchedulerWorkerSchema(writableDb))return error(res,503,"publishing_scheduler_worker_schema_unavailable","The additive audited scheduler-worker migration is required before enabling the worker");if(!["DRY_RUN","REVIEW_REQUIRED"].includes(publishBody.mode)||typeof publishBody.schedulerEnabled!=="boolean")return error(res,400,"publishing_scheduler_config_invalid","Only DRY_RUN or REVIEW_REQUIRED may be configured from the Operator");if(publishBody.schedulerEnabled&&publishBody.confirmation!=="ENABLE DRY_RUN SCHEDULER")return error(res,409,"publishing_scheduler_confirmation_required","Explicit DRY_RUN scheduler confirmation is required");const current=writableDb.prepare("SELECT timezone,minimum_spacing_minutes,series_delay_minutes,daily_limit FROM publishing_scheduler_config WHERE id='local'").get() as any;return json(res,200,configureLocalPublishingScheduler(writableDb,{mode:publishBody.mode,schedulerEnabled:publishBody.schedulerEnabled,timezone:String(publishBody.timezone??current.timezone),minimumSpacingMinutes:Number(publishBody.minimumSpacingMinutes??current.minimum_spacing_minutes),seriesDelayMinutes:Number(publishBody.seriesDelayMinutes??current.series_delay_minutes),dailyLimit:Number(publishBody.dailyLimit??current.daily_limit)},principal));}
                        if(p[5]==="queue"&&p[6]==="scheduler"&&p[7]==="pause"&&p.length===8){if(!hasPublishingQueueSchema(writableDb))return error(res,503,"publishing_queue_schema_unavailable","The additive audited publishing queue migration is required");return json(res,200,pauseLocalPublishingScheduler(writableDb,principal));}
                        if(p[5]==="queue"&&p[6]&&p[7]==="cancel"&&p.length===8){if(!hasPublishingQueueSchema(writableDb))return error(res,503,"publishing_queue_schema_unavailable","The additive audited publishing queue migration is required");return json(res,200,cancelPublishingQueueItem(writableDb,p[6],principal));}
                        if(p[5]==="queue"&&p[6]&&p[7]==="release-intent"&&p.length===8){if(!hasPublishingQueueSchema(writableDb))return error(res,503,"publishing_queue_schema_unavailable","The additive audited publishing queue migration is required");const local=hasFacebookNewReelQueueSchema(writableDb)?writableDb.prepare("SELECT reel_lifecycle_state FROM publishing_queue_items WHERE id=? AND platform='facebook'").get(p[6]) as any:null;if(local&&local.reel_lifecycle_state!=="LEGACY_STAGED")return json(res,201,requestFacebookNewReelAuthorization(writableDb,p[6],principal));return json(res,201,requestQueueBoundReleaseAuthorization(writableDb,p[6],principal));}
                        if(p[5]==="queue"&&p[6]&&p[7]==="release-intent"&&p[8]==="approve"&&p.length===9){if(!hasPublishingQueueSchema(writableDb))return error(res,503,"publishing_queue_schema_unavailable","The additive publishing queue migration is required");const local=hasFacebookNewReelQueueSchema(writableDb)?writableDb.prepare("SELECT reel_lifecycle_state FROM publishing_queue_items WHERE id=? AND platform='facebook'").get(p[6]) as any:null;if(local&&local.reel_lifecycle_state!=="LEGACY_STAGED")return json(res,200,approveFacebookNewReelAuthorization(writableDb,p[6],String(publishBody.intentId??""),principal));return json(res,200,approveQueueBoundReleaseAuthorization(writableDb,p[6],String(publishBody.intentId??""),principal));}
                        if(p[5]==="queue"&&p[6]&&p[7]==="release-intent"&&(p[8]==="reject"||p[8]==="cancel")&&p.length===9){if(!hasPublishingQueueSchema(writableDb))return error(res,503,"publishing_queue_schema_unavailable","The additive publishing queue migration is required");const local=hasFacebookNewReelQueueSchema(writableDb)?writableDb.prepare("SELECT reel_lifecycle_state FROM publishing_queue_items WHERE id=? AND platform='facebook'").get(p[6]) as any:null;if(local&&local.reel_lifecycle_state!=="LEGACY_STAGED")return json(res,200,decideFacebookNewReelAuthorization(writableDb,p[6],String(publishBody.intentId??""),p[8],principal));return json(res,200,decideQueueBoundReleaseAuthorization(writableDb,p[6],String(publishBody.intentId??""),p[8],principal));}
                        if(p[5]==="queue"&&p[6]&&p[7]==="reconcile-facebook-reel"&&p.length===8){if(!hasFacebookNewReelDeliverySchema(writableDb))return error(res,503,"facebook_new_reel_delivery_schema_unavailable","The audited Facebook Reel lifecycle migration is required before reconciliation");const binding=writableDb.prepare("SELECT q.job_id,q.account_id,a.status,a.platform FROM publishing_queue_items q JOIN publishing_accounts a ON a.id=q.account_id WHERE q.id=? AND q.platform='facebook'").get(p[6]) as any;if(!binding||binding.job_id!==actionJob)return error(res,404,"facebook_reel_queue_item_missing","Facebook Reel queue item was not found for this job");if(binding.status!=="connected"||binding.platform!=="facebook")return error(res,409,"facebook_reel_account_unavailable","The bound Facebook account is not connected");const credential=getAccountToken(writableDb,binding.account_id,"facebook"),pageToken=typeof credential?.accessToken==="string"?credential.accessToken:"";if(!pageToken)return error(res,409,"facebook_page_token_missing","The encrypted connected Page credential is unavailable");const publisher=new FacebookPublisher({graphApiVersion:metaGraphApiVersion()});return json(res,200,await reconcileFacebookNewReelReadOnly(writableDb,{queueItemId:p[6],port:facebookPublisherLifecyclePort(publisher,pageToken),actor:principal}));}
                        if(p[5]==="queue"&&p[6]&&p[7]==="reschedule"&&p.length===8){if(!hasPublishingQueueSchema(writableDb))return error(res,503,"publishing_queue_schema_unavailable","The additive audited publishing queue migration is required");return json(res,200,reschedulePublishingQueueItem(writableDb,p[6],String(publishBody.scheduledAtLocal??""),String(publishBody.timezone??"Asia/Dhaka"),principal));}
                        if (p[5] === "metadata" && p.length === 6) return json(res,201,{metadataRevisionId:createPublishingMetadataRevision(writableDb,{jobId:actionJob,sourceArtifactId:publishBody.sourceArtifactId,platform:publishBody.platform,metadata:publishBody.metadata},principal)});
                        if (p[5] === "metadata" && p[6] && p[7] === "review" && p.length === 8) { reviewPublishingMetadata(writableDb,p[6],publishBody.approved===true,principal,actionJob); return json(res,200,{reviewed:true}); }
                        if (p[5] === "deliveries" && p.length === 6) return json(res,201,createPublishingDelivery(writableDb,{jobId:actionJob,sourceArtifactId:publishBody.sourceArtifactId,platform:publishBody.platform,accountId:publishBody.accountId,metadataRevisionId:publishBody.metadataRevisionId},principal));
                        if (p[5] === "deliveries" && p[6] && p[7] === "stage" && p.length === 8) return json(res,202,await runPrivatePublishingDelivery(writableDb,p[6],principal,actionJob));
                        if (p[5] === "deliveries" && p[6] && p[7] === "verify" && p.length === 8) return json(res,200,await verifyPrivatePublishingDelivery(writableDb,p[6],principal,actionJob));
                        if (p[5] === "deliveries" && p[6] && p[7] === "recover" && p.length === 8) return json(res,200,await recoverPrivatePublishingDelivery(writableDb,p[6],principal,actionJob,publishBody.confirmedNoActiveWorker===true));
                        if (p[5] === "deliveries" && p[6] && p[7] === "studio-disclosure-attestation" && p.length === 8) return json(res,200,attestYoutubeStudioDisclosure(writableDb,{deliveryId:p[6],jobId:actionJob,videoId:String(publishBody.videoId??""),channelId:String(publishBody.channelId??""),aiUseConfirmed:publishBody.aiUseConfirmed===true,evidenceReference:String(publishBody.evidenceReference??"")},principal));
                        if (p[5] === "deliveries" && p[6] && p[7] === "verify-private-media-completion" && p.length === 8) return json(res,200,await verifyYoutubePrivateMediaCompletion(writableDb,p[6],principal,actionJob));
                        if (p[5] === "deliveries" && p[6] && p[7] === "reconcile-youtube-disclosure-repair" && p.length === 8) { const intentId=String(publishBody.intentId??""),videoId=String(publishBody.videoId??""),channelId=String(publishBody.channelId??""),target={jobId:actionJob,deliveryId:p[6],intentId,videoId,channelId};if(!youtubeDisclosureRepairTargetAllowed(target))return error(res,403,"youtube_disclosure_repair_root_target_not_allowed","This reconciliation is restricted to the configured exact video, channel, and delivery.");const check=await verifyYoutubePrivateMediaCompletion(writableDb,p[6],principal,actionJob);return json(res,200,reconcileYoutubeDisclosureRepairExecution(writableDb,{...target,check:check as any},principal)); }
                        if (p[5] === "deliveries" && p[6] && p[7] === "youtube-disclosure-repair-preview" && p.length === 8) return json(res,200,await previewYoutubeDisclosureRepair(writableDb,p[6],principal,actionJob));
                        if (p[5] === "deliveries" && p[6] && p[7] === "classify-private-completion" && p.length === 8) return json(res,200,classifyYoutubePrivateMedia(writableDb,p[6],actionJob,principal));
                        if (p[5] === "deliveries" && p[6] && p[7] === "release-intent" && p.length === 8) return json(res,201,requestPublicReleaseAuthorization(writableDb,{jobId:actionJob,deliveryId:p[6],remoteVideoId:String(publishBody.remoteVideoId??""),destinationId:String(publishBody.destinationId??""),visibility:publishBody.visibility},principal));
                        if (p[5] === "deliveries" && p[6] && p[7] === "release-intent" && p[8] === "approve" && p.length === 9) return json(res,200,approvePublicReleaseAuthorization(writableDb,{jobId:actionJob,deliveryId:p[6],intentId:String(publishBody.intentId??""),remoteVideoId:String(publishBody.remoteVideoId??""),destinationId:String(publishBody.destinationId??""),visibility:publishBody.visibility},principal));
                        if (p[5] === "deliveries" && p[6] && p[7] === "release-intent" && p[8] === "reject" && p.length === 9) return json(res,200,rejectPublicReleaseAuthorization(writableDb,{jobId:actionJob,deliveryId:p[6],intentId:String(publishBody.intentId??"")},principal));
                        if (p[5] === "deliveries" && p[6] && p[7] === "release-intent" && p[8] === "cancel" && p.length === 9) return json(res,200,cancelPublicReleaseAuthorization(writableDb,{jobId:actionJob,deliveryId:p[6],intentId:String(publishBody.intentId??"")},principal));
                        if (p[5] === "deliveries" && p[6] && p[7] === "inspect-facebook-status" && p.length === 8) return json(res,200,await inspectAmbiguousFacebookReel(writableDb,p[6],principal,actionJob));
                    }
                    if (p[4] === "approval-decision" && p.length === 5) return json(res, 200, applyApprovalDecision(writableDb, actionJob, body, principal));
                    if (p[4] === "manual-script-submission" && p.length === 5) return json(res, 201, applyManualScriptSubmission(writableDb, actionJob, body, principal));
                    if (p[4] === "research-claim-review" && p.length === 5) return json(res, 200, applyResearchClaimReview(writableDb, actionJob, body, principal));
                    if (p[4] === "research-sources" && p[5] && p[6] === "refresh" && p.length === 7) {
                        if(operator.role!=="admin")return error(res,403,"administrator_required","An authenticated administrator is required to refresh a research source");
                        const refreshBody=body as any;
                        if(refreshBody.jobId!==actionJob||refreshBody.sourceId!==p[5])return error(res,400,"source_refresh_target_mismatch","Refresh request must bind the exact job and source in the route");
                        return json(res,200,await refreshAuthorizedResearchSource(writableDb,{jobId:actionJob,sourceId:p[5],
                            expectedContentSha256:String(refreshBody.expectedContentSha256??""),policyId:String(refreshBody.policyId??""),
                            policyVersion:Number(refreshBody.policyVersion),policySha256:String(refreshBody.policySha256??""),
                            requestId:String(refreshBody.requestId??""),rationale:String(refreshBody.rationale??""),
                            confirmation:String(refreshBody.confirmation??""),operator:principal,inspectWorkers:inspectResearchWorkers}));
                    }
                    if (p[4] === "research-discovery-recovery" && p.length === 5) return json(res, 200, applyResearchDiscoveryRecovery(writableDb, actionJob, body, principal));
                    if (p[4] === "asset-planning-recovery" && p.length === 5) return json(res, 200, applyAssetPlanningRecovery(writableDb, actionJob, body, principal, inspectPlanningWorkers));
                    if (p[4] === "advance" && p.length === 5) return json(res, 200, applyAdvance(writableDb, actionJob, body));
                    if (p[4] === "retry" && p.length === 5) return json(res, 200, applyRetry(writableDb, actionJob, body));
                    if (p[4] === "render-qa" && p[5] === "rework" && p.length === 6) return json(res, 200, applyRenderQaRework(writableDb, actionJob, body));
                    return error(res, 404, "not_found", "Route not found");
                } catch (e) { return error(res, 409, "action_rejected", e instanceof Error ? e.message : "Action rejected"); }
            }
            if (p.length === 2 && p[1] === "health") return json(res, 200, { ok: true, mode: "read-only", buildId: OPERATOR_API_BUILD_ID, capabilities: OPERATOR_API_REQUIRED_CAPABILITIES, shutdown: "current-user-pipe-ready" });
            if (p.length === 2 && p[1] === "autonomous-production" && method === "GET") {
                if (!sessionFromRequest(authStore, req)) return error(res,401,"session_expired","An authenticated operator session is required");
                if (!hasAutonomousProductionSchema(db)) return json(res,200,{schemaReady:false,config:null,policy:{status:"UNAVAILABLE",policy:null},runs:[],audit:[],modes:{standaloneShort:"available_after_migration",longFormDocumentary:"blocked_generation_pipeline_unsupported",repurposedShort:"blocked_generation_pipeline_unsupported"},providerPublicationEnabled:false});
                const config=getAutonomousProductionConfig(db);const progressionSchemaReady=hasAutonomousEditorialProgressionSchema(db);const editorialRuntime=progressionSchemaReady?db.prepare("SELECT enabled,policy_id,policy_version,activated_at FROM autonomous_editorial_runtime WHERE id='local'").get():null;const sourceRuntime=getAutonomousResearchSourceRuntimeState(db);const activeSource=getActiveAutonomousResearchSourcePolicy(db);const researchSourceRuntime={schemaReady:sourceRuntime.schemaReady,enabled:Boolean(activeSource),policyId:activeSource?.policyId??null,policyVersion:activeSource?.policyVersion??null,definitionSha256:activeSource?.policySha256??null,activatedAt:activeSource?sourceRuntime.activatedAt:null,source:sourceRuntime.source};const machineEditorialStages={topic:isAutonomousEditorialStageActivated(db,"topic_approval"),script:isAutonomousEditorialStageActivated(db,"script_approval")};const machineEditorialEnabled=machineEditorialStages.topic||machineEditorialStages.script;const now=Date.now();let pidExists=false;if(config?.workerPid){try{process.kill(config.workerPid,0);pidExists=true}catch(error){pidExists=Boolean(error&&typeof error==="object"&&"code"in error&&(error as NodeJS.ErrnoException).code==="EPERM")}}const leaseFresh=Boolean(config?.workerId&&config.leaseExpiresAt&&Date.parse(config.leaseExpiresAt)>now);const workerRunning=Boolean(leaseFresh&&pidExists);const workerStale=Boolean(config?.workerId&&(!leaseFresh||!pidExists));
                const runs=listAutonomousProductionRuns(db,60).map(run=>{const raw=run.candidateId?db.prepare("SELECT topic,status,score,confidence,approved,evaluation_json FROM topic_candidates WHERE id=?").get(run.candidateId) as any:null;let evaluation=null;try{evaluation=raw?.evaluation_json?JSON.parse(raw.evaluation_json):null}catch{/* malformed historical evaluation is displayed as unavailable */}const candidate=raw?{topic:raw.topic,status:raw.status,score:raw.score,confidence:raw.confidence,approved:raw.approved===1,evaluation}:null;const candidateHistory=run.batchId?listTopicCandidatesByBatch(db,run.batchId).map(item=>({topic:item.topic,status:item.status,score:item.score,confidence:item.confidence,approved:item.approved,duplicateKind:item.duplicateKind,evaluation:(()=>{try{return item.evaluationJson?JSON.parse(item.evaluationJson):null}catch{return null}})()})):[];const job=run.jobId?db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(run.jobId) as any:null;return{...run,candidate, candidateHistory,job};});
                const due=config?.enabled&&!config.emergencyPaused?(()=>{const parts=new Intl.DateTimeFormat("en-CA",{timeZone:config.timezone,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());const v=Object.fromEntries(parts.filter(x=>x.type!=="literal").map(x=>[x.type,x.value]));return localScheduleToUtc(`${v.year}-${v.month}-${v.day}T${config.scheduleLocalTime}`,config.timezone)})():null;
                return json(res,200,{schemaReady:true,editorialProgressionSchemaReady:progressionSchemaReady,editorialRuntime,editorialGovernance:progressionSchemaReady?getAutonomousEditorialGovernance(db):null,machineEditorialEnabled,machineEditorialStages,runtimeEnabled:machineEditorialEnabled,researchSourceRuntime,config,policy:getAutonomousEditorialPolicy(db),runs,audit:listAutonomousProductionAudit(db,100),worker:{running:workerRunning,stale:workerStale,workerId:config?.workerId??null,pid:config?.workerPid??null,lastHeartbeatAt:config?.lastHeartbeatAt??null,lastPollAt:config?.lastPollAt??null,leaseExpiresAt:config?.leaseExpiresAt??null},nextRunUtc:due,capabilities:{standaloneShort:{supported:true},longFormDocumentary:{supported:false,reason:"long_form_duration_and_landscape_render_pipeline_unavailable"},repurposedShort:{supported:false,reason:"parent_video_clipping_pipeline_unavailable"}},automaticEditorialApprovalEnabled:machineEditorialEnabled,providerPublicationEnabled:false});
            }
            if (p[1] === "autonomous-production" && p[2] === "runs" && p[3] && p[4] === "candidate" && method === "GET") {
                if (!sessionFromRequest(authStore,req)) return error(res,401,"session_expired","An authenticated operator session is required");
                if (!hasAutonomousProductionSchema(db)) return error(res,503,"autonomous_production_schema_unavailable","The audited autonomous-production schema migration is required");
                const run=db.prepare("SELECT batch_id FROM autonomous_production_runs WHERE id=?").get(p[3]) as {batch_id:string|null}|undefined;if(!run)return error(res,404,"autonomous_run_not_found","Production run was not found");
                return json(res,200,{candidates:run.batch_id?listTopicCandidatesByBatch(db,run.batch_id):[]});
            }
            if (p.length === 2 && p[1] === "publishing-live-pilot-readiness") { if(!sessionFromRequest(authStore,req))return error(res,401,"session_expired","An authenticated operator session is required to inspect live-pilot readiness");if(!hasPublishingSchema(db)||!hasPublishingQueueSchema(db))return json(res,200,{readOnly:true,pilotReady:false,blockers:["publishing_schema_unavailable"],providerCalls:0});return json(res,200,getPublishingLivePilotReadiness(db)); }
            if (p.length === 2 && p[1] === "jobs") return json(res, 200, q.listJobs(db));
            if (p[1] === "artifacts" && p.length === 4 && p[3] === "content") return sendArtifactContent(req, res, db, p[2]!);
            if (p[1] !== "jobs" || !p[2]) return error(res, 404, "not_found", "Route not found");
            const id = p[2];
            const job = q.jobDetail(db, id);
            if (!job) return error(res, 404, "job_not_found", "Job not found");
            if (p.length === 3) return json(res, 200, job);
            if (p[3] === "publishing" && p.length === 4) {
                if (!sessionFromRequest(authStore,req)) return error(res,401,"session_expired","An authenticated operator session is required to inspect publishing state");
                if (!hasPublishingSchema(db)) return json(res,200,{schemaReady:false,accounts:[],deliveries:[],metadata:[],deliveryReadiness:[],publicPublicationEnabled:false});
                const queueReady=hasPublishingQueueSchema(db),jobContentType=(db.prepare("SELECT content_type FROM jobs WHERE id=?").get(id) as {content_type:string}|undefined)?.content_type;const queue=queueReady?listPublishingQueue(db,id).map(item=>({...item,releaseIntent:item.reelLifecycleState&&item.reelLifecycleState!=="LEGACY_STAGED"?getFacebookNewReelAuthorization(db,item.id):getQueueBoundReleaseIntent(db,item.id)})):[];const accounts=listPublishingAccounts(db);const accountStatus=(platform:"youtube"|"facebook")=>{const account=accounts.find(item=>item.platform===platform&&item.status==="connected");if(!account)return {connected:false,accountId:null,remoteAccountId:null,displayName:null,tokenHealth:"not_connected",reauthorizationRequired:false,lastVerifiedAt:null};const audit=db.prepare("SELECT payload_json,created_at FROM publishing_audit_events WHERE account_id=? AND event_type='publishing_account_readiness_checked' ORDER BY created_at DESC,rowid DESC LIMIT 1").get(account.id) as {payload_json:string;created_at:string}|undefined;let ok=false;try{ok=Boolean(audit&&JSON.parse(audit.payload_json).ok===true);}catch{}return {connected:true,accountId:account.id,remoteAccountId:account.remoteAccountId,displayName:account.displayName,tokenHealth:account.tokenExpiresAt&&Date.parse(account.tokenExpiresAt)<=Date.now()?"expired":"stored",reauthorizationRequired:platform==="youtube"&&!account.tokenExpiresAt,lastVerifiedAt:ok?audit?.created_at??null:null};};return json(res,200,{schemaReady:true,queueReady,facebookNewReelSchemaReady:hasFacebookNewReelQueueSchema(db),facebookNewReelDeliverySchemaReady:hasFacebookNewReelDeliverySchema(db),jobContentType,accounts,credentialManagement:{googleAppConfigured:Boolean(process.env.GOOGLE_OAUTH_CLIENT_ID&&process.env.GOOGLE_OAUTH_CLIENT_SECRET),metaAppConfigured:Boolean(process.env.META_APP_ID&&process.env.META_APP_SECRET),youtube:{...accountStatus("youtube"),expectedChannelId:"UCgzDYUVyZWW79Hui8lByRvw",automaticRefreshConfigured:Boolean(process.env.GOOGLE_OAUTH_CLIENT_ID&&process.env.GOOGLE_OAUTH_CLIENT_SECRET)},facebook:accountStatus("facebook")},deliveries:listPublishingDeliveries(db,id),queueMediaEligibility:getPublishingQueueMediaEligibility(db,id),metadata:listPublishingMetadata(db,id),deliveryReadiness:getPublishingDeliveryReadiness(db,id),publicReleaseReadiness:getPublicReleaseReadiness(db,id),providerExecutors:{youtube:{implemented:true,liveEnabled:false},facebookReels:{implemented:true,liveEnabled:false},facebookLongForm:{capability:"BLOCKED",reason:"facebook_page_video_contract_unverified"}},queue,queueEvents:queueReady?listPublishingQueueEvents(db,id):[],scheduler:queueReady?db.prepare("SELECT mode,scheduler_enabled,public_execution_enabled,timezone,minimum_spacing_minutes,series_delay_minutes,daily_limit FROM publishing_scheduler_config WHERE id='local'").get():null,schedulerWorker:queueReady?getSchedulerWorkerStatus(db):{schemaReady:false,running:false,stale:false,providerExecution:"DISABLED"},publicPublicationEnabled:false,livePilotReadiness:getPublishingLivePilotReadiness(db)});
            }
            if (p[3] === "publishing" && p[4] === "metadata-suggestion" && p.length === 5) {
                if (!sessionFromRequest(authStore,req)) return error(res,401,"session_expired","An authenticated operator session is required to inspect publishing metadata");
                if (!hasPublishingSchema(db)) return error(res,503,"publishing_schema_unavailable","Publishing schema is required");
                try{return json(res,200,suggestPublishingMetadata(db,id,url.searchParams.get("artifactId")??"",url.searchParams.get("platform")));}
                catch(e){return error(res,409,"publishing_metadata_suggestion_unavailable",e instanceof Error?e.message:"Metadata suggestion unavailable");}
            }
            if (p[3] === "executions" && p.length === 4) return json(res, 200, listExecutions(db, id));
            if (p[3] === "orchestrations" && p.length === 4) return json(res, 200, orchestrationManager.list(id));
            if (p[3] === "execution-preflight" && p.length === 4) {
                const stage=url.searchParams.get("stage"), stageRunId=url.searchParams.get("stageRunId");
                if (!stage || !stageRunId) return error(res,400,"invalid_preflight_request","Stage and stageRunId are required");
                return json(res,200,await executionManager.preflight(id,stage,stageRunId));
            }
            if (p[3] === "manual-script-context" && p.length === 4) return json(res,200,getManualScriptSubmissionContext(db,id));
            if (p[3] === "research-claim-reviews" && p.length === 4) {
                const session=sessionFromRequest(authStore,req);if (!session) return error(res,401,"session_expired","An authenticated operator session is required to inspect claim review evidence");
                return json(res,200,q.researchClaimReviews(db,id,{isAdmin:session.role==="admin",inspectWorkers:inspectResearchWorkers}));
            }
            if (p[3] === "research-discovery-recovery" && p.length === 4) {
                if (!sessionFromRequest(authStore, req)) return error(res,401,"session_expired","An authenticated operator session is required to inspect discovery recovery status");
                return json(res,200,q.researchDiscoveryRecovery(db,id));
            }
            if (p[3] === "asset-planning-recovery" && p.length === 4) {
                const session = sessionFromRequest(authStore, req);
                if (!session) return error(res,401,"session_expired","An authenticated operator session is required to inspect asset-planning recovery status");
                const stageRunId = url.searchParams.get("stageRunId");
                if (!stageRunId) return error(res,400,"invalid_recovery_request","stageRunId is required");
                return json(res,200,q.assetPlanningRecovery(db,id,stageRunId,inspectPlanningWorkers));
            }
            if (p[3] === "research-execution-recovery" && p.length === 4) {
                const session = sessionFromRequest(authStore, req);
                if (!session) return error(res,401,"session_expired","An authenticated operator session is required to inspect failed Research execution recovery status");
                if (session.role !== "admin") return error(res,403,"administrator_required","An authenticated administrator is required");
                const stageRunId=url.searchParams.get("stageRunId"),executionId=url.searchParams.get("executionId");
                if (!stageRunId||!executionId) return error(res,400,"invalid_recovery_request","stageRunId and executionId are required");
                return json(res,200,inspectFailedResearchExecutionRecovery(db,{jobId:id,stageRunId,executionId,inspectWorkers:inspectResearchWorkers}));
            }
            const map: Record<string, (db: Database.Database, id: string) => unknown> = { stages: q.stages, approvals: q.approvals, events: q.events, artifacts: q.artifacts, "render-history": q.renderHistory, "render-qa-history": q.renderQaHistory, "script-diagnostics": q.scriptDiagnostics, "final-render": q.resolveFinalRenderForJob };
            const fn = map[p[3]!];
            if (!fn || p.length !== 4) return error(res, 404, "not_found", "Route not found");
            return json(res, 200, fn(db, id));
        } catch (e) { console.error(e); return error(res, 500, "internal_error", "The operator API could not complete the request"); }
    });
}

if (process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js")) {
    const host = process.env.OPERATOR_HOST ?? "127.0.0.1";
    const port = Number(process.env.OPERATOR_PORT ?? 4310);
    const callbackTls = loadFacebookCallbackTlsConfig();
    const db = openOperatorReadOnlyDatabase();
    const actionsEnabled = actionsEnabledFromEnv();
    const executionEnabled = executionEnabledFromEnv();
    const orchestrationEnabled = orchestrationEnabledFromEnv();
    if (!loopbackHost(host)) throw new Error("Password-authenticated Operator must bind to a loopback host");
    const writable = actionsEnabled ? openDatabase() : undefined;
    if (writable && actionsEnabled && !hasOperatorAuthSchema(writable)) { writable.close(); db.close(); throw new Error("Operator authentication schema is not installed. Run pnpm operator:auth:bootstrap locally first."); }
    if (writable && executionEnabled && !hasOperatorExecutionSchema(writable)) {
        writable.close();
        db.close();
        throw new Error("Operator execution schema is not installed. Run pnpm run operator:execution:migrate explicitly first.");
    }
    if (writable && executionEnabled && orchestrationEnabled && !hasOperatorOrchestrationSchema(writable)) {
        writable.close(); db.close();
        throw new Error("Operator orchestration schema is not installed. Run pnpm run operator:execution:migrate explicitly first.");
    }
    if (writable && executionEnabled) recoverInterruptedExecutions(writable);
    const authOnlyDb = !writable && hasOperatorAuthSchema(db) ? openOperatorAuthDatabase() : undefined;
    const authDbForServer = writable ?? authOnlyDb;
    const server = createOperatorServer(db, { actionsEnabled, executionEnabled, orchestrationEnabled, expectedHost: `${host}:${port}`, ...(writable ? { writableDb: writable } : {}), ...(authDbForServer ? { authDb: authDbForServer } : {}) });
    if(writable&&executionEnabled&&orchestrationEnabled) new OrchestrationManager(writable,new StageExecutionManager(writable)).recoverAfterRestart();
    let metaCallbackServer: https.Server | undefined;
    let databaseClosed = false;
    const closeDatabase = () => { if (databaseClosed) return; databaseClosed = true; db.close(); writable?.close(); authOnlyDb?.close(); };
    const controlScript = path.resolve(process.cwd(), "scripts", "operator-api-control.ps1");
    if (process.platform !== "win32") throw new Error("current_user_api_shutdown_pipe_requires_windows");
    const control = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", controlScript, "-Mode", "Server", "-Port", String(port)], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let pipeReady = false;
    let listenerStarted = false;
    let stopping = false;
    let shutdownTimer: NodeJS.Timeout | undefined;
    const shutdown = () => {
        if (stopping) return;
        stopping = true;
        console.log(JSON.stringify({ event: "operator_api_shutdown_started", pid: process.pid, boundedWaitMs: 25000 }));
        let pending = 1 + (metaCallbackServer?.listening ? 1 : 0);
        let finalized = false;
        const finishOne = () => {
            if (--pending !== 0 || finalized) return;
            finalized = true;
            if (shutdownTimer) clearTimeout(shutdownTimer);
            closeDatabase();
            console.log(JSON.stringify({ event: "operator_api_shutdown_complete", pid: process.pid }));
            if (control.stdin.writable) control.stdin.write("STOPPED\n");
            setTimeout(() => process.exit(0), 25).unref();
        };
        shutdownTimer = setTimeout(() => {
            console.error(JSON.stringify({ event: "operator_api_shutdown_drain_timeout", pid: process.pid }));
            server.closeAllConnections();
            metaCallbackServer?.closeAllConnections();
        }, 25000);
        if (server.listening) { server.close(finishOne); server.closeIdleConnections(); }
        else finishOne();
        if (metaCallbackServer?.listening) { metaCallbackServer.close(finishOne); metaCallbackServer.closeIdleConnections(); }
    };
    const startApiListener = () => {
        if (listenerStarted) return;
        listenerStarted = true;
        server.listen(port, host, () => {
            console.log(`Operator API: http://${host}:${port}`);
            console.log(JSON.stringify({ event: "operator_api_runtime", pid: process.pid, buildId: OPERATOR_API_BUILD_ID, autonomousProductionRoute: true }));
            if (!callbackTls) return;
            metaCallbackServer = createFacebookOAuthCallbackProxy({ cert: callbackTls.cert, key: callbackTls.key, port: callbackTls.port, upstreamPort: port });
            metaCallbackServer.once("error", () => {
                console.error("Meta HTTPS OAuth callback listener failed; stopping Operator API safely");
                shutdown();
            });
            metaCallbackServer.listen(callbackTls.port, "localhost", () => console.log(`Meta HTTPS OAuth callback: https://localhost:${callbackTls.port}/api/publishing/oauth/facebook/callback`));
        });
    };
    control.stdout.setEncoding("utf8");
    let controlOutput = "";
    control.stdout.on("data", (chunk: string) => {
        controlOutput += chunk;
        const lines = controlOutput.split(/\r?\n/u); controlOutput = lines.pop() ?? "";
        for (const line of lines) {
            if (line === "READY") { pipeReady = true; console.log(JSON.stringify({ event: "operator_api_shutdown_pipe_ready", pid: process.pid })); startApiListener(); }
            else if (line === "STOP_REQUEST") shutdown();
        }
    });
    control.once("error", () => { console.error("operator_api_shutdown_pipe_failed"); process.exitCode = 1; });
    control.once("exit", code => {
        if (!stopping) {
            console.error(JSON.stringify({ event: "operator_api_shutdown_pipe_exited_unexpectedly", code }));
            shutdown();
        }
    });
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    setTimeout(() => {
        if (pipeReady || listenerStarted) return;
        console.error("Operator API shutdown pipe did not become ready; listener was not opened");
        closeDatabase(); control.kill(); process.exitCode = 1;
    }, 8000).unref();
}
