# Phase 4C.4H isolated script-generation runner

The supported phase-bound entrypoint is `pnpm run phase:4c4h:script`. It is separate from the ordinary `pipeline:script` command and targets only the fixed Phase 4C.4H attempt, job, existing script-generation stage-run, isolated database, artifact root, and script-specific ledger. The ordinary package command rejects this protected job before importing its database-opening CLI.

The canonical script ledger is:

`D:\OddlyTechnical\harness\data\phase-ledgers\phase-4c4h-script.sqlite`

It is distinct from `phase-4c4h.sqlite`. Runtime execution opens an existing ledger and verifies its schema, integrity, exact identity, and 128-attempt allowance; it never creates or repairs the file. One-time creation is a separate, explicit operation using `pnpm run phase:4c4h:script-ledger:init` with all the same exact binding arguments and `--confirm-create-script-ledger`.

## Budget and failure semantics

Every shared-client HTTP attempt made inside the bound async execution context obtains a unique durable admission in an immediate SQLite transaction before transport. Model-list readiness checks, inference POSTs, structured-output retries, and transport retries are counted as distinct attempts. Redirect following is disabled for inference POSTs so a redirect cannot create an unadmitted second transaction. A failed request remains consumed. A crash after admission leaves an unresolved consumed record.

The invocation row is atomically claimed before the writable isolated database is opened for stage execution. A claimed, failed, completed, or recovery-required invocation cannot be claimed again. A crash does not release or steal the claim; manual recovery requires a separate explicit decision. Missing, invalid, or mismatched ledgers fail before provider transport.

The script invocation has a hard 128-attempt safety ceiling, enforced by durable admission before every provider HTTP transport. This ceiling is not a completion guarantee: an unusually failure-heavy invocation may exhaust the budget and fail. Every admitted failed or interrupted request remains consumed, and the claimed invocation cannot be replayed automatically. Existing retry, quality, grounding, duration, and candidate limits are unchanged. Budget exhaustion is not treated as a successful script result.

## Future command contract

The following examples are **NOT AUTHORIZED IN PHASE 4C.4H.10J.1** and must not be run without separate authorization. Script-ledger initialization requires its own authorization before live script execution.

```powershell
pnpm run phase:4c4h:script-ledger:init -- `
  --phase-id 4C.4H `
  --attempt-id 4a42dbdb-121f-4944-8208-86f58c7ba2df `
  --job-id 2f41f11c-bb62-479e-8d82-6f587ce18c94 `
  --stage-run-id 7fb54fdf-38ae-4ff9-8719-46a48ff69879 `
  --database-path "D:\OddlyTechnical\harness\data\phase-runs\phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df\harness.sqlite" `
  --artifact-root "D:\OddlyTechnical\harness\data\phase-runs\phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df\artifacts" `
  --script-ledger-path "D:\OddlyTechnical\harness\data\phase-ledgers\phase-4c4h-script.sqlite" `
  --confirm-create-script-ledger
```

After separate initialization authorization, and only after a further live-generation authorization, the corresponding execution command is:

```powershell
pnpm run phase:4c4h:script -- `
  --phase-id 4C.4H `
  --attempt-id 4a42dbdb-121f-4944-8208-86f58c7ba2df `
  --job-id 2f41f11c-bb62-479e-8d82-6f587ce18c94 `
  --stage-run-id 7fb54fdf-38ae-4ff9-8719-46a48ff69879 `
  --database-path "D:\OddlyTechnical\harness\data\phase-runs\phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df\harness.sqlite" `
  --artifact-root "D:\OddlyTechnical\harness\data\phase-runs\phase-4c4h-4a42dbdb-121f-4944-8208-86f58c7ba2df\artifacts" `
  --script-ledger-path "D:\OddlyTechnical\harness\data\phase-ledgers\phase-4c4h-script.sqlite" `
  --confirm-live-script-generation
```

The runner invokes only the existing script-generation service. It does not run research, validation, approval, voice, asset, render, or publishing stages. The normal script-approval boundary remains mandatory. The only eligible factual input is the one claim explicitly passed by the persisted research-validation output. The existing Creator Voice, hook scoring, deterministic candidate selection, grounding review, and editorial checks are not changed.

No output should be interpreted as approved or factually complete until a human reviews the persisted result and uses the normal approval workflow.
