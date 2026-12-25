# Autonomous production foundation

The autonomous production worker is an opt-in, local process. It is separate
from the Operator API and does not start automatically. Its production schema
is installed only by the audited command:

```powershell
pnpm operator:autonomous-production:migrate:audited
```

That command requires the local administrator login, creates and verifies a
SQLite backup, displays the exact migration scope, and waits for the typed
confirmation `MIGRATE AUTONOMOUS PRODUCTION SCHEMA`. It applies additive
tables only. It is not run by application startup.

The default database configuration has scheduling disabled, an Asia/Dhaka
09:00 schedule, a daily ceiling of one Short, a missed-run policy of
`hold_for_review`, automated editorial approvals disabled, and provider
publication disabled. Creating a policy does not approve it. Approving a
policy does not enable scheduling. Enabling the scheduler requires a separate
authenticated administrator action and an approved policy. The worker itself
also requires `AUTONOMOUS_PRODUCTION_WORKER_ENABLED=true` at process launch.

## Current scope

The worker uses the existing daily topic-intelligence service, its local LLM
candidate generation/evaluation, candidate history de-duplication, and the
existing `createJob()` and `startPipeline()` services. It creates standalone
Short jobs and starts them in the existing orchestration and stage-execution
pipeline. An independently approved and explicitly activated machine editorial
policy may make immutable, stage-run-bound decisions at topic and script
approval gates. Those decisions use the machine identity and a separate
append-only decision/audit store; they never create or impersonate human
approval records. A held or incomplete evidence decision stops the job.

The machine editorial runtime defaults OFF. Activating it requires an active
administrator, a previously approved policy version, and a separate audited
activation. The policy cannot authorize publication. Research candidate source
reviews remain subject to the existing exact URL and authority controls. A
candidate outside the reviewed network allowlist still requires operator
review; machine topic/script approval does not grant network or source trust.

After research and the machine topic/script gates pass, orchestration invokes
the existing script, narration, visual planning/acquisition, rendering,
caption, render-QA, and artifact-registration adapters. Final human editorial
approval remains in the ordinary state machine. A job is not reported as
complete unless the existing pipeline has persisted the required artifact and
passing QA evidence.

The Phase 6B machine editorial runtime and stage-decision tables are additive
schema extensions. They are not applied automatically at startup. Production
remains unavailable for this feature until the existing audited autonomous
production migration is reviewed and run by an authorized operator. This
implementation task did not run that migration or activate production policy.

The existing evaluator has audience-curiosity scoring, but it deliberately
keeps `historical_channel_fit` and `demand_or_trend` neutral until evidence is
available. This repository currently has no imported audience analytics
snapshot store. Historical performance-driven topic optimization therefore
remains blocked until an audited analytics ingestion path supplies comparable
platform and format data. The worker does not invent analytics.

Long-form documentary production is not scheduled because the current
generation duration policy and renderer do not support the requested 7–8
minute landscape format. Repurposed Shorts are not scheduled because the
parent-video clipping/vertical reframing workflow is not implemented. The
queue/publishing modes are not evidence that these production generators
exist.

## Local Windows operation

After the separately reviewed schema migration and policy setup, an operator
may start the worker manually from the repository root:

```powershell
$env:AUTONOMOUS_PRODUCTION_WORKER_ENABLED = "true"
pnpm operator:autonomous-production:worker
```

The worker checks the database schedule and approved policy, obtains a durable
SQLite lease, and writes heartbeat/poll status. It exits when the schedule is
disabled or emergency-paused. Stop it with Ctrl+C; SIGINT/SIGTERM waits for an
active local topic-discovery/job-creation transaction to settle and releases
the lease. A crashed process leaves a lease that another worker can reclaim
after expiry. If a discovery run was interrupted, it is held for review and
is not repeated, preventing duplicate candidate/job creation.

The daily schedule is stored in the configured IANA time zone and converted
to UTC. A late/missed run is held for operator review; startup does not
immediately catch up. A sleeping, shut down, or offline computer cannot run
the local worker. On wake/restart, a missed run is held rather than dispatched
as a catch-up. No Windows service or Task Scheduler entry is installed by the
application.

The worker and orchestration path only perform local production. They do not
access YouTube/Facebook credentials, make provider requests, create publishing
queue entries, upload media, schedule publication, or publish content.

## Phase 6B isolated render attempt

The real local-only attempt used a disposable database and artifact root. The
local topic evaluator and research discovery ran, then the existing research
source policy held the job because relevant discovered candidates required
exact operator approval. The policy-authorized list did not include the
candidate domains. No candidate source was fetched, no script or narration was
generated, and no render, QA result, registered artifact, or MP4 was produced.
No allowlist or source-authority policy was broadened to force the render.
