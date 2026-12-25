# Research validation pipeline

The research stage produces an immutable `ResearchStageOutput` manifest. The
`research_validation` stage is a deterministic, database-only trust boundary:

```
research -> ResearchStageOutput -> research_validation
         -> bounded script-safe evidence packet -> script_generation
```

Validation binds to the exact completed research stage run and its research and
verification IDs. It checks those references, the passing persisted gate, the
verified group membership, source authority, and exact persisted evidence
excerpts. It selects one representative claim per verified group using stable
ordering (verified claim status, importance, source ID, claim ID), and excludes
removable, disputed, rejected, or otherwise ineligible groups and claims. The
removable QR 50% claim therefore cannot enter the packet.

No web search, source fetch, SearXNG call, LLM call, extraction, regrouping, or
contradiction analysis runs in this stage. Research history remains the source
of truth; the strict `ResearchValidationOutput` is the compact input contract
for the future script-generation stage.

The runner is restart-safe. If output is already present on the active
`research_validation` attempt, it is parsed and revalidated without rebuilding
or overwriting it, then the normal stage transition advances to
`script_generation`. Invalid or cross-job references fail safely and cannot
advance the pipeline.

Run the thin CLI with:

```text
pnpm run pipeline:research-validation -- <job-id>
```

Script generation is intentionally not implemented here; it must consume the
successful validation output rather than querying arbitrary research claims.
