# Research pipeline integration

The pipeline remains ordered as:

`topic_evaluation -> topic_approval -> research -> research_validation -> script_generation`

After topic approval, `pipeline:research` calls `runResearchStage()`. The
runner invokes the same autonomous Step 4C orchestration used by
`research:discover`; the CLI does not duplicate discovery, fetching,
extraction, verification, or blocker-resolution logic.

When the research gate passes, the runner saves a compact immutable research
stage manifest containing the discovery run ID, verification run ID, passing
gate, group IDs, counts, policy/rules versions, and completion time. Source
corpus text, snippets, prompts, and full verification snapshots remain in the
normalized research tables.

The transition gate in `stages.ts` validates this manifest and independently
checks that its discovery and verification runs belong to the job, are
completed, and still have a passing persisted verification summary. Caller
supplied booleans cannot authorize advancement. A valid manifest advances only
through the normal stage transition, completing `research` and starting
`research_validation`; this step does not implement validation or script
generation.

Blocked research preserves all discovery history, writes no successful stage
output, and leaves the job at `research`. Operational failures use the
existing failed-stage/retry path. A crash after manifest persistence is
restart-safe: a retry validates the existing manifest and advances it without
rerunning discovery or overwriting the output. Malformed or stale referenced
history fails safely.

Run the integrated stage with:

`pnpm run pipeline:research -- <job-id>`

The diagnostic command `pnpm run research:discover -- <job-id>` remains
available for standalone research orchestration diagnostics.
