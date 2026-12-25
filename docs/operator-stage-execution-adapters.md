# Operator stage execution adapters

## Executor contract audit

| Stage | CLI and reusable service | Inputs and dependencies | Persistence, advancement, and status |
| --- | --- | --- | --- |
| `topic_evaluation` | `topic:evaluate`; topic candidate/evaluation services | Candidate batch or persisted candidate, evaluator/provider configuration | Candidate evaluation and audit rows; current CLI/pipeline owns candidate selection and approval handoff. Not exposed as Run Stage because its candidate-selection input is not represented by the active run contract. |
| `research` | `pipeline:research` -> `runResearchStage` | Approved topic and discovery inputs; search/fetch and configured LLM services; policy budgets | Appends discovery/verification history and stage output; normal service advances. External/network execution plus rework context requires a dedicated input review. Unsupported in the operator registry. |
| `research_validation` | `pipeline:research-validation` -> `runResearchValidationStage` | Exact completed research parent, verification and claim history | Persists validated evidence and advances. Could be isolated safely, but is not in this initial adapter set. |
| `script_generation` | `pipeline:script` -> `runScriptGenerationStage` | Exact validation packet, grounding/review services and configured LLM | Persists a grounded versioned script plus diagnostics/events and advances. Provider is currently unhealthy (`fetch failed`); unsupported. |
| `voice_generation` | `pipeline:voice` -> `runVoiceGenerationStage` | Exact approved script/approval, Kokoro configuration, local TTS executable/model | Creates and hashes narration WAV, registers artifact and advances. Not added in this slice; the UI can continue to use the configured CLI workflow. |
| `voice_qa` | `pipeline:voice-qa` -> `runVoiceQaStage` | Exact completed voice output and approved script lineage; configured Whisper executable/model | Existing service validates audio, transcribes, checks deterministic metrics, persists transcript artifact/output and events, then calls advancement. Adapter preflight validates lineage and local Whisper files. Execution scope suppresses only that final advancement call. |
| `asset_planning` | Operator adapter -> `runAssetPlanningStage` | Exact approved narration, voice QA and script; configured LLM for scene ideation | Persists validated plan and advances. The Operator execution creates a stage-run-bound durable request ledger before dispatch; every inference POST is admitted before transport. Direct CLI inference has no ledger and fails closed. |
| `asset_acquisition` | `pipeline:asset-acquire` -> `runAssetAcquisitionStage` | Exact preceding asset plan; local graphic strategies only; safe-area configuration | Writes canonical scene specs and manifest to the configured artifact root, registers hashes/ownership, persists output and event, then calls advancement. Preflight rejects non-local strategies and validates source plan/artifacts. No external asset provider is invoked. |
| `render` | `pipeline:render` -> `runRenderStage` | Exact completed acquisition plan/specs and approved voice WAV; render policy and local FFmpeg | Uses the shared scene renderer, captions, manifest, encoder preference/fallback, hashes and artifact registration; then calls advancement. Preflight validates source outputs and configuration. The execution scope leaves the render run active for explicit operator advancement. |
| `render_qa` | `pipeline:render-qa` -> `runRenderQaStage` | Exact completed render and bound acquisition specs; local ffprobe/FFmpeg/image analysis and QA policy | Persists QA report/output/event and passes or fails through existing checks. PASS normally calls advancement; FAIL stays put. Execution scope suppresses PASS advancement so review and explicit advance remain separate. |

Approval stages (`topic_approval`, `script_approval`, and `final_approval`) are never execution adapters.

## Registered adapters

The explicit registry contains the supported non-approval stages listed above. Each adapter has a preflight and execute method. The API accepts only a stage in this registry; request data cannot choose a module, command, path, or provider.

Preflight is read-only and checks the active job/run plus each adapter's bound upstream output and local configuration. The request handler then repeats the job/current-stage/run/output checks inside the transaction that inserts the durable execution row. Historical upstream outputs and artifact validators remain the authority for lineage and hashes.

## Advancement isolation

Domain services retain their existing CLI behavior. Operator execution runs inside `AsyncLocalStorage` context; `advancePipelineStage` returns the current job without transitioning only inside that asynchronous context. An overlapping CLI or separate job has no suppression context and continues through the normal completion gate. No operator execution calls a generic stage transition directly.

## Execution-table setup

`operator_executions` is intentionally outside normal `initializeSchema()` and its automatic schema initialization. To install it, run:

```powershell
pnpm run operator:execution:migrate
```

The command backs up the configured database to `data/backups`, applies the additive table/index setup in a transaction, and runs SQLite integrity and foreign-key checks. It does not change `user_version`. Execution-enabled API startup fails with an actionable message if the table or required columns are absent. Read-only API startup never initializes the table. No production migration was run as part of this implementation.

Queued or executing rows owned by a dead process are marked `interrupted` at execution-enabled API startup. A live owning PID remains untouched. An interrupted or otherwise previously executed stage run is not eligible for another Run Stage request; recovery requires opening a new stage attempt through an existing supported workflow. The system does not delete temporary files after interruption because ownership cannot be proven safely; orphan cleanup remains an operator maintenance task.
