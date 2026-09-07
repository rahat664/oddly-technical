# 1. Executive Summary

**Repository root: `D:\OddlyTechnical\harness`**

**Overall completion: 12%**

The project currently implements a **CLI-based topic evaluator and early research workflow**, supported by SQLite jobs, stage tracking, approval records, and extensive YAML policy documents.

It can:

- Create and track content jobs.
- Start and manually advance pipeline stages.
- Record human approval decisions.
- Ask a local Qwen model to evaluate a supplied topic.
- Fetch a manually supplied research URL and preserve its extracted text and metadata.
- Extract claims using the local model and check that evidence excerpts occur in the source.

It **cannot currently generate a Reel or long-form video**. Script generation, scene planning, assets, narration, subtitles, and rendering have no executable implementations.

**Runnable status:** TypeScript checking passes, installed dependencies load, and database operations work in memory. However, live inference currently fails because the configured local server is unavailable. The default entry point only prints `Oddly Technical Harness`.

**Milestone:** Topic evaluator MVP with initial research-source and claim-extraction functionality.

**How the percentage was calculated:** I assigned implementation scores to your 17 capability areas, giving them equal weight. Their scores total 200 out of 1,700, or **11.8%, rounded to 12%**. Policies and declared stage names receive little or no implementation credit. This measures progress toward the complete requested system, not the amount of documentation written.

No project files were modified, created, deleted, renamed, or formatted during the audit. No packages were installed, and no commits or pushes were attempted. This Markdown report was subsequently created at the user's request.

# 2. Current Architecture

The implementation is a **TypeScript ESM application running on Node.js**, with independent CLI commands rather than an application server or automated worker.

| Area | Actual implementation |
|---|---|
| Runtime | Node.js ≥24; installed version `24.20.0` |
| Language | TypeScript with strict checking |
| Package manager | pnpm; installed version `12.3.4` |
| CLI execution | `tsx` |
| Validation | Zod |
| Configuration parsing | `yaml` |
| Database | `better-sqlite3`; SQLite |
| HTML extraction | Cheerio |
| LLM transport | Native `fetch` to a local OpenAI-compatible endpoint |
| UI/API server | None |
| Renderer/TTS adapters | None |

**Entry points**

[package.json](package.json) exposes job, stage, approval, evaluation, and research commands.

[src/index.ts](src/index.ts) contains only:

```ts
console.log("Oddly Technical Harness");
```

`pnpm dev` therefore does not start a dashboard, scheduler, or pipeline.

**Database**

[src/db/database.ts](src/db/database.ts) opens `data/harness.db`, enables WAL and foreign keys, and initializes schema version 3.

The database contains:

- `harness_meta`
- `jobs`
- `stage_runs`
- `artifacts`
- `approvals`
- `events`
- `research_sources`
- `research_claims`

**Actual execution flow**

```text
job:create
  → stage:start
  → topic:evaluate
  → topic_approval
  → approval:decide
  → stage:advance
  → research:add-source
  → research:extract-claims
```

After claim extraction, the job remains at `research`. There is no implemented research-validation executor.

The state machine also names later stages through `final_approval`, but those names do not dispatch production functions.

**Configuration**

Twelve YAML files contain detailed policies. `loadAllConfigs()` parses them and validates that their roots are nonempty objects.

The loader is wired into the health command. The evaluator, research functions, and database configuration do **not** consume these policies.

**External communication**

Actual network code consists of:

- Local LLM requests.
- Research-page HTTP fetching.
- A TCP availability check in the health command.

There are no implemented stock-media, YouTube, Facebook, or analytics API adapters.

# 3. Repository Structure

```text
D:\OddlyTechnical\harness
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── tsconfig.json
├── .gitignore
├── config/
│   ├── content-constitution.yaml
│   ├── strategy.yaml
│   ├── brand.yaml
│   ├── research-policy.yaml
│   ├── asset-policy.yaml
│   ├── voice-policy.yaml
│   ├── render-policy.yaml
│   ├── platform-policy.yaml
│   ├── analytics-policy.yaml
│   ├── security-policy.yaml
│   ├── providers.yaml
│   └── runtime.yaml
├── src/
│   ├── index.ts
│   ├── cli/
│   │   ├── health.ts
│   │   ├── db-init.ts
│   │   ├── job-create.ts
│   │   ├── job-transition.ts
│   │   ├── stage-start.ts
│   │   ├── stage-advance.ts
│   │   ├── approval-decide.ts
│   │   ├── topic-evaluate.ts
│   │   ├── research-add-source.ts
│   │   └── research-extract-claims.ts
│   ├── config/
│   │   ├── files.ts
│   │   └── loader.ts
│   ├── core/
│   │   ├── job.ts
│   │   ├── job-state.ts
│   │   ├── pipeline-stage.ts
│   │   ├── topic-evaluation.ts
│   │   ├── evaluate-topic.ts
│   │   ├── research-source.ts
│   │   ├── research-claim.ts
│   │   └── extract-research-claims.ts
│   ├── db/
│   │   ├── database.ts
│   │   ├── schema.ts
│   │   ├── jobs.ts
│   │   ├── stages.ts
│   │   ├── stage-output.ts
│   │   └── research-claims.ts
│   └── providers/
│       └── llm/
│           └── client.ts
├── schemas/                 Empty
├── data/
│   ├── harness.db           122,880 bytes
│   ├── backups/             Empty
│   ├── logs/                Empty
│   └── temp/                Empty
└── node_modules/            Installed dependencies
```

Important observations at audit time:

- There is **no README or separate documentation directory**.
- There are **no test files or test configuration**.
- There is **no `.env.example`** or equivalent setup example.
- There are **no repository service-launch scripts**.
- There is **no `dist/` output**.
- There are **no generated videos, audio files, subtitles, or image assets** inside this repository.
- There is **no `.git` directory**; Git does not recognize this location as a repository.
- Runtime schemas exist inside TypeScript files despite the empty `schemas/` directory.

The four runtime dependencies are all used. No clearly unused direct package dependency was found.

# 4. What Is Fully Implemented

These are completed **narrow components**, not completed production subsystems.

| Feature | Relevant files/functions | What it does | Evidence |
|---|---|---|---|
| Job creation | `src/db/jobs.ts` — `createJob()`; `src/core/job.ts` | Validates input, creates UUID jobs, records creation events transactionally | In-memory execution passed; three existing jobs |
| Basic job transition validation | `src/core/job-state.ts` | Defines allowed status transitions and rejects illegal transitions | Attempt to reopen a completed job was rejected |
| Pipeline initialization | `src/db/stages.ts` — `startPipeline()` | Starts a created job at `topic_evaluation`, creates a stage run and event | In-memory execution passed |
| Approval record handling | `decideCurrentApproval()` and approval checks in `stages.ts` | Records decisions and prevents ordinary stage advancement past a pending approval | Pending approval blocked; approved progression passed; two saved approvals |
| YAML loading | `src/config/loader.ts` | Loads all declared config files and rejects invalid/non-object roots | All 12 files loaded successfully |
| Topic output shape validation | `src/core/topic-evaluation.ts` | Strict fields, integer score 0–100, boolean approval, 1–3 reasons | Invalid score rejected; saved evaluation validated |
| Research claim shape validation | `src/core/research-claim.ts` | Strict claim/evidence fields, length limits, importance and confidence bounds | All eight saved claims validated |
| Evidence excerpt matching | `src/core/extract-research-claims.ts` | Checks whitespace-normalized evidence occurs in source text | All eight saved evidence excerpts matched |

**Boundary:** Evidence matching proves excerpt presence. It does not prove that the source is correct or that an excerpt logically supports every interpretation of a claim.

# 5. What Is Partially Implemented

| Feature | Completion | What exists | What is missing |
|---|---:|---|---|
| Local LLM integration | 70% | Real HTTP client, structured output, Zod validation, saved inference evidence | Running service, configurable connection, retries, timeout, fallback, model verification |
| Basic topic evaluator | 60% | Supplied-topic scoring, reasons, approval consistency check, database output, stage advancement | Calibrated scoring, config-driven rubric, rejection handling, regression tests |
| Full topic intelligence | 25% | Basic evaluator plus detailed strategy specification | Discovery, signals, dimension scores, originality/competition analysis, improved angles |
| Research/fact verification | 35% | URL fetching, source storage, claim extraction, excerpt checks | Automatic discovery, source quality/freshness, contradiction checks, semantic verification, research gate |
| Workflow infrastructure | 55% | Job/stage state, approvals, events, CLI commands | Actual stage dispatch, completion prerequisites, safe recovery, retries, concurrency ownership |
| Database/content history | 35% | Jobs, topic strings, stage outputs, research, approvals, events | Publishing records, angles/hooks/scripts, platform IDs, performance, repetition prevention |
| Brand profiles | 15% | Oddly Technical YAML, generic `brand_id` column | Profile registry, runtime selection, Neura profile, fonts/assets, prompt integration |
| Automated safety/quality | 20% | Structured validation, excerpt matching, normal approval-stage checks | Enforced policies, URL restrictions, production QA, output-bound approvals |

Relevant implementation files are in `src/core/`, `src/db/`, `src/providers/llm/client.ts`, and `src/config/`. Most missing behavior is described only in `config/`.

External TTS/ASR setup receives no credit as a harness module: the executable integration is absent.

# 6. What Has Not Been Implemented

Compared with your intended capabilities, the following major modules are absent:

- Automatic topic-candidate generation.
- Trend, competition, originality, and geographic-demand collection.
- Topic-angle improvement and automatic weak-topic rejection workflow.
- Full research dossier and fact-checking engine.
- Multiple-hook generation, scoring, and selection.
- Shorts/Reels script generation.
- Long-form script generation.
- Structured scene planning.
- Stock-image/video search and download adapters.
- Asset license enforcement and attribution generation.
- Motion-graphics generation.
- Local TTS invocation and audio artifact management.
- Subtitle timing and SRT/VTT generation.
- FFmpeg render orchestration.
- Audio mixing, background music, and caption burning.
- Video, text-overflow, logo, and CTA validation.
- Thumbnail and publication-metadata generation.
- YouTube/Facebook publishing adapters.
- Analytics collection or manual-import implementation.
- Learning and strategy recommendation execution.
- Dashboard, previews, and render-status UI.
- Production scheduler and automatic recovery.
- Neura-specific production profile.

These are documented extensively, but documentation is not runtime implementation.

# 7. Topic Intelligence Status

**Full module: approximately 25%. Basic evaluator: approximately 60%.**

The implemented evaluator is [evaluateCurrentTopic()](src/core/evaluate-topic.ts).

It:

1. Loads a job.
2. Requires `running/topic_evaluation`.
3. Sends the topic to the local LLM.
4. Parses and validates the response.
5. Requires `approved === (score >= 70)`.
6. Saves evaluation and provider metadata.
7. Advances to `topic_approval`.

**Actual output schema**

```text
topic: string, minimum length 3
score: integer, 0–100
approved: boolean
reasons: array of 1–3 nonempty strings
```

Extra fields are rejected.

**Actual prompt rubric**

- 0–39: weak.
- 40–59: usable but weak.
- 60–74: solid.
- 75–89: strong.
- 90–100: exceptional.

The prompt asks the model to consider curiosity, usefulness, factual-explainer potential, short-form suitability, global English audience fit, and explanation without clickbait.

**Requested dimensions versus implementation**

| Dimension | Actual status |
|---|---|
| Curiosity | Prompt instruction; no separate score |
| Relevance/audience fit | Prompt instruction; no measured evidence |
| Short-form potential | Prompt instruction |
| Trend potential | Not evaluated from real signals |
| Evergreen value | No explicit runtime scoring |
| Competition | Not implemented |
| Originality | No dedicated analysis or historical comparison |
| High-RPM geography relevance | Not implemented |
| Stronger angle suggestion | No schema field or generation step |
| Candidate generation | Not implemented |

**Documented scoring is not implemented**

`config/strategy.yaml` specifies ten weighted dimensions totaling 100:

- Curiosity: 20.
- Brand fit: 15.
- Short-form potential: 10.
- Originality: 15.
- Demand/trend: 10.
- Historical channel fit: 10.
- Target-market relevance: 5.
- Evergreen value: 5.
- Subscriber conversion: 5.
- Share potential: 5.

It also specifies penalties for repetition, weak sources, competition, copyright dependence, generic content, and weak payoff.

**None of those weights or penalties are consumed by the evaluator.**

There is also threshold drift: strategy candidate ranking specifies **65**, while executable evaluation uses **70**.

**Weak-topic handling**

A consistent low-score response still advances to human `topic_approval`. It is not automatically rejected, cancelled, or revised.

**Historical evidence**

One saved QR-code evaluation contains:

- Score: **95**.
- Approved: **true**.
- Three reasons.
- Provider: `llama.cpp`.
- Model metadata: `Qwen3-4B-Q4_K_M`.
- Recorded generation throughput: **22.64 tokens/second**.

Its JSON and schema passed audit validation.

**Tests:** No checked-in evaluator tests, scoring benchmark set, adversarial topics, or repeatability fixtures exist.

# 8. Local LLM Status

| Item | Finding |
|---|---|
| Runtime | Configured as `llama.cpp` with SYCL |
| Pinned build | YAML records `b10516`, commit `b95502ba9` |
| Request model name | Hardcoded `oddly-qwen3-4b` |
| Recorded underlying model | `Qwen3-4B-Q4_K_M` |
| Endpoint | Hardcoded `http://127.0.0.1:8080/v1/chat/completions` |
| Structured output | `response_format: { type: "json_object", schema: ... }` |
| Thinking | Disabled through `reasoning_effort: "none"` and `enable_thinking: false` |
| Output validation | Response-envelope Zod parsing, `JSON.parse`, task-specific Zod parsing |
| Token limits | Default 300; topic evaluation 250; claim extraction 900 |
| Timeout | None in the LLM client |
| Retry | None |
| Fallback | None implemented |
| Current inference | **Unavailable: connection refused** |

[client.ts](src/providers/llm/client.ts) handles non-success HTTP responses, empty content, malformed JSON, and schema failures by throwing errors. It does not automatically mark the corresponding stage failed.

**Hardware configuration**

YAML describes:

- Windows.
- Intel Core i5.
- 24 GB RAM.
- Intel Arc A380, 6 GB VRAM.
- SYCL device `SYCL0`.
- Initial context: 8,192 tokens.
- GPU offload attempt: 99 layers.
- F16 KV cache.
- One heavy job at a time.

These are configuration records, not resource controls implemented by the harness.

The configured server executable and GGUF file exist on this machine. `/health` and `/v1/models` both returned connection refusal, so the loaded model and active backend could not be verified.

YAML contains historical benchmark claims, including three structured-output passes. Those benchmark result files are absent from this repository.

# 9. Reel Generation Status

**The project cannot currently complete Topic → MP4.**

| Step | Status | Explanation |
|---|---|---|
| Topic input and evaluation | **PARTIAL** | Manual input exists and historical evaluation is saved. Automatic discovery is absent; current inference is unavailable |
| Script | **NOT IMPLEMENTED** | `script_generation` is only a stage name |
| Scene Plan | **NOT IMPLEMENTED** | No scene schema or generator |
| Assets | **NOT IMPLEMENTED** | No search/download adapter, asset manifest producer, or motion-graphics engine |
| Voice | **NOT IMPLEMENTED** | Kokoro configuration and external Python environment exist; no harness invocation |
| Subtitle | **NOT IMPLEMENTED** | No timing/alignment or SRT/VTT writer |
| Rendered MP4 | **NOT IMPLEMENTED** | FFmpeg is installed, but no renderer code or output exists |

The local-model dependency is currently unavailable; this does not establish that the evaluator code itself is broken.

The database contains **zero artifact records**. No MP4, WAV, SRT, or VTT files were found in the repository.

# 10. Long-form Video Status

What exists:

- `long_form` is accepted by `ContentTypeSchema`.
- Database jobs can carry that content type.
- YAML specifies 6–10 minute targets and a 5–12 minute soft range.
- Policies describe 1920×1080 output, narrative structure, thumbnails, and reuse for Shorts.

What does not exist:

- Long-form-specific execution.
- Outlining, scripting, or scene planning.
- Research-to-Shorts reuse.
- Chapters, titles, descriptions, or thumbnails.
- Long-form rendering.
- Long-form jobs or artifacts in the inspected database.

The current evaluator always asks about a **Shorts topic**, even if the job’s content type is `long_form`.

**Executable long-form module completion: 0%.**

# 11. Analytics / Learning Loop Status

| Capability | Status |
|---|---|
| YouTube Data API | Declared in provider YAML; no adapter |
| YouTube Analytics | Declared enabled in YAML; no executable integration |
| Performance database | No metric/snapshot tables |
| Retention metrics | Policy definitions only |
| Facebook analytics | Planned manual import; no importer |
| Automated strategy updates | No implementation |
| Feedback into topic scores | No implementation |

`analytics-policy.yaml` contains detailed metrics, confidence thresholds, comparison windows, retention hypotheses, and recommendation rules.

There are no collectors, importers, calculation functions, credentials integration, or persisted analytics data. An `enabled: true` flag in the provider document does not activate functionality.

# 12. Neura Brand Support Status

**Multi-brand production architecture does not exist yet.**

| Requirement | Finding |
|---|---|
| Oddly Technical profile | Yes: `config/brand.yaml` and constitution |
| Neura profile | No |
| Brand-specific tone | Oddly Technical documented; not loaded into generation |
| Profile selection | No |
| Generic brand storage | `jobs.brand_id` exists |
| CLI brand choice | Hardcoded to `oddly-technical` |
| Internal Neura UI excluded | Explicitly prohibited in YAML |
| Runtime exclusion enforcement | Absent |

The Oddly Technical profile defines dark backgrounds, white/muted text, cyan/blue accents, personality, and a tagline.

Font roles exist, but no actual font families or bundled licensed fonts are configured. Logo/watermark references point outside this repository; no logo assets are bundled here.

The Neura prohibitions explicitly include internal UI, admin panels, dashboards, private screenshots, unreleased features, confidential documents, and customer data.

These are written rules, not an implemented asset-validation boundary.

# 13. Build / Test Results

All checks were selected to avoid project-file writes.

| Command/check | Result | Details |
|---|---|---|
| `Get-Location` | PASS | Confirmed requested root |
| `git status --short` | FAIL | `fatal: not a git repository` |
| `rg --files --hidden ...` and directory enumeration | PASS | Located source/config files; no tests/docs/build artifacts |
| `Get-Content` and targeted `rg` inspection | PASS | Inspected source, CLI scripts, manifests, policies, and config usage |
| `node --version` | PASS | `v24.20.0` |
| `pnpm --version` | PASS | `12.3.4` |
| `pnpm run` | PASS | Listed available scripts |
| `pnpm run typecheck` | PASS | `tsc --noEmit`; no reported diagnostics |
| `node src/index.ts` | PASS | Printed `Oddly Technical Harness` |
| `git --version` | PASS | `2.55.0.windows.3` |
| `python --version` | PASS | `3.12.10` |
| FFmpeg/FFprobe version checks | PASS after recheck | Both `9.0.1`; direct subprocess checks exited 0 |
| Config parsing through YAML and `loadAllConfigs()` | PASS | 12 files parsed |
| External executable/model `Test-Path` checks | PASS | Llama server, GGUF, Kokoro Python, Whisper CLI/model present |
| Local `/health` and `/v1/models` requests | FAIL | `ECONNREFUSED` |
| Initial database deserialization check | FAIL | WAL-mode database image produced `SQLITE_CANTOPEN` |
| Adapted memory-only database inspection | PASS | Integrity `ok`, schema 3, SQLite `3.53.4` |
| In-memory workflow checks | PASS, with defects confirmed | Creation, start, approvals, terminal transition guard worked; bypasses reproduced |
| Saved topic JSON/schema check | PASS | Score, fields, and approval consistency valid |
| Saved claims/schema/evidence checks | PASS | All eight claims valid and excerpts present |
| Live evaluator using in-memory job | FAIL | Connection refused after approximately 22 ms |

**Database inspection method:** I read the database into a memory buffer. Its WAL header prevented direct deserialization, so I changed journal-mode bytes **only in that in-memory copy**, then inspected it with query-only mode. No WAL sidecar existed. The on-disk database was not opened for writing.

**FFmpeg command warning:** The first PowerShell version-output pipeline produced a nonzero aggregate exit code. Direct `spawnSync` checks subsequently confirmed both executables exit successfully. No render test was performed.

**Deliberately not run**

- `pnpm build`: emits `dist/`, declarations, and source maps.
- `pnpm start`: `dist/index.js` is absent.
- `pnpm health`: calls `openDatabase()`, which performs schema writes.
- `pnpm db:init`: explicitly writes database schema.
- Persistent job/evaluation/research CLI flows: modify the project database.
- Unit tests/lint: no scripts, suites, or configuration exist.

The inline audit checks were supplied through stdin and used in-memory databases. No test files were added.

# 14. Runtime Test

**Input**

```text
Why QR codes can still work when part of the code is damaged.
```

**Method**

Created a job in an in-memory SQLite database, started its pipeline, and invoked the actual `evaluateCurrentTopic()` function.

**Live result**

```text
fetch failed
ECONNREFUSED
elapsed_ms: 22
```

- Fresh model output: **none**.
- Fresh valid JSON: **not returned**.
- Fresh schema validation: **not reached**.
- Persisted project data: **unchanged**.

**Existing historical result**

The database already contains an evaluation for the same topic without the final period:

```json
{
  "topic": "Why QR codes can still work when part of the code is damaged",
  "score": 95,
  "approved": true,
  "reasons": [
    "The topic is highly curious and has strong hook potential, as it addresses a common question about QR code reliability.",
    "It is useful for explaining how QR codes are designed to handle damage, which is a practical application of technology.",
    "The topic has strong factual explainer potential, as it can delve into the technical aspects of error correction in QR codes and how they function despite partial damage."
  ]
}
```

This historical JSON passed current schema validation and the approval threshold check.

Recorded throughput: **22.64 tokens/second**.

The saved stage timestamps span 24 seconds, but that includes time between manually starting the stage and finishing evaluation. It is **not a reliable inference-duration measurement**.

The associated research job contains one DENSO WAVE source and eight claims. These are historical artifacts, not fresh network or inference results from this audit.

# 15. Technical Debt / Problems

1. **Stages can complete without doing their work.**  
   `advancePipelineStage()` checks stage/approval state but does not require stage outputs. I reproduced advancement without evaluation output and advancement from research with zero sources or claims.

2. **Generic job transitions bypass pipeline invariants.**  
   `transitionJob()` accepts an arbitrary `currentStage` string and permits a running job to become completed. I reproduced completion with `arbitrary_invalid_stage`.

3. **Existing data already exposes incomplete state guarantees.**  
   One job is waiting at `topic_approval` without associated stage runs or an approval record. Another has a completed evaluation stage with no output.

4. **Duplicate topics are accepted.**  
   Two existing jobs have the identical QR-code topic. No topic-history comparison or uniqueness policy is enforced.

5. **Policies do not control runtime behavior.**  
   Provider choices, scoring, resource limits, security rules, and brand requirements are largely disconnected from executing modules.

6. **LLM calls have no explicit timeout or retry.**  
   Transient errors are thrown to the CLI. There is no durable failure/retry lifecycle.

7. **Inference failures leave stages running.**  
   CLI error reporting does not persist a failed stage, attempt result, or recoverable checkpoint.

8. **Research URL protection is incomplete.**  
   `fetchResearchSource()` permits HTTP and HTTPS and follows redirects. It does not enforce private-address blocking, approved domains, redirected-host validation, or configured response-size limits.

9. **Research text is unbounded.**  
   The complete HTML response is buffered, and the complete extracted text is sent to the LLM. There is no chunking or context-budget calculation.

10. **Evidence verification is narrower than fact verification.**  
    Substring matching does not establish source quality, truth, entailment, independence, freshness, or numerical correctness. All eight historical claims have model-assigned confidence 100.

11. **Claim quality is uneven.**  
    Saved claims include heading text, references such as “the example above,” and ambiguous wording. There is no editorial normalization or semantic review.

12. **Failed source URLs cannot simply be retried.**  
    The existing-source check rejects a repeated URL regardless of whether its previous fetch failed.

13. **Persistence boundaries are inconsistent.**  
    Topic output saving and advancement are separate operations. Source update and event insertion are also separate. Partial completion can leave misleading state.

14. **Claim re-extraction replaces prior claims.**  
    `saveResearchClaims()` deletes previous claims for that source before inserting replacements. It is transactional, but does not retain extraction versions.

15. **Schema initialization is not a migration system.**  
    `initializeSchema()` executes `CREATE TABLE IF NOT EXISTS` and sets version 3 on every open. It does not prove an older table shape was upgraded correctly.

16. **Health checking writes data.**  
    `health.ts` invokes schema initialization through `openDatabase()`. It is unsuitable as a strictly read-only diagnostic.

17. **Configuration drift exists.**
    - YAML database path: `oddly-technical.db`; code: `harness.db`.
    - YAML topic threshold: 65; code: 70.
    - YAML web timeout: 30 seconds; fetcher: 15 seconds.
    - Unsplash enabled in asset policy, disabled in provider registry.
    - YAML job-state names differ from executable enums.
    - Several “verified” policy dates are September 8, after the audit environment date of September 7.

18. **Policy parsing is not semantic validation.**  
    For example, analytics `high_confidence_when` parses as the string `views >= 100 impressions >= 1000`, not an executable pair of conditions. The current loader accepts it.

19. **Machine-specific paths and cwd assumptions.**  
    Health checks hardcode `C:\OddlyTechnicalAI\...`; config/database discovery assumes execution from the repository root.

20. **Maintenance gaps.**  
    Repeated `getArg()` implementations, unused `assertStageTransition()`, no tests, no README, no linting, and no service launch instructions.

21. **Reproducibility risks.**  
    `@types/node` targets version 26 while runtime is Node 24. `pnpm-workspace.yaml` disables `better-sqlite3` build scripts; the installed native module works, but fresh-install behavior is unverified.

No hardcoded secret values were found in inspected project source/configuration. Credential names in YAML are placeholders. No source code executes LLM-generated commands.

# 16. Blockers

**Critical blocker**

- Local LLM server unavailable: prevents new evaluations and claim extraction.
- Stage completion and generic transition bypasses: prevent trustworthy pipeline completion.
- No script-to-video implementation: prevents the first actual Reel.

**Important issue**

- Research has no substantive validation gate.
- No automated regression suite.
- No typed operational configuration or reproducible startup guide.
- No durable failure/retry/recovery behavior.
- No enforced URL security.
- No topic discovery or repetition prevention.
- No active Git repository at the inspected location.

**Nice-to-have**

- CLI argument-parser consolidation.
- More readable operational summaries.
- Improved formatting consistency.
- Broader hardware tuning after a functioning pipeline exists.

# 17. Completion Matrix

The first 17 rows correspond to your requested capability areas and produce the overall 12% estimate.

| Capability | Completion |
|---|---:|
| Local LLM integration | 70% |
| Topic discovery / intelligence | 25% |
| Research / fact verification | 35% |
| Hook engine | 0% |
| Script generation | 0% |
| Scene planner | 0% |
| Asset sourcing / visual engine | 0% |
| Local TTS harness integration | 0% |
| Subtitles | 0% |
| Reel renderer | 0% |
| Long-form engine | 0% |
| Brand profiles | 15% |
| Database / content history | 35% |
| Analytics / learning loop | 0% |
| Facebook support | 0% |
| Dashboard | 0% |
| Safety / automated QA | 20% |

Additional detail, not counted again:

| Subcomponent | Completion |
|---|---:|
| Basic supplied-topic evaluator | 60% |
| Automatic topic discovery | 0% |
| Workflow infrastructure | 55% |
| YouTube analytics | 0% |
| Facebook analytics | 0% |
| End-to-end Reel production | 0% |

# 18. Recommended Next Steps

Paths marked **new** are proposed files, not existing implementations.

| Order | Goal and likely files | Why next | Acceptance criteria |
|---:|---|---|---|
| 1 | Make workflow completion trustworthy: `src/db/stages.ts`, `jobs.ts`, `stage-output.ts`, `src/core/pipeline-stage.ts`; new tests | Later modules need reliable state | Missing outputs block advancement; generic transitions cannot bypass approvals or create invalid stages; failures/retries are recorded |
| 2 | Make local inference reproducible: `src/providers/llm/client.ts`, `src/config/loader.ts`, `config/runtime.yaml`, `providers.yaml`; new README/startup script | Existing useful functions depend on it | Configured endpoint/model are validated; startup is documented; requests time out and retry within limits; live QR evaluation succeeds |
| 3 | Complete topic intelligence MVP: `evaluate-topic.ts`, `topic-evaluation.ts`, `config/strategy.yaml`; new `topic-discovery.ts` and `topic-scoring.ts` | Produces defensible candidates | Candidate generation, dimension scores, deterministic aggregation, rejection reasons, stronger angles, and duplicate checks work |
| 4 | Finish research validation: `research-source.ts`, `extract-research-claims.ts`, `research-claim.ts`, `src/db/research-claims.ts`; new `research-validation.ts` | Scripts need verified evidence | Safe bounded fetching; source tiers/dates; claim support review; uncertainty handling; insufficient research blocks progression |
| 5 | Wire brand profiles: `src/config/loader.ts`, `src/core/job.ts`, `src/cli/job-create.ts`; new profile registry and separate brand files | Prompts and visuals need selected-brand rules | Oddly and Neura are independently selectable; tone/CTA/assets resolve correctly; private Neura material is excluded |
| 6 | Implement hooks and scripts: new `src/core/generate-hooks.ts`, `generate-script.ts`, script schemas | First substantive production output | Multiple hooks scored; selected hook and complete script stored; factual statements reference approved claims; script approval binds to a version |
| 7 | Implement scene planning: new `src/core/scene-plan.ts`, `plan-scenes.ts` | Establishes the renderer’s input contract | Validated scenes include duration, narration, text, visuals, transitions, and pacing |
| 8 | Implement allowed assets: new `src/providers/assets/`, asset manifest/schema and motion-graphics modules | Scenes need usable, traceable visuals | Every scene resolves to a local asset or original graphic; required rights metadata exists; unresolved assets block render |
| 9 | Implement Kokoro narration and QA: new `src/providers/tts/`, `src/providers/asr/`, voice orchestration | Provides real audio and timing | Local `af_bella` audio generated consistently; chunks/version metadata stored; missing speech and invalid audio detected |
| 10 | Implement subtitles: new `src/core/subtitles.ts` and alignment adapter | Captions must follow actual narration | SRT/VTT timing follows final audio; regeneration invalidates stale subtitles |
| 11 | Implement first Reel render and technical QA: new `src/providers/renderer/`, `src/core/render-qa.ts` | Completes first end-to-end milestone | A real 1080×1920, H.264, 30 fps MP4 includes narration, visuals, captions, and branding; FFprobe and content checks pass |
| 12 | Add local review UI and platform packaging: new `src/ui/`, local API, metadata/export modules | Makes the pipeline practical for daily use | Preview, status, version-bound approvals, YouTube metadata, and Facebook captions are usable |
| 13 | Extend into long-form: new long-form outline/script/scene and thumbnail modules | Reuses verified production foundations | One coherent 5–12 minute video plus standalone Shorts from shared research |
| 14 | Add publication/performance history and analytics: `src/db/schema.ts`; new platform/import/analytics modules | Enables evidence-driven improvement | Platform IDs and metric snapshots persist; comparable performance produces explainable scoring recommendations |

No implementation was started.

# 19. Exact Current Milestone

“Based on the repository, the project is currently at: topic evaluator MVP with initial source-backed research claim extraction.”
