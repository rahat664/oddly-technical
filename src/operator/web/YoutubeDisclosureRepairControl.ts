import React from "react";

type Props = {
  videoId: string;
  channelId: string;
  intent: { id: string; state: string; expiresAt: string; beforeStatus?: Record<string, unknown>; proposedRequest?: unknown } | null;
  targetAllowed: boolean;
  activationState: "not_activated" | "active" | "expired" | "revoked" | "invalid";
  activationExpiresAt: string | null;
  activationBlockers: string[];
  blockers: string[];
  execution: { state: string; providerUpdatePerformed: boolean | null; reason: string | null } | null;
  confirmation: string;
  authorized: boolean;
  busy: boolean;
  showExecutionAction?: boolean;
  showActivationAction?: boolean;
  onConfirmationChange: (value: string) => void;
  onAuthorizedChange: (value: boolean) => void;
  onActivate: () => void;
  onExecute: () => void;
};

const blockerText: Record<string, string> = {
  operator_actions_disabled: "Operator actions are disabled for this API process.",
  repair_target_not_allowed_by_root_policy: "The configured root policy does not allow activation for this exact job, delivery, video, and channel.",
  repair_activation_required: "An administrator must explicitly activate this approved intent before execution.",
  repair_activation_expired: "This intent activation has expired; a new approved intent and explicit activation are required.",
  repair_activation_revoked: "This intent activation was revoked and cannot be replayed.",
  repair_activation_invalid: "The activation audit does not match this exact intent; obtain a fresh review and approval.",
  approved_repair_intent_missing: "No approved repair intent is available; a fresh exact-video read and approval are required.",
  repair_intent_expired: "The repair approval has expired; do not reuse it. A fresh provider read and approval are required; request a new intent.",
  repair_intent_not_approved: "The repair intent has not been approved by an operator.",
  repair_video_identity_mismatch: "The approved video ID does not match the existing delivery.",
  repair_channel_identity_mismatch: "The approved channel ID does not match the connected channel.",
  delivery_not_ambiguous_private_media: "The delivery is not the expected ambiguous PRIVATE video.",
  youtube_account_not_connected: "The matching YouTube account is not connected.",
  youtube_edit_scope_missing: "The connected account lacks the youtube.force-ssl edit scope.",
  youtube_access_token_expired_or_unavailable: "The connected YouTube access token is missing or expired; verify the account before continuing.",
  private_media_completion_not_verified: "Private upload and processing completion are not verified.",
  api_disclosure_not_confirmed_missing: "The API disclosure state is not positively recorded as missing.",
  studio_disclosure_attestation_missing: "The separate Studio disclosure attestation is unavailable.",
  repair_execution_already_reserved_or_terminal: "A repair execution is already reserved or terminal; this control cannot retry it.",
};

export function YoutubeDisclosureRepairControl(props: Props): React.ReactElement {
  const { videoId, channelId, intent, targetAllowed, activationState, activationExpiresAt, activationBlockers, blockers, execution } = props;
  const canPresentExecution = props.showExecutionAction !== false && intent?.state === "approved" && activationState === "active" && !execution;
  const canPresentActivation = props.showActivationAction !== false && intent?.state === "approved" && targetAllowed && activationState === "not_activated";
  const h = React.createElement;
  return h("section", { "aria-label": "Execute approved PRIVATE disclosure repair" },
    h("h4", null, "Execute approved PRIVATE disclosure repair"),
    h("p", null, "Video ", h("code", null, videoId), " on channel ", h("code", null, channelId), ". ", intent
      ? h(React.Fragment, null, "Intent ", h("code", null, intent.id), "; approval expires ", intent.expiresAt, ".")
      : "No repair intent is available.", " This operation changes metadata only, preserves PRIVATE visibility, creates no upload, and does not authorize public release."),
    intent?.beforeStatus ? h("details", null, h("summary", null, "Approved before and after status snapshot"), h("pre", null, JSON.stringify({ before: intent.beforeStatus, after: intent.proposedRequest }, null, 2))) : null,
    h("p", null, h("strong", null, "Step 4 — Activate approved PRIVATE repair."), " This records an administrator's exact-intent activation only; it never calls YouTube."),
    h("p", { role: "status" }, "Root target policy: ", targetAllowed ? "this exact target is allowed" : "blocked", "; intent activation: ", activationState, activationExpiresAt ? ` until ${activationExpiresAt}` : ""),
    activationBlockers.length > 0 ? h("div", { className: "blocker", role: "status" }, h("strong", null, "Activation blocked:"), h("ul", null, ...activationBlockers.map(reason => h("li", { key: reason }, blockerText[reason] ?? "A required activation check is not satisfied.")))) : null,
    blockers.length > 0 ? h("div", { className: "blocker", role: "status" }, h("strong", null, "Repair execution blocked:"), h("ul", null, ...blockers.map(reason => h("li", { key: reason }, blockerText[reason] ?? "A required repair safety check is not satisfied.")))) : null,
    execution ? h("p", { role: "status" }, "Repair execution: ", h("strong", null, execution.state), "; provider update confirmed: ", execution.providerUpdatePerformed === true ? "yes" : execution.providerUpdatePerformed === false ? "no" : "unknown", execution.reason ? `; reason ${execution.reason}` : "", ". Public release remains blocked.") : null,
    canPresentActivation ? h("button", { className: "button advance", type: "button", disabled: props.busy || activationBlockers.length > 0, onClick: props.onActivate }, "Activate approved PRIVATE repair") : null,
    h("p", null, h("strong", null, "Step 5 — Execute with separate provider-write confirmation."), " Type the exact video ID and check the PRIVATE-only authorization below."),
    canPresentExecution ? h(React.Fragment, null,
      h("label", null, "Type the exact video ID to confirm", h("input", { "aria-label": "Confirm exact YouTube video ID", value: props.confirmation, onChange: (event: React.ChangeEvent<HTMLInputElement>) => props.onConfirmationChange(event.target.value), autoComplete: "off" })),
      h("label", null, h("input", { type: "checkbox", checked: props.authorized, onChange: (event: React.ChangeEvent<HTMLInputElement>) => props.onAuthorizedChange(event.target.checked) }), " I explicitly authorize one PRIVATE-only videos.update for this exact video now."),
      h("button", { className: "button advance", type: "button", disabled: props.busy || blockers.length > 0 || props.confirmation !== videoId || !props.authorized, onClick: props.onExecute }, "Execute approved PRIVATE disclosure repair")) : null,
    h("small", null, h("strong", null, "Step 6 — Verify provider response."), " The executor reads the exact video after the update. A missing or uncertain result blocks retry; no public publishing is enabled."));
}
