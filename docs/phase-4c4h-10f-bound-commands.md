# Phase 4C.4H.10F: bounded command contracts

This document describes two narrowly bound entrypoints. **Neither entrypoint was run against live services during implementation.** A live invocation requires separate, explicit user authorization; the CLI confirmation flag is an additional accidental-execution safeguard, not authorization by itself.

## Readiness-only command

The command is `src/cli/phase-4c4h-readiness.ts`, exposed as `pnpm run phase:4c4h:readiness`. It requires all of `--phase-id`, `--attempt-id`, `--job-id`, `--stage-run-id`, `--database-path`, `--artifact-root`, and `--ledger-path`, plus `--confirm-live-provider-requests`. Values are restricted in code to the existing Phase 4C.4H attempt, job, active research stage-run, isolated paths, and canonical ledger; it has no production fallback. Before opening a DB it verifies each exact path exists, resolves to itself rather than a symlink target, has the expected file/directory type, and does not overlap production/shared storage.

The command is no-spawn: it only uses read-only Windows listener/process metadata and refuses a free, unknown, or incompatible listener. An exact configured llama-server process match is necessary but is not readiness. Once the isolated approval/stage/seed checkpoint and listener identity pass, the shared LLM client sends at most one `GET /health`, then (only after health succeeds) one `GET /v1/models`. Both are phase-ledger and per-run admitted before transport; redirects fail rather than silently causing unmetered hops. There is no polling, retry, smoke-test inference, POST, server spawn, restart, or termination. The response explicitly says inference was not tested. Provider unavailability or a model-alias mismatch is a stop condition.

## Phase-bound research command

The command is `src/cli/phase-4c4h-research.ts`, exposed as `pnpm run phase:4c4h:research`. It requires the same exact binding arguments and `--confirm-live-research`. It invokes the existing `runResearchStage()` once, with the existing discovery service and its normal ranking, permissions, extraction, verification, and stage transitions. The supplied execution config is one round and at most three source-fetch attempts; configured network, timeout, source, and evidence controls are not widened. The existing 64-call per-process/run budget and canonical 128-call durable phase ceiling remain in effect. A fetch attempt may still entail multiple network transactions through allowed redirects or transport behavior; the secure fetcher and DENSO host guard govern those hops.

The runner explicitly supplies the durable ledger and enables the existing fresh per-discovery-invocation DENSO guard. The guard is created by `discoverJobResearch()` against that operation’s newly generated run identity; it is not reused from historical discovery. The research command does not run research validation. If the existing stage service saves a valid handoff, its normal transition may leave the job at `research_validation`; that is not validation execution. No script or later stage is called.

An exclusive lock under the isolated artifact root prevents concurrent use of this runner; stale locks fail closed and require human inspection. Separately, the discovery service now serializes its active-run check plus run-row insertion in one immediate SQLite transaction, covering concurrent callers that use other existing entrypoints too.

## Budget behavior across processes

The phase ledger is durable and shared across readiness and research CLI processes. It includes the historical reconciliation and is authoritative for the 128 aggregate ceiling. The existing `researchBudget` 64-call counter is in-memory for one process execution; it does **not** persist from a readiness CLI process into a later research CLI process. Each command still applies its own 64 per-run guard, while the durable phase ledger prevents aggregate overrun. No claim is made that the per-run counter is a shared 64-call cap across those separate commands.

Opening the canonical ledger for phase-bound use validates existing tables, columns, required triggers, and allowance without creating a missing file, executing schema DDL, inserting a budget row, or migrating it. A missing or malformed ledger fails closed. Actual provider admissions/outcomes remain the only authorized writes during a separately authorized live run; no ledger was changed in this phase.

## Future authorization and invocation boundary

The following are command shapes for documentation only and are **NOT AUTHORIZED IN PHASE 4C.4H.10F**:

```text
pnpm run phase:4c4h:readiness -- --phase-id 4C.4H --attempt-id <existing-attempt> --job-id <existing-job> --stage-run-id <existing-research-stage-run> --database-path <exact-isolated-database> --artifact-root <exact-isolated-artifact-root> --ledger-path <canonical-phase-ledger> --confirm-live-provider-requests

pnpm run phase:4c4h:research -- --phase-id 4C.4H --attempt-id <existing-attempt> --job-id <existing-job> --stage-run-id <existing-research-stage-run> --database-path <exact-isolated-database> --artifact-root <exact-isolated-artifact-root> --ledger-path <canonical-phase-ledger> --confirm-live-research
```

Those commands must not be run until the user separately authorizes provider readiness and, only after that succeeds, one research invocation. Passing flags cannot authorize action. No readiness or research command was executed as part of this phase.

## Artifact provenance note

Current files under the shared artifact root are distinguished from the 33 production-registered artifacts by the production artifact registry’s stored paths. Earlier reported aggregate counts were 48 unregistered files (30 WAV, 18 TXT); the latest observed aggregate is 59 (31 WAV, 22 TXT, 6 PNG). Aggregate counts alone do not establish eleven file additions. No historical per-file manifest was found in the repository’s available phase documentation/output search, so exact additions, removals, renames, or modifications cannot be proven from the old inventory. This implementation does not register or alter shared files.
