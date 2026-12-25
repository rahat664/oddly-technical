export type YoutubeRepairReadinessInput = {
  actionsEnabled: boolean;
  targetAllowed: boolean;
  activationState: "not_activated" | "active" | "expired" | "revoked" | "invalid";
  delivery: { status: string; visibility: string; videoId: string | null };
  intent: { id: string; state: string; expiresAt: string; videoId: string; channelId: string } | null;
  account: { status: string; platform: string; channelId: string; scopes: string[]; tokenExpiresAt: string | null } | null;
  completion: { completionVerified: boolean; apiDisclosure: string } | null;
  studioAttested: boolean;
  executionExists: boolean;
  now?: number;
};

/** UI diagnostics only. The executor repeats every authorization check server-side. */
export function youtubeDisclosureRepairBlockers(input: YoutubeRepairReadinessInput, phase: "activate" | "execute" = "execute"): string[] {
  const reasons: string[] = [];
  const now = input.now ?? Date.now();
  const { delivery, intent, account } = input;
  if (!input.actionsEnabled) reasons.push("operator_actions_disabled");
  if (!input.targetAllowed) reasons.push("repair_target_not_allowed_by_root_policy");
  if (!intent) reasons.push("approved_repair_intent_missing");
  else {
    if (intent.state !== "approved") reasons.push(intent.state === "expired" ? "repair_intent_expired" : "repair_intent_not_approved");
    if (!Number.isFinite(Date.parse(intent.expiresAt)) || Date.parse(intent.expiresAt) <= now) reasons.push("repair_intent_expired");
    if (delivery.videoId !== intent.videoId) reasons.push("repair_video_identity_mismatch");
    if (account?.channelId !== intent.channelId) reasons.push("repair_channel_identity_mismatch");
  }
  if (delivery.status !== "ambiguous" || delivery.visibility !== "private" || !delivery.videoId) reasons.push("delivery_not_ambiguous_private_media");
  if (!account || account.platform !== "youtube" || account.status !== "connected") reasons.push("youtube_account_not_connected");
  // Credential readiness is an execution gate. Activation itself is a durable, no-provider-write step.
  if (phase === "execute" && account && !account.scopes.includes("https://www.googleapis.com/auth/youtube.force-ssl")) reasons.push("youtube_edit_scope_missing");
  if (phase === "execute" && (!account?.tokenExpiresAt || !Number.isFinite(Date.parse(account.tokenExpiresAt)) || Date.parse(account.tokenExpiresAt) <= now)) reasons.push("youtube_access_token_expired_or_unavailable");
  if (!input.completion?.completionVerified) reasons.push("private_media_completion_not_verified");
  if (input.completion?.apiDisclosure !== "missing") reasons.push("api_disclosure_not_confirmed_missing");
  if (!input.studioAttested) reasons.push("studio_disclosure_attestation_missing");
  if (input.executionExists) reasons.push("repair_execution_already_reserved_or_terminal");
  if (phase === "execute" && input.activationState !== "active") reasons.push(input.activationState === "expired" ? "repair_activation_expired" : input.activationState === "revoked" ? "repair_activation_revoked" : "repair_activation_required");
  if (phase === "activate" && input.activationState === "expired") reasons.push("repair_activation_expired");
  if (phase === "activate" && input.activationState === "revoked") reasons.push("repair_activation_revoked");
  if (phase === "activate" && input.activationState === "invalid") reasons.push("repair_activation_invalid");
  return [...new Set(reasons)];
}
