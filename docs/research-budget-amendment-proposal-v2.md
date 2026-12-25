# Research budget amendment proposal v2

Status: **DRAFT — requires policy-owner review and explicit activation**

This proposal does not change the active `config/research-discovery.yaml`, reset a
job's counters, or authorize a production retry.

## Proposed bounded change

Keep the research-stage-run LLM ceiling at 64 and all network, source-count,
source-permission, freshness, independence, and verification rules unchanged. Raise
only the `source_extraction` operation ceiling from 8 to 16 **cumulatively for the
same research stage run** in a new versioned budget policy, after the owner approves
the exact policy hash. The existing eight calls remain charged; the proposed remaining
allowance would be eight, not a fresh sixteen. Sixteen accommodates the two already
scoped priority documents when each needs up to eight outbound extraction/review/retry
requests. It is not an allowance to add sources, relax evidence verification, or
repeat failed calls without bound.

The current incident establishes that one 10,718-character source selected three
chunks and produced two source-anchored claims after eight outbound calls. The same
run had fetched a second permitted priority source but exhausted the extraction
operation allowance before extracting it. The recorded request telemetry is
aggregate-only, so it cannot attribute each of the eight outbound calls to a unique
chunk/review/retry. That missing per-request attribution and a durable stage-run budget
ledger must be added before this amendment is activated. Today operation counters live
in the discovery invocation; a fresh invocation would otherwise reset them, which is
not acceptable for this recovery.

## Activation controls required

Before activation, the policy owner must:

1. Review this scope and the immutable active research/source policy.
2. Approve a versioned policy containing a cumulative stage-run `source_extraction`
   ceiling of 16, bound to its canonical SHA-256 and effective date.
3. Confirm the unchanged global ceiling of 64 and the unchanged operation ceilings
   for verification, discovery, and other work.
4. Require every discovery run to persist the exact approved budget-policy ID, version,
   and hash in its immutable config snapshot, while accounting usage against the same
   research stage-run ledger across retries/restarts.

Until those controls exist and are activated through the authorized governance path,
the production value remains 8. No per-job override, counter reset, or retry is
authorized by this proposal.

The durable accounting definition charges each outbound provider attempt before
transport, including provider HTTP errors, transport failures and interrupted or
uncertain outcomes. An attempt whose outcome was not persisted remains charged.
Retrying is a new provider attempt and consumes another unit. Historical totals are
imported only from immutable usage snapshots with exact research-stage-run attribution;
if attribution or usage is missing, the audited migration aborts for review rather than
assuming zero.

The migration distinguishes closed historical stage runs from the active recovery run.
Closed legacy records that lack request-level usage are preserved by hash in an
immutable unreconciled ledger and cannot be resumed under those old stage-run IDs. If
usage is missing or unattributable for the active stage run, migration aborts and the
job remains stopped for explicit review.

After activation, a new research stage run binds to v2 automatically. Applying v2 to an
already active stage run requires a separate, authenticated administrator reconciliation
that appends a policy binding while retaining its complete existing call ledger. For the
airplane-window stage run, the last read-only telemetry snapshot showed 8 extraction and
9 global LLM calls; if the audited migration confirms those totals, reconciliation
permits no more than 8 additional extraction calls and 55 additional global calls. The
stage run must not resume until migration and explicit policy actions are complete.
