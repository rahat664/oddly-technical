# Step 4C research discovery

Run `pnpm run research:discover -- <job-id>` (or `research:auto`) for a job running at research. The command persists its result and never advances the job to script generation.

`config/research-discovery.yaml` defines the round, query, result, fetched-source, LLM and network budgets. Existing fetched sources count toward the per-job source limit. LLM attempts, including retries in extraction and verification, share one discovery budget. Search requests and source HTTP requests (including redirects) share the external-network budget. Planning and ranking use no LLM calls.

The default provider is `none`. A job needing discovery fails clearly until a provider is configured. A job whose current verification passes needs no discovery provider. Tests use a deterministic in-process provider and mocked DNS/HTTP.

## Configuring a provider

Core code depends on `DiscoveryProvider`, not an engine. Available kinds are `none`, `json_endpoint` and `searxng`. The default remains `none` until you configure a running service.

### Local SearXNG

With Docker Desktop running, place this `compose.yaml` in a separate local service directory and run `docker compose up -d`:

```yaml
services:
  searxng:
    image: docker.io/searxng/searxng:latest
    ports:
      - "127.0.0.1:8888:8080"
    volumes:
      - ./config:/etc/searxng
      - ./data:/var/cache/searxng
```

This adapts the [official container installation](https://docs.searxng.org/admin/installation-docker.html) to bind the host port only to loopback. In the generated `config/settings.yml`, add `json` to the existing `search.formats` list, preserving other settings:

```yaml
search:
  formats:
    - html
    - json
```

Restart with `docker compose restart searxng`. SearXNG requires JSON to be enabled; otherwise a JSON search can return HTTP 403. See the [official Search API](https://docs.searxng.org/dev/search_api.html).

Set the harness's `config/research-discovery.yaml` provider:

```yaml
provider:
  kind: searxng
  endpoint: http://127.0.0.1:8888
```

Then run `pnpm run research:discover -- <job-id>`. No paid API key is needed by this adapter. SearXNG's upstream engines are managed in its own configuration.

The adapter requests `GET /search?q=...&format=json&language=en`. Trusted code limits accepted results to `max_results_per_query`, preserving upstream order. It accepts at most 1,000 raw result entries per response and enforces the existing response-byte limit while streaming. Invalid result records are skipped; invalid envelopes/JSON are rejected. Snippets are navigation metadata and never become fetched page content or claim evidence.

The local HTTP path is available only for explicitly configured `localhost`, `127.0.0.1` or `[::1]` endpoints when `URL_security.localhost_HTTP.allowed` is true. DNS must resolve exclusively to loopback, connections use the validated address, and redirects must stay on `/search` at the same origin, including port. A discovered local URL does **not** gain fetch permission. Remote instances require HTTPS and the existing network allowlist; private-address DNS and unsafe redirects remain blocked. No security-policy edits are performed automatically.

An unreachable instance produces an actionable provider message and the stop reason `provider_unavailable`. Successful searches returning no usable results produce `no_results`; duplicate or low-value results produce `no_new_candidates`. Malformed responses have `provider_invalid_response` in query audit records. Network and response-policy rejections have `provider_blocked_by_policy`. All failed queries lead to `provider_unavailable`, not a fabricated empty success. Existing query, source, round and network budgets apply, including local requests and redirects.

### Generic HTTPS JSON endpoint

The included `json_endpoint` adapter uses this contract:

```yaml
provider:
  kind: json_endpoint
  endpoint: https://your-reviewed-search-service.example/search
```

The example host is a placeholder, not an approved host. A human must separately approve the endpoint in `security-policy.yaml`; setting this config does not grant network permission. The adapter issues `GET <endpoint>?q=<encoded query>&limit=<n>` and expects:

```json
{"results":[{"url":"https://example.org/document","title":"Document title","snippet":"Optional navigation excerpt","rank":1}]}
```

Serve `application/json`. Result count must not exceed the requested limit. The adapter uses the same HTTPS, pinned-DNS, redirect, MIME, timeout and response-size protections as source fetching. It does not implement authentication; provider-specific credential handling belongs in a separately reviewed adapter, never in prompts, query URLs or discovery logs. There is no paid-service dependency.

## Decisions and audit

Queries are deterministic and target current verification blockers: original records for numerical traceability, current official documentation for freshness, and counterclaim/limitation queries before the gate passes. Ranking uses scoped authority hints, relevance, purpose, provider rank, seen domains and syndication risk. Hints and snippets are navigation metadata only; actual source content must pass extraction and verification.

Unknown domains remain `approval_required`; unsafe URLs remain `blocked_by_policy`. A reviewed authority entry does not authorize a fetch. Candidate decisions are immutable. Later fetch/extraction outcomes are appended to `research_discovery_actions`, so initial decisions remain auditable. Pending allowed candidates carry into subsequent rounds; pages already attempted or fetched are not repeatedly researched. Approval-only candidates may be reconsidered in a new run after a human changes policy.

`research_discovery_rounds` records counts, remaining gate blockers and the last completed verification run ID. If a budget interrupts extraction or verification, that ID may precede the incomplete work; the run's stop reason and usage report exhaustion. Discovery does not manufacture a passing gate for incomplete work. Query/candidate tables contain navigation data; events contain IDs, counts and controlled reasons, not source pages.

Stops include gate passed, no results, no new candidates, approval required, unavailable provider, and round/source/LLM/network budgets. Ctrl+C stops new work and records a terminal interruption. An abruptly killed process can leave a `running` audit record; a second concurrent run is rejected rather than overwriting it.

## Schema

Authority history already occupies v10 in this codebase. Discovery is v11; stored-source blocker reviews add v12, and detailed targeted observation kinds add v13. `pnpm run db:migrate` uses the existing migration/backup flow; a v9 database migrates through v10, v11, v12 and v13. Existing research and verification histories are preserved. The discovery tables are empty on migration; no queries, searches or network-policy changes occur during migration.

## Stored-source blocker resolution

Before searching, discovery ranks readable, already-fetched Tier A/B sources against unresolved blockers and reviews their stored content. Configure `max_targeted_extractions` (default 3 per discovery cycle) and `max_targeted_chunks` (default 2 per attempt). This consumes the existing LLM budget and no source-fetch/network budget. A duplicate candidate may trigger the same local review when discovery identifies a useful source missed by lexical prioritization. It remains a duplicate; repeated source/hash/group reviews within the cycle are skipped and audited.

Targeted attempts preserve verbatim evidence offsets, source hash, target verification/group, purpose and trigger in append-only tables. They supplement general extraction; they never replace its claims. The extraction seeks support, qualifications, scope restrictions and counterevidence. An independent semantic review proposes a relationship; trusted verification checks exact anchors, current scoped A/B authority, freshness, confidence and explicit opposition before applying a resolution. Missing support, lower typical values or different numerical denominators alone do not disprove a claim.

Numerical blocker reviews select bounded contiguous windows around percentages, units, denominator terms and nearby qualifiers such as `however`, `total`, `only`, `example`, `ratio` and `represents`. Targeted observations retain a detail kind such as `direct_support`, `qualification`, `scope_mismatch`, `denominator_mismatch`, `unit_mismatch` or `contradiction`; the database’s conservative evidence kind remains compatible with existing v12 rows. An empty or malformed proposal cannot manufacture evidence, while a valid anchored deterministic context window can still be sent to the semantic reviewer.

Unsupported wording can receive a `contradicted` or `scope_mismatch` resolution and `removable` publication relevance. Original claims, extraction rows and core reasons remain auditable. This omits the proposition; it does not verify a replacement numerical claim. Equally authoritative direct support keeps the conflict unresolved and requires review. Weak D/E evidence cannot override A/B evidence; sensitive claims cannot be automatically removed. Future verification recomputes decisions against current source hashes and authority.

The gate evaluates the remaining core propositions and still requires at least one valid core group. A local pass stops before provider configuration/search/domain approval. CLI and persisted discovery results report reviewed sources, targeted attempts, observations, locally cleared blockers and whether external discovery was required. Schema v12 also records per-run resolutions and unresolved targeted conflicts; existing production history is preserved by migration.
