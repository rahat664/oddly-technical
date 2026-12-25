# Grounded script generation

The Step 5A boundary is:

```
research_validation -> ResearchValidationOutput.scriptEvidence
                    -> deterministic grounding checks
                    -> local semantic support review
                    -> immutable script_generation output
                    -> script_approval
```

`ResearchValidationOutput` is the only factual research input contract. The
generator receives claim IDs and their exact persisted evidence excerpts from
that packet. It never reads arbitrary research claims, discovery results,
search snippets, source documents, or excluded groups.

Trusted code validates claim references, section structure, exact narration
assembly, word count, and numeric traceability. A bounded local LLM review then
classifies cited factual segments as supported, overclaimed, unsupported, or
ambiguous. Only supported segments can be saved. Rhetorical transitions may
have no claim IDs; factual or numeric statements may not.

The output is immutable and bound to the immediately preceding completed
research-validation stage run. A retry reuses a valid saved output without
calling the LLM again. Failed attempts remain subject to the normal stage
retry architecture, and no network, discovery, source fetch, or publishing
operation occurs here.

Run the thin CLI with:

```text
pnpm run pipeline:script -- <job-id>
```

The stage stops at `script_approval`; approval is never automated.

If a human rejects a script approval, the dedicated rework operation preserves
the rejected approval and immutable script, closes that approval stage run, and
creates the next `script_generation` attempt:

```text
pnpm run script:rework -- --id <job-id>
pnpm run pipeline:script -- <job-id>
```

Rework keeps the original research-validation binding. A rejection note is
bounded editorial feedback only; it is never added to the factual evidence
packet.

New script attempts use version 2 output records. They retain bounded hook and
script candidate scores, deterministic penalties, and the selected candidate
alongside the same Step 5A grounding result. Factual eligibility is always a
hard gate; editorial scores cannot make an unsafe candidate eligible. Version 1
records remain readable and immutable for historical lineage.
