# Emergency recovery execution — November 16, 2026

## Credential recovery

Original key **not recovered**. This is not proof of permanent loss from all possible backups. Expanded project/local search: 1,866 text files, no matching candidates. Additional in-memory examination of 322 environment, Scheduled Task action and Windows startup records: no matching candidates, no inspection errors. Secret values were never printed. Prior recovery searches remain recorded in `recovery-readiness-2026-11-16.md`.

Implementation requires `PUBLISHING_TOKEN_ENCRYPTION_KEY`: base64 encoding of 32 bytes. AES-256-GCM authenticates ciphertext with the original key identity and associated data. A new key cannot decrypt old tokens.

A separate recovery key was generated with a cryptographic RNG and persisted using Windows CurrentUser DPAPI in `%LOCALAPPDATA%\OddlyTechnical\Harness\PublishingRecovery\vault.json`. Its directory ACL grants the current Windows user access without inherited permissions. This file contains protected values, not plaintext keys. It survives process and Windows restarts for the same Windows user/profile; a reboot has not been performed. Preserve the Windows profile and vault in secure backups. The new key has **not** been loaded into the existing API.

Fresh-process DPAPI decryption, key format and real AES-GCM roundtrip passed. Existing YouTube and Facebook ciphertexts reject the new key with `publishing_encryption_key_mismatch`, as expected. Neither account is currently provider-verified. Google and Meta app settings remain missing until entered locally.

Before recovery, a consistent online SQLite backup was saved to:

`data/recovery/2026-11-16T14-04-40-055Z/preserved-harness.sqlite`

The original production account records have not been edited. Future different-key OAuth reconnection transactionally preserves the complete original encrypted account row in `publishing_credential_recovery_archive` before replacing the active token. No old ciphertext is discarded; preservation failure aborts the transaction. Same-key refresh behavior is unchanged. The backup and captures are explicitly ignored by Git.

The Operator now offers **Reconnect with OAuth consent** for already-connected accounts. This uses existing authenticated, loopback-only OAuth, Google PKCE/state, provider identity checks and explicit account selection. It does not disconnect accounts or clear their credentials. Facebook verifies the app, exact Page, grants and content task. Each platform still needs an independent live account check after consent. The new archival implementation requires the API restart performed by the local wizard before use.

## Actual research findings

Production job: `f46f9650-d70d-4bce-a264-c2d184206da5`.
Latest inspected verification: `75725e4b-0c4f-4aa7-97f9-7214df996444`.

All six groups remain unverified, stale and review-required. Sources have null eligible authority tiers in the current registry, unresolved legacy grouping/scope, and no accepted reviewer decisions. This is not fixed by marking the fetch time as a publication/update date. No verifier results, source authority or approval rows were fabricated.

Three source pages were fetched using the existing pinned-DNS, redirect, policy and robots protections. Their response and readable-text SHA-256 values and timestamps are in `data/recovery/2026-11-16T14-04-40-055Z/manifest.json` and `source-1.json` through `source-3.json`. The extracted text hashes match the earlier stored versions. These captures are external review evidence, **not admitted claim evidence or a passing pipeline verdict**.

| Group suffix | Claim and evidence assessment | Required treatment |
| --- | --- | --- |
| `19a6170b…` | Pixel 4a update can shorten runtime on impacted devices. Directly supported by Google's Pixel 4a program page. | Retain only with explicit Pixel 4a/impacted-device and historical-program scope; not a general fuel-gauge explanation. |
| `38c9f0b3…` | Aging batteries can have shorter runtime. Supported by Google's battery documentation. | Eligible factual candidate after ordinary provenance/authority review; do not infer percentage-estimation mechanism from aging alone. |
| `42f0b0ad…` | Battery health assistance exists on certain Pixels. Google's documentation distinguishes availability and default behavior by model. | Narrow to stated models. Its required independent corroboration is still absent. |
| `a02fae89…` | Pixel 6a percentage is an estimate. Existing quote describes indicator changes after capacity-management changes. | Reject the existing quote as sufficient direct proof of the general claim. Require an authoritative fuel-gauge mechanism source and normal extraction/verification. |
| `b6ce421d…` | Battery health status can be checked in Settings. Current Google documentation limits status reporting to Pixel 8a and later and explicitly excludes Pixel 6a and several older models. | Reject unrestricted/model-ambiguous wording; a corrected candidate must carry the model limitation. Independent corroboration remains absent. |
| `cb0de16e…` | Pixel 4a impacted devices can show charging/indicator changes. Direct first-party support exists. | Retain only as a scoped historical device example. The `hl=EN` and `hl=en` records have the same content hash and are one origin, not independent sources. |

Sources inspected live:

- [Google Pixel 4a program](https://support.google.com/pixelphone/answer/15701861?hl=en)
- [Google Pixel battery documentation](https://support.google.com/pixelphone/answer/15738128?hl=en)
- [Google Pixel 6a program](https://support.google.com/pixelphone/answer/16340779?hl=en)

Google pages share one publisher; different pages or languages cannot establish independent corroboration. No resolved material contradiction was manufactured. The scope errors above must be corrected through the existing review workflow. A TI fuel-gauge product source was attempted through the harness but held because its robots policy declares a crawl delay/rate. That gate was preserved. Source capture alone cannot authorize script generation.

## Rendering and publication

Latest existing MP4 remains 21.100 seconds, H.264/AAC, 1080x1920, 30 fps, with its registered SHA-256 matching. The requested recovery target is now **30–45 seconds**; the audit was updated accordingly. Existing assets do not meet that duration. No new Short was generated or rendered because research gates remain closed. No provider upload, permission test or public release was attempted with invalid credentials. There is **no verified public URL** to report.

Existing ambiguous YouTube remote ID `WedlYOGdJPE` must be inspected after credential restoration before any write; it is not publication proof and must not be blindly uploaded again.

## Verification performed

- Typechecking passed after implementation.
- Operator production web build passed.
- Desktop launcher PowerShell self-test passed.
- Final run: five selected regression files passed **28 tests**, including actual different-key account-save preservation and transaction rollback. Provider tests use fixtures and are not live provider proof.
- Fresh PowerShell process decrypted the persisted recovery key and the application performed a genuine AES-GCM roundtrip without exposing it.
- Latest read-only audit: all four local services HTTP 200; SQLite quick-check OK. Evidence: `data/readiness/2026-11-16/2026-11-16T14-07-08-562Z-harness.db.json`.
- No existing jobs, account ciphertexts, assets or publishing gates were deleted or replaced. No paid API call was made.

## Exact next action

A visible local PowerShell recovery window was launched. Enter the **existing Google OAuth client ID and secret in that masked-input window**. Do not paste secrets in chat. Facebook app configuration is optional in the same wizard and must be verified separately.

To reopen it from `D:\OddlyTechnical\harness`:

```powershell
powershell.exe -NoProfile -NoExit -File .\scripts\recover-publishing.ps1
```

After local configuration, the wizard gracefully restarts the API with the recovery vault and opens Operator. Log in with the existing Operator account, open a job's Publishing panel, click **Reconnect with OAuth consent**, and personally complete consent for channel `UCgzDYUVyZWW79Hui8lByRvw`. Then click **Verify channel and refresh token**. For Facebook, select Page `1338172732710292` and run its separate live verification. Register the exact loopback callbacks shown by `publishing-vault.ps1` in the existing provider apps if they are not already registered. Provider console changes require the app owner; no app configuration or consent is assumed successful.

Future recovery-enabled one-click launch command:

```powershell
powershell.exe -NoProfile -File .\scripts\start-harness.ps1 -PublishingRecovery
```

Loading a conflicting explicitly configured process key or app fails closed. The default existing launcher remains available. Autonomous boot publishing has not been installed or claimed verified.

In parallel, the next research action is authenticated Operator review of the six groups using the captured source package: reject the insufficient inference, correct device scope, authorize only genuinely reviewed source authority, refresh through exact authorized policy rules, and rerun ordinary extraction/verification. The existing review workflow requires an authenticated Operator; no administrator identity was impersonated. Once that gate passes, produce a 30–45-second original script and run the existing voice, subtitle, asset, render and QA stages before staging and release.

## Deferred full-length implementation plan

After the first provider-verified public Short, implement a separate 6–10-minute production profile with long-form job creation, evidence-bound section scripts, narration pacing, licensed/original scene acquisition, rendering and duration/audio/subtitle QA. Validate one unpublished full video before enabling that format's schedule. Add durable timezone-aware slots, leases, bounded retries and unique account/slot/artifact identities. Shorts: daily 12:30 and 18:30 Dhaka. Full videos: Tuesday/Thursday/Saturday 21:00 Dhaka only after that generator passes. Include same-user Windows startup, crash recovery and remote-verification-dependent retention; retain weekly analytics and cleanup. Current schedules remain disabled. OpenMontage remains deferred.
