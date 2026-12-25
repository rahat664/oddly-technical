# Live recovery evidence — November 16, 2026

Follow-up execution under the subsequently authorized credential-recovery mission is recorded in [emergency-recovery-2026-11-16.md](emergency-recovery-2026-11-16.md). It adds a separate DPAPI recovery vault and non-destructive OAuth reconnection preservation. The current Short target is 30–45 seconds. Historical findings below describe the earlier audit and are not publication success evidence.

Deadline: begin verified public publishing by November 17, Asia/Dhaka.

## Actual execution

- `pnpm health`: 15 passed, zero failures. Includes real local LLM structured-output inference, installed Kokoro/Whisper dependencies, FFmpeg and SQLite.
- Existing desktop launcher: restored Operator API and dashboard, reused the existing LLM, verified local research search ready. Dashboard: http://127.0.0.1:5173. Publication and scheduler remained disabled.
- `pnpm typecheck`: passed.
- Selected existing regression suites: 65 tests passed, zero failures. Files: publishing-account-check, publishing-release, publishing-scheduler-worker, render-qa, llm-start, harness-desktop-launcher. These are regression tests with injected provider fixtures, **not live publication evidence**.
- Existing production battery job `f46f9650-d70d-4bce-a264-c2d184206da5`: real `pipeline:research` retry completed with gate FAIL, `source_budget_exhausted`. Six core groups remain review-required, stale and unverified. No script-stage advance occurred. The CLI currently returns zero even when it reports this blocked gate; its exit code is not production-success evidence.
- Existing QR Short: SHA-256 matches its registered artifact; independent ffprobe reports H.264/AAC, 1080x1920, 30 fps, 21.100 seconds. Full FFmpeg decode completed without reported errors. Four existing SRT cues end at 21.075 seconds. This does not meet the requested 45–60-second target. No new Short was rendered.
- Original publishing key search: environment scopes, repository/launcher configuration, local development histories and startup locations checked. A fingerprint-based check scanned 75 text files and 13 existing base64 values with no match to the stored account key identity. No key was generated, replaced, printed or persisted. This is a scoped search, not proof that no backup exists elsewhere.

## Blocking facts

1. Both connected production accounts fail token decryption with `publishing_token_encryption_key_missing`. The encryption key is supplied only through `PUBLISHING_TOKEN_ENCRYPTION_KEY` in the implementation. The launcher inherits its environment; it has no credential-store loader. Existing encrypted tokens are preserved.
2. Google OAuth app configuration uses `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`; Meta uses `META_APP_ID` and `META_APP_SECRET`. Existing OAuth app settings were not available in the checked environment. Account tokens cannot be verified or refreshed until credential access is restored.
3. Stored YouTube scopes include upload, readonly and force-ssl, but current provider-side validity is unverified. Facebook live Page permission/task proof is stale. Database `connected` is not current provider readiness.
4. YouTube delivery `412389dc-311e-481a-9c84-d2ff0f201bda`, remote ID `WedlYOGdJPE`, is locally ambiguous/private with `youtube_synthetic_media_metadata_missing`. No current remote public proof exists. Do not upload a duplicate or infer disclosure success.
5. Facebook delivery `189ef719-2782-43a4-8ad8-80aaaee184cd`, remote ID `3609210715913895`, is locally staged/draft. Existing-draft public transition is unsupported. Do not repeat finish. A separately bound new-Reel lifecycle is implemented, subject to all gates.
6. Publishing queue is empty; persisted scheduler is disabled/DRY_RUN; public environment and database gates are off. No scheduler worker lease exists. Autonomous production is disabled, configured for 09:00 and one Short daily, with zero recorded runs.
7. Current job creation and script policies cap Shorts at 45 seconds, with a 27-second script target. Long-form job creation explicitly rejects production as unavailable. Queue metadata support does not implement a 6–10-minute generator.
8. Existing final editorial approval and queue release authorization require authenticated operator decisions. Machine editorial topic/script support does not yet satisfy unattended final approval and publication policy. Do not impersonate an administrator or insert approval rows to bypass it.
9. The desktop launcher restores services on demand but does not install boot recovery or start production workers. The publishing task installer prepares a disabled, DRY_RUN-only task. Required autonomous boot recovery is not verified.
10. Some scheduler CLI/status audit labels still hard-code provider execution disabled or zero provider calls despite the presence of live adapters. Those labels must not serve as proof that no writes occurred in a future live run. Use durable operation records and remote readback.

## Requested cadence and implementation gap

| Content | Asia/Dhaka | UTC | Required production support |
| --- | --- | --- | --- |
| Original English Short | Daily 12:30 | Daily 06:30 | 45–60 seconds, 1080x1920 |
| Original English Short | Daily 18:30 | Daily 12:30 | 45–60 seconds, 1080x1920 |
| Original English full video | Tuesday, Thursday, Saturday 21:00 | Same weekdays 15:00 | 6–10-minute generator |

This cadence is **not activated**. The existing single daily production slot cannot represent it. On full-video days the per-platform daily limit must permit three publications; the existing limit is two. A safe implementation needs additive slot-based scheduling/idempotency, bounded retries, production policies and retention tied to required-platform remote verification. Analytics and cleanup were not modified or verified in this audit. No assets were deleted.

## Next executable recovery actions

1. Restore access to the **original** encryption key and existing OAuth app settings in the service owner's environment from an existing secure backup/source. Do not generate a replacement key over these encrypted accounts. If the original is irrecoverable, account reconnection is a separate explicit credential migration; it was not performed here.
2. Run `node --import tsx src/cli/live-readiness-audit.ts` from the harness directory. Require successful decryption before any transport. The audit uses read-only SQLite and saves timestamped sanitized evidence under `data/readiness/`.
3. Through the existing authenticated Operator, run each platform's account check; require current exact destination, permissions/tasks and usable token evidence. Inspect existing remote IDs before writes.
4. Resolve the battery job's six core research groups through actual source refresh/review and normal verification, or run a new original topic under an evidence-sufficient approved source policy. Increasing budgets or changing verdicts is not an evidence fix.
5. Implement the authorized duration and unattended policy changes with real regressions, then produce a new research-grounded 45–60-second Short through narration, subtitles, render and QA. Execute an unpublished upload and exact provider readback, then public release and public URL verification.
6. Only after the first verified release, activate slot-based operations and verify each platform separately. Facebook long-form remains blocked pending a validated provider contract.

OpenMontage was not integrated or evaluated; it remains deferred until the existing publishing pipeline succeeds, as requested.

**Publication result: blocked. New uploads: zero. Public releases: zero. No provider-side publication success is claimed.**
