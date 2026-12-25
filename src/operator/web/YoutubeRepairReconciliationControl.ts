import React from "react";

type Props={
 deliveryId:string;
 videoId:string;
 channelId:string;
 targetAllowed:boolean|undefined;
 actionsEnabled:boolean;
 intent:{intentId:string;state:string;expiresAt:string;videoId:string;channelId:string}|null;
 execution:{intentId:string;operationId:string;videoId?:string;channelId?:string;state:string;providerUpdatePerformed:boolean|null;providerWriteOutcome?:string|null;httpStatus?:number|null;reason:string|null;result?:Record<string,unknown>}|null;
 latestDisclosure?:{apiDisclosure:string;checkedAt?:string}|null;
 routeError?:string|null;
 busy:boolean;
 onReconcile:()=>void;
};

export function YoutubeRepairReconciliationControl(props:Props):React.ReactElement|null{
 const {deliveryId,videoId,channelId,targetAllowed,actionsEnabled,intent,execution,latestDisclosure,routeError,busy,onReconcile}=props;
 if(!execution)return null;
 const executionVideoId=execution.videoId??intent?.videoId,executionChannelId=execution.channelId??intent?.channelId;
 const bindingMatches=!!intent&&executionVideoId===videoId&&executionChannelId===channelId&&intent.intentId===execution.intentId&&intent.videoId===videoId&&intent.channelId===channelId;
 const available=execution.state==="ambiguous"&&execution.providerUpdatePerformed===true&&bindingMatches&&targetAllowed===true&&actionsEnabled;
 const blocker=!bindingMatches?"Persisted execution, intent, video, or channel identity does not match this delivery.":!actionsEnabled?"Operator actions are disabled for this API process.":targetAllowed!==true?"The exact repair target is not enabled by the server policy.":execution.state!=="ambiguous"?`This control requires an ambiguous execution; current execution state is ${execution.state}.`:execution.providerUpdatePerformed!==true?"The audit does not confirm that a provider update was accepted.":null;
 const ack=execution.httpStatus?`HTTP ${execution.httpStatus} — ${execution.providerWriteOutcome??"provider outcome recorded"}`:execution.providerWriteOutcome??(execution.providerUpdatePerformed===true?"accepted; HTTP status unavailable in the current API response":"not confirmed");
 const disclosure=latestDisclosure?.apiDisclosure??(typeof execution.result?.apiDisclosure==="string"?execution.result.apiDisclosure:"not recorded");
 const h=React.createElement;
 return h("section",{className:"youtube-repair-reconciliation", "aria-label":"Existing repair execution reconciliation"},
  h("h4",null,"Existing repair execution reconciliation"),
  h("p",null,"Delivery ID: ",h("code",null,deliveryId)),
  h("p",null,"Video ID: ",h("code",null,videoId)),
  h("p",null,"Channel ID: ",h("code",null,channelId)),
  h("p",null,"Repair execution ID: ",h("code",null,execution.operationId)),
  h("p",null,"Provider update acknowledgment: ",ack,". The original update response disclosure field was not captured."),
  h("p",null,"Current persisted API disclosure evidence: ",h("strong",null,disclosure.toUpperCase()),latestDisclosure?.checkedAt?` (checked ${latestDisclosure.checkedAt})`:""),
  h("p",null,"Current execution status: ",h("strong",null,execution.state.toUpperCase()),"; delivery remains PRIVATE / AMBIGUOUS."),
  intent?h("p",null,"Original repair approval: ",intent.state.toUpperCase(),` (expires ${intent.expiresAt}). Approval expiry does not block read-only reconciliation.`):null,
  available?h("button",{type:"button",className:"button",disabled:busy,onClick:onReconcile},"Reconcile existing repair (read-only provider check)"):h("p",{role:"alert",className:"blocker"},`Reconciliation unavailable: ${blocker??"required persisted execution evidence is incomplete."}`),
  routeError?h("p",{role:"alert",className:"blocker"},routeError):null,
  h("small",null,"This performs one authenticated videos.list check. It never calls videos.update, retries the repair, changes visibility, uploads, or publishes."));
}
