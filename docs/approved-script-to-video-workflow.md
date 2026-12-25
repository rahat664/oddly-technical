# Approved script to video workflow

Use the existing Operator Console for production jobs. It is the approval interface and orchestration entry point; the media stages consume the persisted approved script output directly.

1. Start the local Operator from the repository root with `pnpm operator:dev`. The console is at `http://127.0.0.1:5173` and the API is loopback-only at `http://127.0.0.1:4310` by default.
2. Enable Operator actions, stage execution, and orchestration only in the intended operator session by setting `OPERATOR_ACTIONS_ENABLED=true`, `OPERATOR_EXECUTION_ENABLED=true`, and `OPERATOR_ORCHESTRATION_ENABLED=true`. These flags expose controls; they do not approve a job or bypass stage gates.
3. Open the job and review the persisted script and evidence details. At `script_approval`, use the approval panel to approve or reject the exact pending approval and stage run. A rejection does not authorize voice generation.
4. After approval, use **Resume** on the existing Run Until Approval orchestration, or advance the exact approved stage through the existing stage controls. The persisted script approval authorizes Kokoro voice generation. The pipeline then runs Whisper voice QA, storyboard planning, local visual asset acquisition, FFmpeg rendering, and render QA.
5. At `final_approval`, inspect the Render QA history and its checks. Open the registered `render_video` artifact from the Artifacts panel to preview or download the MP4 while final approval is pending. Approve or reject the exact final approval only after review.

The Operator records separate script and final-video approvals. Approval decisions do not automatically advance or publish a job. Publishing is outside this local workflow.

## Manual evidence-linked script route

At a job's active `script_generation` stage, the job page offers **Submit evidence-linked narration**. Write the hook, body sections, and closing; select the validated claim that supports each factual section; and enter the submitter name. Unbound sections are limited by the existing content-safety checks to non-factual context or an open rhetorical hook. The service verifies claim membership, exact evidence excerpts, source URL and source SHA-256, section ownership, narration length, and the existing deterministic safety rules. It records a `MANUAL_SUBMISSION` output and registered narration artifact, then advances only to the normal pending `script_approval` stage.

At `script_approval`, review the complete narration and its bound evidence excerpts in the same job page, then use the existing exact-run Approve or Reject action. Rejection blocks advancement. Approval still requires the normal separate stage advancement or orchestration resume before Kokoro, Whisper, storyboard/assets, captions, rendering, and render QA run. Final video approval remains a separate pending decision. This route does not change autonomous selection policy and does not claim an autonomous model grounding verdict.

To run the complete local media rehearsal through the manual-submission path, use the guarded disposable integration test documented below. It creates only TEST_ONLY approvals in its temporary job/database and retains the resulting media under `data/TEST_ONLY`.

## Guarded actual-media integration rehearsal

The staged integration test creates a disposable job and SQLite database beneath `data/TEST_ONLY`, uses the authoritative QR source read-only, labels both fixture approvals `TEST_ONLY`, and retains the generated media and database for inspection. It runs actual installed Kokoro, Whisper, local graphics, FFmpeg, and render QA. Script and storyboard generation responses are deterministic test fixtures; no model inference occurs.

From PowerShell at the repository root:

```powershell
$env:HARNESS_REAL_MEDIA_E2E = '1'
$env:HARNESS_TEST_FILES = 'orchestration-end-to-end.test.ts'
pnpm test
$code = $LASTEXITCODE
Remove-Item Env:HARNESS_REAL_MEDIA_E2E
Remove-Item Env:HARNESS_TEST_FILES
exit $code
```

The run is retained under `data/TEST_ONLY/run-*`. Its final video approval remains pending. These fixture approvals and outputs are not production approvals or publishable assets.
