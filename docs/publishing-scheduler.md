# Local publishing scheduler worker

## Safety boundary

The worker has a DRY_RUN-only dispatcher. It does not import or call YouTube or Meta write adapters. Every simulated dispatch records `providerCalls: 0` and `remoteWritePerformed: false`; it never marks a delivery or video published. `PREAPPROVED_AUTOMATION` is rejected. Public execution remains disabled in SQLite and in the Operator route. Existing ambiguous YouTube and finished Facebook Draft deliveries are not eligible queue entries.

Both gates must be enabled before a local DRY_RUN cycle can claim work: process setting `SCHEDULER_ENABLED=true` and persisted Operator `scheduler_enabled=1`. Both default off. The authenticated Operator can enable or pause only `DRY_RUN` or `REVIEW_REQUIRED`; this does not start a worker.

## Audited schema upgrade

The scheduler adds `publishing_scheduler_worker_state` and queue `account_id`, exact `destination_id`, and `parent_remote_video_id` snapshots, backfilled from linked delivery records within a transaction. The upgrade preserves publishing accounts, delivery states, metadata, approval history, artifact bytes, and remote media. It is additive and idempotent. Apply it only with `pnpm operator:publishing:migrate:audited`, which authenticates a local administrator, creates and verifies an online SQLite backup, requires interactive confirmation, and records the migration result. Normal service startup does not migrate. This implementation task does not run the production migration.

Phase 5A adds the audited Facebook new-Reel queue extension in the same migration command. Phase 5B adds the upload/finish lifecycle columns, immutable operation IDs and acknowledgments, upload-session URL hash, transition guards, and lifecycle index. Existing rows default to `LEGACY_STAGED` for Phase 5A; already-created new-Reel sessions backfill to `UPLOAD_PENDING` for Phase 5B. Delivery states include `UPLOAD_PENDING`, `UPLOAD_RESERVED`, `UPLOADING`, `UPLOAD_CONFIRMED`, `FINISH_RESERVED`, `FINISH_AMBIGUOUS`, `PROCESSING`, `VERIFY_PENDING`, `PUBLISHED_VERIFIED`, `BLOCKED`, and `RECONCILIATION_REQUIRED`. Binding columns are immutable, lifecycle transitions are constrained, and the first remote ID requires a durable start reservation. Existing staged YouTube/Facebook queue entries and historical media retain their prior state. The additive migration is not run by normal startup and remains pending production authorization. Until the extensions are installed, the Operator reports the missing schema and refuses the corresponding local Reel actions.

Pre-start approval is bound to the exact queue/delivery/job, Page/account, artifact hash, metadata revision, content mode, public visibility consent, and scheduled UTC instant while the remote Reel ID remains `NULL`. Rescheduling revokes that consent and returns the row to local-ready for fresh approval. A start reservation is single-flight and committed before transport. A lost or process-lost start response becomes `START_AMBIGUOUS`; it cannot be retried as a new Reel. When Meta's start acknowledgment is received, the video ID and upload URL are saved in the delivery checkpoint and queue transaction before any upload phase. The upload URL uses the existing publishing encryption key and is excluded from API projections and audit payloads.

Phase 5B implements a one-shot upload continuation for the exact persisted Reel ID and session. It verifies the registered SHA-256, probes the MP4 for Reel media constraints, performs a single transfer at offset zero, and requires both the transfer acknowledgment and provider status to confirm upload completion. It does not guess or retry a partial offset. An uncertain transfer remains `RECONCILIATION_REQUIRED`; the authenticated Operator's read-only status action can reconcile the existing ID without a new start or transfer. The initial finish has its own durable reservation and is sent once with `video_state=PUBLISHED` only for the new preauthorized Reel. An uncertain finish is never repeated. Completion requires exact Reel ID and positive upload, processing, publishing, and `publish_status=published` evidence. A finish acknowledgment alone is not publication proof.

The Phase 5B provider lifecycle is available to isolated injected mock runtimes only. The production scheduler worker has no live Facebook dispatcher, `public_execution_enabled` remains off, and no real upload or publication is initiated by the migration. DRY_RUN continues to use the no-network simulation path.

## Manual Windows lifecycle

1. Apply the audited schema upgrade, then enable DRY_RUN polling from the authenticated Operator panel if desired. Keep public execution disabled.
2. In a separate PowerShell window, run `pnpm operator:publishing:scheduler:launch -- --database-path D:\\OddlyTechnical\\harness\\data\\harness.db --dry-run`. The launcher requires an explicit database path and the persisted scheduler policy to already be enabled in DRY_RUN with public execution disabled.
3. Stop with Ctrl+C or `pnpm operator:publishing:scheduler:stop`. The stop request ends the polling loop, releases the worker lease, and records a stop audit event. The Operator API does not start or stop the worker.
4. Do not install a Windows service or Task Scheduler job as part of this phase.

## Windows launcher and future Task Scheduler setup

`pnpm operator:publishing:scheduler:launch -- --database-path <absolute-db-path> --dry-run` starts the Windows launcher. Both the database path and `--dry-run` are mandatory: the launcher never falls back to `data/harness.db`. It validates Node.js 24+, discovers `pnpm.cmd` from the selected account's PATH, runs a read-only SQLite integrity/policy preflight, and requires the persisted scheduler policy to already be enabled in `DRY_RUN` with public execution disabled. It also requires `hold_for_review` for missed schedules and validates bounded polling/lease settings. These checks do not enable the persisted scheduler setting.

The launcher uses `%LOCALAPPDATA%\OddlyTechnical\Harness\Scheduler` for a database-specific exclusive instance lock and rotated sanitized JSON-lines logs (2 MiB per file, five retained rotations). It refuses malformed locks and live duplicate processes. A dead launcher lock is reclaimed only after checking the SQLite worker lease; a still-live lease blocks startup. The worker's SQLite lease/generation remains the authoritative cross-process fence. Startup failures are written to the worker status diagnostic field when the database is safely writable; detailed sanitized diagnostics remain in the local launcher log. Tokens and credentials are never copied to logs.

To stop manually, press Ctrl+C in the launcher console, or run `pnpm operator:publishing:scheduler:stop`. Both request a stop through a local stop marker; the CLI polls for it, releases its database lease, and exits. The stop script waits and does not force-terminate a process. If a worker is unresponsive, inspect its log and lease before taking separate recovery action.

`scripts/install-publishing-scheduler-task.ps1` prepares a Task Scheduler task for a specifically supplied Windows account and either `AtLogOn` (interactive token) or `AtStartup` (S4U). The task definition is registered **disabled**, uses `IgnoreNew` for multiple instances, has bounded Task Scheduler process-failure restarts, and sets `StartWhenAvailable=false`; it never wakes the computer and it does not change Windows power settings. The task still launches only the DRY_RUN-gated wrapper. We do not register or enable this task in this phase. `scripts/remove-publishing-scheduler-task.ps1` requests graceful worker stop before removing the named task.

For future activation, the selected account must have read/write access to the repository, the explicit database and `%LOCALAPPDATA%` state/log directory. `AtStartup` with S4U may require the Windows Log on as a batch job right; do not broaden ACLs or run as Administrator to bypass a denial. Prefer `AtLogOn` when interactive-user files are required. Task Scheduler retry policy covers process startup failures only; it does not override the database's hold-for-review policy.

To prepare (but not enable) a task later, an authorized administrator can run `scripts\\install-publishing-scheduler-task.ps1 -RunAs 'DOMAIN\\account' -DatabasePath 'D:\\OddlyTechnical\\harness\\data\\harness.db' -Trigger AtLogOn`. It registers the named task disabled. Enabling it requires a separate operational decision and `Enable-ScheduledTask`. Remove with `scripts\\remove-publishing-scheduler-task.ps1`; removal first requests graceful shutdown and refuses to unregister a task still reported as running.

While the host sleeps, is shut down, loses power or is offline, no local worker executes. On restart, the SQLite lease expires and the next worker may safely take over. Queue leases with proven DRY_RUN ownership can recover; uncertain queue work becomes ambiguous. Overdue scheduled items default to `hold_for_review`, never immediate provider publication. The Operator API remains independent and does not start or stop the scheduler.

A database-backed singleton lease, process ID, heartbeat, expiry, and generation counter prevent duplicate workers. Queue claims have their own bounded leases. Only expired claims whose latest audit proves they were made by the DRY_RUN worker with no provider write are returned to `scheduled`; unknown claims become `ambiguous`. A stale heartbeat is displayed as stopped.

## Configuration and downtime

- `SCHEDULER_ENABLED`: `true` is required; default `false`.
- `SCHEDULER_POLL_INTERVAL_SECONDS`: 5-300; default 30.
- `SCHEDULER_MAX_CONCURRENT_CLAIMS`: 1-8; default 1.
- `SCHEDULER_LEASE_DURATION_SECONDS`: 30-600; default 90 and must cover at least two poll intervals.
- `SCHEDULER_READ_ONLY_RETRY_LIMIT`: 0-3; default 1; retries bounded transient SQLite BUSY/LOCKED results. DRY_RUN makes no provider reads.
- `SCHEDULER_MISSED_POLICY`: `hold_for_review` (default) or `dry_run_catch_up`. Catch-up is simulation-only.

Queue timestamps are UTC. Operator-entered times default to `Asia/Dhaka`; invalid and daylight-saving ambiguous/nonexistent local times are rejected. Persisted policy enforces per-platform daily limits, minimum spacing, and series delay. A repurposed Short requires an exact same-platform parent long-form delivery with verified PUBLIC status and remote ID. Children have unique sequence numbers and must be scheduled in sequence order. These bindings are checked again at preflight.

When Windows sleeps, is shut down, or is offline, the local worker does not run. With `hold_for_review`, overdue entries are blocked for operator inspection instead of being sent immediately at restart. `dry_run_catch_up` permits only local simulation. Internet access is not used by DRY_RUN.

## Content modes and provider limitations

Queue metadata supports standalone Shorts, original long-form documentaries, and repurposed series Shorts. The scheduler does not generate documentaries, select clips, create hooks, render media, or author metadata. Queue support does not mean those generation workflows are complete.

The worker does not invoke YouTube `publishAt`, any YouTube write, or any Meta write. The existing `WedlYOGdJPE` delivery remains AMBIGUOUS/PRIVATE with API disclosure unresolved. Meta Reel `3609210715913895` remains STAGED/DRAFT; this worker does not repeat finish or attempt a draft-to-public transition. Facebook long-form release is not implemented.

## Operator dashboard

The authenticated queue panel reports scheduler policy separately from worker state, verifies the recorded worker PID is still present on the local host as well as checking lease/heartbeat freshness, and shows the lease owner/expiry, last poll/cycle, due/blocked counts, next scheduled entry, latest dry-run result, startup/worker diagnostic, expired leases, missed-schedule warnings, and `Provider execution: DISABLED`. If the API cannot verify a process due to OS permissions, the status is reported as unavailable rather than assumed dead. Scheduler enabled refers only to persisted local polling policy; a live PID and fresh lease are required to report a healthy running process.
