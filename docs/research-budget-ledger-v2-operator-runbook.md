# Research budget ledger and v2 operator runbook

This is an implementation guide. It does not authorize or perform a production migration,
policy approval, activation, stage-run reconciliation, or research retry.

## Accounting contract

Every outbound chargeable LLM HTTP attempt is reserved in
`research_stage_budget_calls` immediately before transport. Its stage-run and discovery
identities, operation, source (when known), provider, model, and admission time are
immutable. HTTP errors and transport failures receive an immutable failed/interrupted
outcome, but remain charged. If the process stops before outcome persistence, the
reservation remains charged as an unresolved/uncertain call. An administrator may
append an audited `uncertain` outcome; this never releases the reservation.

Reservations are serialized with an immediate SQLite transaction. The global stage-run
ceiling and the operation-specific ceiling are checked independently. Retries and new
discovery processes use the same ledger bound to the exact `research` stage-run ID.
Extraction reuse remains allowed only through the existing source-hash, prompt-version,
model, and evidence-integrity checkpoint checks.

## Migration boundary

The additive migration requires an interactive authenticated local administrator, a
verified backup, SQLite integrity/foreign-key checks, and the exact confirmation phrase
printed by the CLI. It reconstructs historical charged calls only from immutable
discovery snapshots that identify a research stage run and contain usage telemetry. A
live discovery or missing stage-run identity that could overlap an active research run
causes the audited migration to abort without changing the database. If a terminal
discovery lacks usage but binds to an exact still-open stage run, it is retained in the
immutable `research_budget_historical_unreconciled` ledger with its snapshot hash and
`charge_applied=0`; that exact stage run is quarantined from further budget consumption
until usage is reconciled from durable evidence. Other independently reconciled stage
runs remain usable. Closed stages with missing usage are recorded as unresolved history.
Original discovery/audit records remain untouched. Counters are never reset to make the
migration pass. The status command lists quarantined runs and snapshot hashes.

From the repository root, the separate migration command is:

```powershell
pnpm run operator:research-budget:migrate:audited
```

The migration adopts current v1 limits only: 64 global LLM attempts and 8
`source_extraction` attempts per research stage run. It does not create or activate v2.

## Policy v2 governance

After migration, an authenticated administrator can inspect status and create a v2
draft. Draft creation prints the exact definition and SHA-256. The administrator must
review that definition, approve its exact hash, and separately activate it with the
hash-bound confirmation prompt. Public publishing and schedules are outside this
policy.

```powershell
pnpm run operator:research-budget:policy -- status
pnpm run operator:research-budget:policy -- create-v2 --rationale "Document the bounded extraction allowance for the existing evidence workload."
pnpm run operator:research-budget:policy -- approve --id <policy-id> --version <version> --sha256 <definition-sha256> --rationale "I reviewed and approve this exact v2 budget definition."
pnpm run operator:research-budget:policy -- activate --id <policy-id> --version <version> --sha256 <definition-sha256> --rationale "Activate the approved 16-call extraction ceiling."
```

V2 keeps the global ceiling at 64 and changes only `source_extraction` from 8 to 16.
It applies to new stage runs after activation. To apply it to the existing active
airplane-window research stage run, an administrator must then explicitly reconcile
that stage run:

```powershell
pnpm run operator:research-budget:policy -- reconcile --stage-run-id ef3fa065-923c-4c3a-8811-08d3ded11f09 --id <policy-id> --version <version> --sha256 <definition-sha256> --rationale "Apply approved v2 to this active run while preserving every reconciled charge."
```

Reconciliation appends a policy binding and retains all historical call rows. Based on
the last read-only incident snapshot, this run had 8 extraction attempts and 9 global
LLM attempts. If that snapshot is confirmed by migration, v2 would leave at most 8
extraction attempts and 55 global attempts. The migration status command must be used
to confirm actual ledger totals before rework.

Rollback activates a previously approved policy for future stage runs. Existing runs
remain bound to their recorded version unless explicitly reconciled. `pause` blocks new
LLM reservations; `resume` only clears that operational pause and does not change
budgets. All governance actions are append-only audited.

## Recovery order for the airplane-window job

1. Complete the audited ledger migration and review its reconciliation report.
2. Review and explicitly approve the exact v2 definition hash.
3. Explicitly activate v2.
4. Explicitly reconcile the current stage run to v2 and inspect its durable totals.
5. Resume the same research job. Existing valid extraction checkpoints can be reused;
   unverified claims still require a separate verifier pass and remain unverified until
   that pass succeeds.

Do not clone the job, clear counters, skip verification, or publish/enable schedules as
part of budget recovery.
