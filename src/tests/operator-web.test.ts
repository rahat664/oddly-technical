import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import { contentUrl, type FinalRender, type Job, type RenderAttempt } from "../operator/web/api.js";
import { acceptedRenderAttempt, currentActionStageRun, filterJobs, groupArtifacts } from "../operator/web/lib.js";
import { selectReviewedRevision } from "../operator/web/publishing-metadata-selection.js";
import { formatMadeForKidsDecision, formatSyntheticMediaDecision } from "../operator/web/publishing-metadata-display.js";
import { youtubeDisclosureRepairBlockers } from "../operator/web/youtube-disclosure-repair-readiness.js";
import { YoutubeDisclosureRepairControl } from "../operator/web/YoutubeDisclosureRepairControl.js";
import { YoutubeRepairReconciliationControl } from "../operator/web/YoutubeRepairReconciliationControl.js";
import { PublishingQueuePanel, type PublishingQueuePanelData } from "../operator/web/PublishingQueuePanel.js";

test("operator web filtering is deterministic and read-only",()=>{
  const jobs=[{id:"1",brandId:"oddly",contentType:"short",topic:"QR damage",status:"completed",currentStage:null,createdAt:"",updatedAt:""},{id:"2",brandId:"other",contentType:"short",topic:"NFC",status:"running",currentStage:"research",createdAt:"",updatedAt:""}] satisfies Job[];
  assert.deepEqual(filterJobs(jobs,"qr"),[jobs[0]]);
  assert.deepEqual(filterJobs(jobs,""),jobs);
});
test("authenticated Operator exposes the Publishing navigation route without bypassing action gates",()=>{
 const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8"),panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
 assert.match(app,/navigate\("\/publishing"\)/u);assert.match(app,/function PublishingPage/u);assert.match(app,/PublishingPanel|#publishing/u);assert.match(panel,/Connect|Reconnect/u);assert.match(panel,/Verify/u);assert.match(panel,/actionsEnabled/u);
});
test("publishing queue panel exposes worker health, safe lifecycle, and provider-disabled state",()=>{
 const data:PublishingQueuePanelData={schemaReady:true,queueReady:true,jobContentType:"short",scheduler:{mode:"DRY_RUN",scheduler_enabled:0,public_execution_enabled:0,timezone:"Asia/Dhaka",minimum_spacing_minutes:90,series_delay_minutes:90,daily_limit:2},schedulerWorker:{schemaReady:true,running:false,stale:false,workerId:null,processId:null,leaseExpiresAt:null,heartbeatAt:"2026-10-29T00:00:00.000Z",lastPollAt:"2026-10-29T00:00:00.000Z",lastCycleAt:"2026-10-29T00:00:00.000Z",lastCycleResult:{claimed:0,simulated:0,blocked:0,skipped:0,recovered:0,warnings:[]},providerExecution:"DISABLED",queueCounts:{scheduled:0,awaiting_authorization:1},dueCount:0,blockedCount:0,nextScheduled:null,latestDryRun:null,expiredLeaseCount:0,lastErrorCode:"scheduler_launcher_mode_must_be_dry_run"},queueEvents:[{id:"event-fixture",queueItemId:"queue-fixture",eventType:"publishing_queue_item_created",payload:{providerWriteStarted:false},createdAt:"2026-10-29T00:00:00.000Z",actorOperatorId:"operator-fixture"}],deliveries:[{id:"delivery-fixture",platform:"youtube",status:"staged",visibility:"private",sourceSha256:"a".repeat(64),remoteVideoId:"remote-fixture"}],queueMediaEligibility:[{deliveryId:"delivery-fixture",platform:"youtube",eligible:true,kind:"staged_release",reason:null}],queue:[{id:"queue-fixture",jobId:"job-fixture",deliveryId:"delivery-fixture",platform:"youtube",accountId:"account-fixture",destinationId:"channel-fixture",contentMode:"standalone_short",sourceArtifactId:"artifact-fixture",sourceSha256:"a".repeat(64),metadataRevisionId:"metadata-fixture",parentDeliveryId:null,parentRemoteVideoId:null,scheduledAt:"2026-10-30T06:00:00.000Z",scheduleTimezone:"Asia/Dhaka",sequenceNumber:1,state:"awaiting_authorization",leaseExpiresAt:null,remoteVideoId:"remote-fixture",publicationUrl:null,lastErrorCode:null}]};const html=renderToStaticMarkup(React.createElement(PublishingQueuePanel,{jobId:"job-fixture",actionsEnabled:true,initialData:data}));for(const text of ["Publishing Queue","DRY_RUN","Database scheduler disabled","public execution disabled","Worker: stopped","Process: not held","Lease owner:","Heartbeat:","Provider execution policy","YouTube release readiness","Facebook Reel readiness","Facebook long-form blocker","Provider verification requirements","Latest cycle:","Latest worker diagnostic: scheduler_launcher_mode_must_be_dry_run","Artifact SHA-256","Add to authorization queue","Cancel before dispatch","Reschedule (requires authorization again)","remote-fixture","awaiting_authorization","Audit: publishing_queue_item_created","providerWriteStarted","Public execution remains disabled"])assert.ok(html.includes(text),`queue UI missing ${text}`);
 const css=fs.readFileSync(path.resolve("src/operator/web/styles.css"),"utf8");assert.match(css,/@media\(max-width:600px\).*publishing-queue-actions/s);
});
test("queue eligibility UI displays only server-approved media and explains finished Draft exclusion",()=>{
 const data:PublishingQueuePanelData={schemaReady:true,queueReady:true,facebookNewReelSchemaReady:true,deliveries:[{id:"local-reel",platform:"facebook",status:"prepared",visibility:"draft",sourceSha256:"c".repeat(64),remoteVideoId:null},{id:"finished-draft",platform:"facebook",status:"staged",visibility:"draft",sourceSha256:"d".repeat(64),remoteVideoId:"3609210715913895"}],queueMediaEligibility:[{deliveryId:"local-reel",platform:"facebook",eligible:true,kind:"new_facebook_reel",reason:null},{deliveryId:"finished-draft",platform:"facebook",eligible:false,kind:null,reason:"facebook_existing_draft_public_transition_unsupported"}]};
 const html=renderToStaticMarkup(React.createElement(PublishingQueuePanel,{jobId:"eligibility-fixture",actionsEnabled:true,initialData:data}));assert.ok(html.includes("LOCAL READY"));assert.ok(html.includes("Add to authorization queue"));assert.ok(html.includes("finished-draft"));assert.ok(html.includes("facebook_existing_draft_public_transition_unsupported"));assert.equal((html.match(/Add to authorization queue/g)??[]).length,1);
});
test("live-pilot readiness UI exposes scopes, QA, authorization, runtime gates, worker, and provider blockers",()=>{
 const data:PublishingQueuePanelData={schemaReady:true,queueReady:true,livePilotReadiness:{pilotReady:false,eligibleMediaCount:0,blockers:["no_eligible_new_media","runtime_gate_missing:providerExecutionEnabled"],runtimeGates:{actionsEnabled:true,operatorExecutionEnabled:true,providerExecutionEnabled:false,publicEnvironmentGate:false,databaseSchedulerEnabled:false,databaseReviewRequired:false,databasePublicExecutionEnabled:false,workerRunning:false},providerCapability:{youtube:"implemented_requires_force_ssl_scope_and_positive_public_readback",facebookReels:"implemented_new_reel_initial_public_finish_and_positive_status_readback",facebookLongForm:{state:"BLOCKED",reason:"facebook_page_video_contract_unverified"}},accounts:[{platform:"youtube",displayName:"Oddly Technical",destinationId:"channel-id",status:"connected",requiredScopes:["youtube.force-ssl"],requiredScopesPresent:true,createContentTaskPresent:true},{platform:"facebook",displayName:"Oddly Technical",destinationId:"page-id",status:"connected",requiredScopes:["pages_manage_posts"],requiredScopesPresent:true,createContentTaskPresent:true}],artifactAndMetadataQa:{evaluated:true,eligibleCount:0,blockedCount:1,perItemDispatchRechecksArtifactHashProductionApprovalMetadataAndDestination:true},releaseAuthorization:{activeExactApprovedQueueItemCount:0,queueItemCount:0},scheduler:{mode:"DRY_RUN",enabled:false,publicExecutionEnabled:false,workerRunning:false,workerStale:false}}};
 const html=renderToStaticMarkup(React.createElement(PublishingQueuePanel,{jobId:"readiness-fixture",actionsEnabled:true,initialData:data}));for(const text of ["Read-only live pilot readiness","youtube.force-ssl","pages_manage_posts","Artifact and metadata QA","Per-item release authorization","Scheduler and worker","stopped","runtime_gate_missing:providerExecutionEnabled","facebook_page_video_contract_unverified"])assert.ok(html.includes(text),`readiness UI missing ${text}`);assert.ok(html.includes("Not ready; no publication was attempted."));
});
test("publishing queue renders exact per-item release approval and sanitized blockers",()=>{
 const base:PublishingQueuePanelData={schemaReady:true,queueReady:true,publicReleaseReadiness:[{deliveryId:"delivery-one",platform:"youtube",authorizationRequestable:false,intent:null,reasons:["youtube_synthetic_media_api_disclosure_unverified"]}],queue:[{id:"queue-one",jobId:"job-one",deliveryId:"delivery-one",platform:"youtube",accountId:"account-one",destinationId:"channel-one",contentMode:"standalone_short",sourceArtifactId:"artifact-one",sourceSha256:"b".repeat(64),metadataRevisionId:"metadata-one",parentDeliveryId:null,parentRemoteVideoId:null,scheduledAt:"2026-10-30T06:00:00.000Z",scheduleTimezone:"Asia/Dhaka",sequenceNumber:1,state:"awaiting_authorization",leaseExpiresAt:null,remoteVideoId:"video-one",publicationUrl:null,lastErrorCode:null,releaseIntent:null}]};
 const html=renderToStaticMarkup(React.createElement(PublishingQueuePanel,{jobId:"job-one",actionsEnabled:true,initialData:base}));assert.ok(html.includes("Release authorization: NOT REQUESTED"));assert.ok(html.includes("youtube_synthetic_media_api_disclosure_unverified"));assert.ok(html.includes("Provider execution: DISABLED"));assert.ok(!html.includes("Approve exact PUBLIC release"));
 const approved={...base,publicReleaseReadiness:[{...base.publicReleaseReadiness![0]!,authorizationRequestable:true,reasons:[]}],queue:[{...base.queue![0]!,state:"scheduled",releaseIntent:{id:"intent-one",state:"pending",expiresAt:"2026-10-29T12:15:00.000Z",queueItemId:"queue-one",exactBinding:true,requestedBy:"operator-one"}}]};const pending=renderToStaticMarkup(React.createElement(PublishingQueuePanel,{jobId:"job-one",actionsEnabled:true,initialData:approved}));assert.ok(pending.includes("Approve exact PUBLIC release"));assert.ok(pending.includes("Intent intent-one"));assert.ok(pending.includes("Authorization and approval do not call a provider"));
});
test("new Facebook Reel queue renders the pre-start Page binding and null remote ID without claiming publication",()=>{
 const data:PublishingQueuePanelData={schemaReady:true,queueReady:true,facebookNewReelSchemaReady:true,jobContentType:"short",deliveries:[{id:"local-delivery",platform:"facebook",status:"prepared",visibility:"draft",sourceSha256:"c".repeat(64),remoteVideoId:null}],queue:[{id:"local-queue",jobId:"job-local",deliveryId:"local-delivery",platform:"facebook",accountId:"facebook-account",destinationId:"exact-page-id",contentMode:"standalone_short",sourceArtifactId:"approved-artifact",sourceSha256:"c".repeat(64),metadataRevisionId:"reviewed-metadata",parentDeliveryId:null,parentRemoteVideoId:null,scheduledAt:"2026-10-31T06:00:00.000Z",scheduleTimezone:"Asia/Dhaka",sequenceNumber:1,state:"awaiting_authorization",leaseExpiresAt:null,remoteVideoId:null,publicationUrl:null,lastErrorCode:null,reelLifecycleState:"LOCAL_READY",releaseIntent:{id:"prestart-intent",state:"pending",expiresAt:"2026-10-31T06:15:00.000Z",queueItemId:"local-queue",exactBinding:true,requestedBy:"operator-one"}}]};
 const html=renderToStaticMarkup(React.createElement(PublishingQueuePanel,{jobId:"job-local",actionsEnabled:true,initialData:data}));for(const text of ["New Reel lifecycle: LOCAL_READY","Exact Page: exact-page-id","media not created","Artifact SHA-256","reviewed-metadata","Release authorization: PENDING","Reviewed metadata reviewed-metadata","Provider execution: DISABLED"])assert.ok(html.includes(text),`new-Reel UI missing ${text}`);assert.ok(!html.includes("Published and verified"));
});
test("accepted render selection follows API lineage, never latest position",()=>{
  const attempts=[{stageRunId:"old",attempt:1},{stageRunId:"accepted",attempt:3}] as RenderAttempt[];
  const final={resolved:true,renderStageRunId:"accepted",renderAttempt:3} as FinalRender;
  assert.equal(acceptedRenderAttempt(attempts,final)?.stageRunId,"accepted");
  assert.equal(acceptedRenderAttempt(attempts,{resolved:false,reason:"missing"}),null);
});
test("retry UI selects the latest failed attempt by the same order as the backend contract",()=>{
  const stages=[
    {rowid:10,id:"attempt-1",stage:"asset_planning",attempt:1,status:"failed"},
    {rowid:20,id:"attempt-2",stage:"asset_planning",attempt:2,status:"failed"},
  ] as any[];
  const target=currentActionStageRun(stages,"failed","asset_planning");
  assert.equal(target?.id,"attempt-2");
  assert.equal(target?.attempt,2);
  assert.notEqual(target?.id,"attempt-1");
  assert.equal(currentActionStageRun([...stages].reverse(),"failed","asset_planning")?.id,"attempt-2");
  assert.equal(currentActionStageRun(stages,"running","asset_planning"),null);
});
test("publishing connection status renders Page task only for Facebook and presents safe action errors",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  assert.match(panel,/account\.platform==="facebook"&&typeof result\.requiredPageTaskPresent==="boolean"/);
  assert.match(panel,/message\.includes\("facebook_user_access_token_missing_reconnect_required"\)/);
  assert.match(panel,/<p role="alert" className="action-error">\{error\}<\/p>/);
  assert.match(panel,/Reauthorize Facebook/);
  assert.match(panel,/Authorization in progress/);
  assert.match(panel,/Successfully reauthorized/);
  assert.match(panel,/Live verification passed/);
  assert.match(panel,/Authorization failed at /);
  assert.match(panel,/facebookReauthorizationGuidance/);
  assert.match(panel,/Meta rejected a Graph API request/);
  assert.match(panel,/accounts\/\$\{encodeURIComponent\(account\.id\)\}\/reauthorize/);
});
test("reviewed publishing metadata selection is platform-specific and rejects superseded revisions",()=>{
  const rows=[
    {id:"yt-reviewed",platform:"youtube",status:"reviewed",sourceArtifactId:"render-a"},
    {id:"fb-reviewed",platform:"facebook",status:"reviewed",sourceArtifactId:"render-b"},
    {id:"yt-old",platform:"youtube",status:"superseded",sourceArtifactId:"render-old"},
  ] as const;
  const empty={youtube:null,facebook:null};
  const yt=selectReviewedRevision([...rows],"yt-reviewed",empty);
  assert.deepEqual(yt,{platform:"youtube",revisionId:"yt-reviewed",sourceArtifactId:"render-a",byPlatform:{youtube:"yt-reviewed",facebook:null}});
  const fb=selectReviewedRevision([...rows],"fb-reviewed",yt.byPlatform);
  assert.deepEqual(fb.byPlatform,{youtube:"yt-reviewed",facebook:"fb-reviewed"});
  assert.throws(()=>selectReviewedRevision([...rows],"yt-old",fb.byPlatform),/metadata_revision_not_reviewed/);
  assert.throws(()=>selectReviewedRevision([...rows],"missing",fb.byPlatform),/metadata_revision_not_found/);
});
test("reviewed metadata selection opens and previews the selected revision without creating a delivery",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  const handlerStart=panel.indexOf("const selectMetadata=");
  const handlerEnd=panel.indexOf("const changePlatform=",handlerStart);
  const handler=panel.slice(handlerStart,handlerEnd);
  assert.ok(handlerStart>=0&&handlerEnd>handlerStart);
  assert.match(panel,/onClick=\{\(\)=>selectMetadata\(m\)\}/);
  assert.match(panel,/aria-pressed=\{selectedReviewedIds\[m\.platform\]===m\.id\}/);
  assert.match(panel,/setMetadataEditorOpen\(true\)/);
  assert.match(panel,/aria-label="Selected reviewed metadata delivery preview"/);
  assert.match(panel,/This selection is local UI state\. It creates no delivery and starts no upload\./);
  assert.match(panel,/selectionFeedback&&<p className="publishing-selection-feedback" role="status">/);
  assert.doesNotMatch(handler,/postApi|publishing\/deliveries|stage\(/);
});
test("delivery preview distinguishes explicit synthetic-media and audience decisions from unknown values",()=>{
  assert.equal(formatSyntheticMediaDecision("disclose"),"Yes — disclosure required");
  assert.equal(formatSyntheticMediaDecision("not_applicable"),"No — not applicable");
  assert.equal(formatSyntheticMediaDecision("review_required"),"Undecided — review required");
  assert.equal(formatSyntheticMediaDecision(null),"Unknown — delivery preparation blocked");
  assert.equal(formatMadeForKidsDecision(false),"No — not made for kids");
  assert.equal(formatMadeForKidsDecision(null),"Undecided — delivery preparation blocked");
  const core=fs.readFileSync(path.resolve("src/core/publishing.ts"),"utf8");
  assert.match(core,/SELECT id,source_artifact_id,platform,revision,title,description,tags_json,language,category_id,audience_json,synthetic_media_decision/);
  assert.match(core,/meta\.synthetic_media_decision!=="not_applicable"&&meta\.synthetic_media_decision!=="disclose"/);
  assert.match(core,/audience\.madeForKids!==true&&audience\.madeForKids!==false/);
});
test("YouTube Studio disclosure UI records separate owner evidence without claiming API verification",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  const core=fs.readFileSync(path.resolve("src/core/publishing.ts"),"utf8");
  const server=fs.readFileSync(path.resolve("src/operator/api/server.ts"),"utf8");
  assert.match(panel,/Record owner-reported YouTube Studio disclosure/);
  assert.match(panel,/This is an authenticated operator attestation, not API verification/);
  assert.match(panel,/Confirm Studio AI use = Yes/);
  assert.match(panel,/studio-disclosure-attestation/);
  assert.match(core,/youtube_studio_disclosure_attested/);
  assert.match(core,/apiDisclosureState:"field_unobservable"/);
  assert.match(core,/reconciliationEligible:false/);
  assert.match(server,/attestYoutubeStudioDisclosure\(writableDb/);
});
test("YouTube completion panel separates media, Studio, and API disclosure states and keeps publication blocked",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  assert.match(panel,/Private media completion/);
  assert.match(panel,/PRIVATE_MEDIA_COMPLETION_VERIFIED/);
  assert.match(panel,/Upload: \{d\.mediaCompletionEvidence\.uploadStatus\}; processing:/);
  assert.match(panel,/Studio disclosure: \{d\.mediaCompletionEvidence\.studioAttestation\}; API disclosure:/);
  assert.match(panel,/Publication: BLOCKED/);
  assert.match(panel,/verify-private-media-completion/);
});
test("Facebook reauthorization callback exposes only the verified target and requires explicit selection",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  assert.match(app,/reauthorizationTarget:\{remoteAccountId:string;displayName:string\}\|null/);
  assert.match(app,/useGet<\{platform:"youtube"\|"facebook";mode:"connect"\|"reauthorize"\|"incremental_authorization";[^\n]*15000\)/);
  assert.match(app,/account\.remoteAccountId===target\.remoteAccountId&&account\.displayName===target\.displayName/);
  assert.match(app,/account\.scopes\.includes\("pages_show_list"\).*account\.scopes\.includes\("pages_read_engagement"\).*account\.scopes\.includes\("pages_manage_posts"\)/);
  assert.match(app,/selected===target\?\.remoteAccountId/);
  assert.doesNotMatch(app,/disabled=\{result\.data\?\.mode==="reauthorize"\}/);
  assert.match(app,/This Facebook authorization has expired/);
  assert.match(app,/provider did not return the exact connected destination with required authorization/);
  assert.ok(app.includes('Choose the connected ${data?.platform==="youtube"?"channel":"Page"} to confirm'));
});
test("artifact URLs are registered-ID content URLs and grouping preserves stage context",()=>{
  assert.equal(contentUrl("a/b"),"/api/artifacts/a%2Fb/content");
  assert.deepEqual(Object.keys(groupArtifacts([{id:"1",stage:"render"},{id:"2",stage:"render_qa"}] as any)),["render","render_qa"]);
});
test("packaging advisory is wired into the script diagnostics panel and shows missing-input status",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  const panel=fs.readFileSync(path.resolve("src/operator/web/PackagingPanel.tsx"),"utf8");
  assert.match(app,/import \{ PackagingPanel \} from "\.\/PackagingPanel\.js"/);
  assert.ok(app.includes("<PackagingPanel data={data.packaging}/>") );
  assert.match(panel,/Not evaluated: no proposed title or distinct thumbnail text is available/);
  assert.match(panel,/Scene overlay text is not treated as thumbnail copy/);
  assert.match(panel,/No engagement prediction is made/);
});
test("Operator UI requires a server session, displays the current actor, and offers logout",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  const api=fs.readFileSync(path.resolve("src/operator/web/api.ts"),"utf8");
  assert.match(app,/function JobPage\(/);
  assert.match(app,/getOperatorSession\(\)/);
  assert.match(app,/Sign in/);
  assert.match(app,/Signed in:/);
  assert.match(app,/Log out/);
  assert.match(app,/Your session expired/);
  assert.match(api,/X-CSRF-Token/);
  assert.match(api,/operator-session-expired/);
});
test("JobPage binds research-review administrator status to its destructured operator and has no free props reference",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  const start=app.indexOf("function JobPage(");
  const end=app.indexOf("\nfunction ProductionBrief",start);
  assert.ok(start>=0&&end>start,"JobPage source boundaries must be found");
  const jobPage=app.slice(start,end);
  assert.doesNotMatch(jobPage,/\bprops\b/u,"JobPage receives id, navigate and operator directly; no props binding exists");
  assert.match(jobPage,/isAdmin=\{operator\.role==="admin"\}/u);
  assert.match(jobPage,/<ResearchClaimReviewPanel/u);
});
test("publishing panel shows the connected YouTube identity and confirmed local-only disconnect",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  assert.match(panel,/Channel ID/);
  assert.match(panel,/Disconnect YouTube/);
  assert.match(panel,/Disconnect YouTube channel/);
  assert.match(panel,/account\.remoteAccountId/);
  assert.match(panel,/publishing\/accounts\/\$\{encodeURIComponent\(account\.id\)\}\/disconnect/);
  assert.match(panel,/if\(result\?\.disconnected\)refresh\(\)/);
  assert.match(panel,/does not revoke Oddly Technical's access in Google/);
  assert.match(panel,/Resolve or cancel those deliveries first/);
  assert.match(panel,/actionsEnabled/);
});
test("Facebook Page card offers an exact-identity confirmed disconnect and fresh connect after revocation",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  assert.match(panel,/Disconnect Facebook/);
  assert.match(panel,/Disconnect Facebook Page \\"\$\{account\.displayName\}\\" \(Page ID: \$\{account\.remoteAccountId\}\)/);
  assert.match(panel,/publishing\/accounts\/\$\{encodeURIComponent\(account\.id\)\}\/disconnect/);
  assert.match(panel,/invalidates pending reauthorization for this Page/);
  assert.match(panel,/Pending, active, failed, or ambiguous deliveries block the action/);
  assert.match(panel,/!a&&actionsEnabled&&<button className="button" disabled=\{busy\} onClick=\{\(\)=>void connect\(p\)\}>Connect \{p==="youtube"\?"YouTube":"Facebook Page"\}/);
  assert.match(panel,/Disconnect is blocked while pending, active, failed, or ambiguous deliveries depend on this Page/);
  assert.match(panel,/Reconcile existing upload \(no replacement upload\)/);
  assert.match(panel,/confirmedNoActiveWorker:true/);
  assert.match(panel,/Controlled first staging:/);
  assert.match(panel,/Unattended recovery:/);
});
test("Facebook ambiguous delivery exposes exact Reel status evidence without offering another upload",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  assert.match(panel,/Check existing Reel status \(read-only\)/);
  assert.match(panel,/inspect-facebook-status/);
  assert.match(panel,/A provider-side upload was attempted; this is not a prepared-only delivery/);
  assert.match(panel,/accepted transfer acknowledgements and the DRAFT finish response before status verification failed/);
  assert.match(panel,/Draft visibility:/);
  assert.match(panel,/URGENT: Provider reports published or scheduled visibility/);
  assert.match(panel,/d\.platform==="youtube"&&<button className="button reject"/);
  assert.match(panel,/This will not upload, transfer, finish, publish, or schedule media/);
});
test("publishing UI separates private-media classification from release eligibility and preserves Facebook draft evidence",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  assert.match(panel,/Record non-publishable private-media classification/);
  assert.match(panel,/PRIVATE_MEDIA_COMPLETE_DISCLOSURE_UNOBSERVABLE/);
  assert.match(panel,/Studio attestation and API disclosure are separate/);
  assert.match(panel,/Public release: BLOCKED/);
  assert.match(panel,/Stored DRAFT verification/);
  assert.match(panel,/classify-private-completion/);
  assert.match(panel,/Public publishing and unattended scheduling are disabled/);
  assert.match(panel,/Request public-release authorization \(no publication\)/);
  assert.match(panel,/Give separate final PUBLIC consent \(no publication\)/);
  assert.match(panel,/Revoke release intent/);
  assert.match(panel,/Pre-release media:/);
  assert.match(panel,/Disclosure: API/);
  assert.match(panel,/already-finished DRAFT-to-PUBLISHED operation is not established/);
  assert.match(panel,/Public execution: DISABLED/);
  assert.match(panel,/releaseReasonLabel\(reason\)/);
  assert.doesNotMatch(panel,/Â|â€¦/u);
  const css=fs.readFileSync(path.resolve("src/operator/web/styles.css"),"utf8");
  assert.match(css,/\.publishing-delivery-card[^\n]*display:flex/u);
  assert.match(css,/@media\(max-width:700px\)\{\.publishing-delivery-card/u);
});
test("Operator exposes bounded YouTube incremental consent and exact read-only disclosure review controls",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8"),app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  assert.match(panel,/Grant YouTube video editing permission/);
  assert.match(panel,/youtube-edit-authorization/);
  assert.match(app,/incremental_authorization/);
  assert.match(app,/Confirm YouTube edit permission/);
  assert.match(panel,/Read exact video status \(read-only\)/);
  assert.match(panel,/youtube-disclosure-repair-preview/);
  assert.match(panel,/Request disclosure correction review/);
  assert.match(panel,/Approve correction intent/);
  assert.match(panel,/no videos\.update or public release is executed here/);
  assert.match(panel,/Review the exact status change proposal/);
});
test("YouTube disclosure repair panel safely renders deliveries without an optional repair intent",()=>{
  const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8");
  assert.equal((panel.match(/aria-label="YouTube synthetic-media disclosure repair review"/g)??[]).length,1);
  assert.match(panel,/youtubeDisclosureRepairIntent\?\.beforeStatus/);
  assert.doesNotMatch(panel,/youtubeDisclosureRepairIntent\.beforeStatus/);
  assert.match(panel,/youtube-disclosure-repair\/activate/);
  const control=fs.readFileSync(path.resolve("src/operator/web/YoutubeDisclosureRepairControl.ts"),"utf8");
  assert.match(control,/Execute approved PRIVATE disclosure repair/);
  assert.match(control,/Activate approved PRIVATE repair/);
  assert.match(panel,/youtubeRepairBlockers\(d\)/);
  assert.match(panel,/contains no matching repair delivery/);
});
test("YouTube repair readiness reports the exact missing gate for the approved target",()=>{
  const input={actionsEnabled:true,targetAllowed:true,activationState:"active" as const,delivery:{status:"ambiguous",visibility:"private",videoId:"WedlYOGdJPE"},intent:{id:"fe6eafc5-4e04-4e62-b6b9-a2648001314b",state:"approved",expiresAt:"2026-10-29T05:59:34.020Z",videoId:"WedlYOGdJPE",channelId:"UCgzDYUVyZWW79Hui8lByRvw"},account:{status:"connected",platform:"youtube",channelId:"UCgzDYUVyZWW79Hui8lByRvw",scopes:["https://www.googleapis.com/auth/youtube.force-ssl"],tokenExpiresAt:"2026-10-29T06:43:49.137Z"},completion:{completionVerified:true,apiDisclosure:"missing"},studioAttested:true,executionExists:false,now:Date.parse("2026-10-29T05:46:00.000Z")};
  assert.deepEqual(youtubeDisclosureRepairBlockers(input),[]);
  assert.deepEqual(youtubeDisclosureRepairBlockers({...input,account:{...input.account,scopes:[]}}),["youtube_edit_scope_missing"]);
  assert.ok(youtubeDisclosureRepairBlockers({...input,now:Date.parse(input.intent.expiresAt)}).includes("repair_intent_expired"));
  assert.ok(youtubeDisclosureRepairBlockers({...input,targetAllowed:false}).includes("repair_target_not_allowed_by_root_policy"));
  assert.ok(youtubeDisclosureRepairBlockers({...input,activationState:"not_activated"}).includes("repair_activation_required"));
  assert.ok(youtubeDisclosureRepairBlockers({...input,activationState:"expired"}).includes("repair_activation_expired"));
  assert.ok(youtubeDisclosureRepairBlockers({...input,activationState:"invalid"},"activate").includes("repair_activation_invalid"));
  assert.deepEqual(youtubeDisclosureRepairBlockers({...input,account:{...input.account,scopes:[],tokenExpiresAt:null}},"activate"),[]);
  assert.ok(youtubeDisclosureRepairBlockers({...input,account:{...input.account,scopes:[],tokenExpiresAt:null}}).includes("youtube_access_token_expired_or_unavailable"));
  assert.ok(youtubeDisclosureRepairBlockers({...input,delivery:{...input.delivery,videoId:"wrong"}}).includes("repair_video_identity_mismatch"));
  assert.ok(youtubeDisclosureRepairBlockers({...input,account:{...input.account,channelId:"wrong"}}).includes("repair_channel_identity_mismatch"));
  assert.ok(youtubeDisclosureRepairBlockers({...input,completion:{completionVerified:true,apiDisclosure:"provider_true"}}).includes("api_disclosure_not_confirmed_missing"));
});
test("YouTube repair control renders the approved action and explicit blocked reasons from safe fixtures",()=>{
  const base={videoId:"WedlYOGdJPE",channelId:"UCgzDYUVyZWW79Hui8lByRvw",intent:{id:"intent-new",state:"approved",expiresAt:"2030-01-01T00:00:00.000Z"},targetAllowed:true,activationState:"active" as const,activationExpiresAt:"2030-01-01T00:00:00.000Z",activationBlockers:[] as string[],blockers:[] as string[],execution:null,confirmation:"",authorized:false,busy:false,onConfirmationChange:()=>{},onAuthorizedChange:()=>{},onActivate:()=>{},onExecute:()=>{}};
  const ready=renderToStaticMarkup(React.createElement(YoutubeDisclosureRepairControl,base));
  assert.match(ready,/Execute approved PRIVATE disclosure repair/);
  assert.match(ready,/Confirm exact YouTube video ID/);
  const unactivated=renderToStaticMarkup(React.createElement(YoutubeDisclosureRepairControl,{...base,activationState:"not_activated",activationExpiresAt:null,blockers:["repair_activation_required"]}));
  assert.match(unactivated,/Activate approved PRIVATE repair/);
  assert.doesNotMatch(unactivated,/<button[^>]*>Execute approved PRIVATE disclosure repair/);
  const blocked=renderToStaticMarkup(React.createElement(YoutubeDisclosureRepairControl,{...base,targetAllowed:false,activationState:"not_activated",activationExpiresAt:null,activationBlockers:["repair_target_not_allowed_by_root_policy"],blockers:["youtube_access_token_expired_or_unavailable"]}));
  assert.match(blocked,/does not allow activation for this exact job/i);
  assert.match(blocked,/access token is missing or expired/i);
  assert.doesNotMatch(blocked,/<button[^>]*>Execute approved PRIVATE disclosure repair/);
  const diagnosticOnly=renderToStaticMarkup(React.createElement(YoutubeDisclosureRepairControl,{...base,blockers:["youtube_edit_scope_missing"],showExecutionAction:false}));
  assert.match(diagnosticOnly,/lacks the youtube\.force-ssl edit scope/i);
  assert.doesNotMatch(diagnosticOnly,/<button[^>]*>Execute approved PRIVATE disclosure repair/);
  const expired=renderToStaticMarkup(React.createElement(YoutubeDisclosureRepairControl,{...base,intent:{...base.intent,state:"expired"},activationState:"expired",activationExpiresAt:"2026-10-29T05:59:34.020Z",blockers:["repair_intent_expired","repair_activation_expired"]}));
  assert.match(expired,/approval has expired/i);
  assert.match(expired,/fresh provider read and approval are required/i);
  assert.doesNotMatch(expired,/<button[^>]*>Execute approved PRIVATE disclosure repair/);
});
test("existing YouTube repair reconciliation renders for expired intent and ambiguous accepted execution",()=>{
 const fixture={deliveryId:"412389dc-311e-481a-9c84-d2ff0f201bda",videoId:"WedlYOGdJPE",channelId:"UCgzDYUVyZWW79Hui8lByRvw",targetAllowed:true,actionsEnabled:true,intent:{intentId:"e7820d6e-6a2c-44e5-a6f8-9b12e8847f76",state:"expired",expiresAt:"2026-10-29T07:10:54.786Z",videoId:"WedlYOGdJPE",channelId:"UCgzDYUVyZWW79Hui8lByRvw"},execution:{intentId:"e7820d6e-6a2c-44e5-a6f8-9b12e8847f76",operationId:"c2a6a34e-1b8d-4b6d-a2fe-3a6adc57a34b",videoId:"WedlYOGdJPE",channelId:"UCgzDYUVyZWW79Hui8lByRvw",state:"ambiguous",providerUpdatePerformed:true,providerWriteOutcome:"accepted",httpStatus:200,reason:"youtube_disclosure_repair_readback_disclosure_missing",verifiedAt:null,updatedAt:"2026-10-29T07:01:00.642Z",result:{apiDisclosure:"missing"}},latestDisclosure:{apiDisclosure:"missing",checkedAt:"2026-10-29T07:01:00.642Z"},busy:false,onReconcile:()=>{}};
 const html=renderToStaticMarkup(React.createElement(YoutubeRepairReconciliationControl,fixture));assert.match(html,/Existing repair execution reconciliation/);assert.match(html,/WedlYOGdJPE/);assert.match(html,/c2a6a34e-1b8d-4b6d-a2fe-3a6adc57a34b/);assert.match(html,/HTTP 200 — accepted/);assert.match(html,/MISSING/);assert.match(html,/AMBIGUOUS/);assert.match(html,/approval expiry does not block/i);assert.match(html,/Reconcile existing repair \(read-only provider check\)/);assert.doesNotMatch(html,/Execute approved PRIVATE disclosure repair/);
 const unavailable=renderToStaticMarkup(React.createElement(YoutubeRepairReconciliationControl,{...fixture,routeError:"The reconciliation route is unavailable in the running Operator API."}));assert.match(unavailable,/route is unavailable/);
 const mismatched=renderToStaticMarkup(React.createElement(YoutubeRepairReconciliationControl,{...fixture,execution:{...fixture.execution,videoId:"other-video"}}));assert.match(mismatched,/identity does not match/);assert.doesNotMatch(mismatched,/<button/);
 const legacyResponse={...fixture,execution:{intentId:fixture.execution.intentId,operationId:fixture.execution.operationId,state:"ambiguous",providerUpdatePerformed:true,reason:fixture.execution.reason,result:fixture.execution.result}};const legacyHtml=renderToStaticMarkup(React.createElement(YoutubeRepairReconciliationControl,legacyResponse));assert.match(legacyHtml,/accepted; HTTP status unavailable in the current API response/);assert.match(legacyHtml,/Reconcile existing repair/);
 const panel=fs.readFileSync(path.resolve("src/operator/web/PublishingPanel.tsx"),"utf8"),server=fs.readFileSync(path.resolve("src/operator/api/server.ts"),"utf8"),client=fs.readFileSync(path.resolve("src/operator/web/api.ts"),"utf8");assert.match(panel,/reconcile-youtube-disclosure-repair/);assert.match(panel,/postApi<any>\(/);assert.match(server,/reconcile-youtube-disclosure-repair/);assert.match(server,/youtubeDisclosureRepairTargetAllowed\(target\)/);assert.match(client,/X-CSRF-Token/);
});
test("manual submission uses the verified session principal and does not depend on a second capability identity lookup",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  assert.match(app,/<JobPage id=\{jobId\} navigate=\{navigate\} operator=\{operator\}\/>/);
  assert.match(app,/<ActionPanel[^>]*operator=\{operator\}/);
  assert.match(app,/<ManualScriptPanel[^>]*operator=\{props\.operator\} identityAvailable=\{Boolean\(props\.operator\.id&&props\.operator\.username&&props\.operator\.role==="admin"\)\}/);
  assert.match(app,/Verified operator: \{operator\.username\}/);
  assert.match(app,/disabled=\{busy\|\|!identityAvailable\|\|!operator/);
  assert.doesNotMatch(app,/Authenticated operator identity is unavailable\. Submission is disabled until the Operator has a verified identity provider/);
  assert.match(app,/const expire=\(\)=>\{setOperator\(null\)/);
});
test("discovery recovery UI uses server eligibility, explicit worker confirmation, and the existing CSRF client",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  const api=fs.readFileSync(path.resolve("src/operator/web/api.ts"),"utf8");
  assert.match(app,/function ResearchDiscoveryRecoveryPanel/);
  assert.match(app,/snapshot\.data\?\.eligible/);
  assert.match(app,/I have checked that no research worker is active/);
  assert.match(app,/confirmedNoActiveWorker:true/);
  assert.match(app,/expectedCreatedAt:item\.createdAt/);
  assert.match(app,/Recover Interrupted Discovery/);
  assert.match(app,/does not complete research, create research output, or run discovery again/);
  assert.match(app,/research-discovery-recovery\?refresh=/);
  assert.match(api,/if\(csrfToken\)headers\["X-CSRF-Token"\]/);
});
test("asset-planning recovery UI binds confirmation to the exact job and stage and leaves retry separate",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  const api=fs.readFileSync(path.resolve("src/operator/web/api.ts"),"utf8");
  assert.match(app,/function AssetPlanningRecoveryPanel/);
  assert.match(app,/I checked that no asset-planning worker is active for this exact job and stage/);
  assert.match(app,/Confirm orphan recovery for job \$\{jobId\}, asset-planning stage \$\{stageRun\.id\}/);
  assert.match(app,/confirmedJobId:jobId/);
  assert.match(app,/expectedStartedAt:current\.startedAt/);
  assert.match(app,/confirmedNoActiveWorker:true/);
  assert.match(app,/Use the normal Retry Stage action to start a new attempt/);
  assert.match(api,/AssetPlanningRecoveryStatus/);
});
test("terminal failed Research execution recovery is exposed beside a still-running Research action and leaves Retry separate",()=>{
 const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8"),server=fs.readFileSync(path.resolve("src/operator/api/server.ts"),"utf8"),actions=fs.readFileSync(path.resolve("src/operator/api/actions.ts"),"utf8");
 assert.match(app,/FailedResearchExecutionRecovery job=\{props\.job\} run=\{run\}/);
 assert.match(app,/Failed Research execution recovery/);assert.match(app,/RECOVER FAILED RESEARCH EXECUTION/);assert.match(app,/Recovery blocked: \$\{snapshot\.data\.reasons\.join/);
 assert.match(app,/does not retry or execute Research/);assert.match(app,/Use the separate normal Retry Stage action/);
 assert.match(app,/research-execution-recovery\?stageRunId=/);assert.match(server,/research-execution-recovery/);assert.match(server,/applyFailedResearchExecutionRecovery/);
 assert.match(actions,/operator\.role!=="admin"/);assert.match(actions,/confirmedNoActiveWorker:z\.literal\(true\)/);
});
test("retry UI binds the button and stage identity to the selected current run and fetches fresh API state",()=>{
  const app=fs.readFileSync(path.resolve("src/operator/web/App.tsx"),"utf8");
  const api=fs.readFileSync(path.resolve("src/operator/web/api.ts"),"utf8");
  const lib=fs.readFileSync(path.resolve("src/operator/web/lib.ts"),"utf8");
  assert.match(app,/currentActionStageRun\(props\.stages,props\.job\.status,props\.job\.currentStage\)/);
  assert.match(app,/stageRunId:run\.id,confirmed:true/);
  assert.match(lib,/attempt DESC, then insertion rowid DESC/);
  assert.match(api,/cache:"no-store"/);
});

