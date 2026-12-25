# Isolated Phase 6B human approval

This procedure is restricted to the existing airplane-window run at
`data/phase-runs/phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7/harness.sqlite`.
It does not connect isolated mutations to the production database. Do not set
`HARNESS_DATABASE_PATH` to `data/harness.db` in these terminals.

## 1. Initialize a separate local administrator

In PowerShell from the repository root, set the isolated database and bootstrap
a new administrator credential for this database only:

```powershell
$env:HARNESS_DATABASE_PATH = 'D:\OddlyTechnical\harness\data\phase-runs\phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7\harness.sqlite'
pnpm operator:auth:bootstrap
```

Choose a separate local username/password. Do not reuse or copy the production
administrator password. Bootstrap prompts for the password without echoing it.

## 2. Initialize isolated policy schema

In the same database-bound shell, run the audited isolated setup:

```powershell
pnpm operator:isolated-autonomous:migrate:audited
```

Authenticate as the isolated administrator. Inspect the SQLite online backup
path and scope printed by the command, then type exactly
`MIGRATE ISOLATED AUTONOMOUS POLICY SCHEMA` when prompted. This creates schema
only; it creates no policy and makes no approval or activation decision.

## 3. Start the isolated API

In a separate PowerShell window, bind the API exclusively to this isolated DB
and an unused loopback port. Provider credentials and OAuth callback settings
are deliberately removed from this process environment:

```powershell
Set-Location D:\OddlyTechnical\harness
$env:HARNESS_DATABASE_PATH = 'D:\OddlyTechnical\harness\data\phase-runs\phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7\harness.sqlite'
$env:OPERATOR_HOST = '127.0.0.1'
$env:OPERATOR_PORT = '4311'
$env:OPERATOR_WEB_ORIGIN = 'http://127.0.0.1:5174'
$env:OPERATOR_ACTIONS_ENABLED = 'true'
$env:OPERATOR_EXECUTION_ENABLED = 'false'
$env:OPERATOR_ORCHESTRATION_ENABLED = 'false'
Remove-Item Env:PUBLISHING_TOKEN_ENCRYPTION_KEY,Env:GOOGLE_OAUTH_CLIENT_ID,Env:GOOGLE_OAUTH_CLIENT_SECRET,Env:META_APP_ID,Env:META_APP_SECRET,Env:META_OAUTH_REDIRECT_URI,Env:META_OAUTH_TLS_CERT_PATH,Env:META_OAUTH_TLS_KEY_PATH -ErrorAction SilentlyContinue
pnpm operator:api
```

Do not use port 4310 for this instance. Leave this window running while using
the isolated console.

## 4. Start an isolated Operator Console

In another PowerShell window:

```powershell
Set-Location D:\OddlyTechnical\harness
$env:OPERATOR_API_PROXY_TARGET = 'http://127.0.0.1:4311'
pnpm exec vite --host 127.0.0.1 --port 5174
```

Open `http://127.0.0.1:5174` and sign in with the isolated administrator.
The production console at port 5173 continues to use the production API.

## 5. Re-establish source-policy configuration in isolation

The isolated database does not inherit production approval records. Use the
Autonomous Production panel to create a new isolated **draft** from the
reference file:

`data/phase-runs/phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7/source-policy-provenance-reference.json`

Copy its `definition.automaticResearchSources.rules` into the scoped rules
field; keep both machine editorial stage checkboxes off; enable bounded source
discovery with 16 URLs and 8 hosts. Create the draft, inspect it, and verify
its definition SHA-256 is
`73ab6bf7b4f031367f36717b441f33fd174cefafc745fa0d5bb08283670393cb` before
the administrator separately approves and activates it. The reference file
records source policy v1's production ID, definition hash, approval event, and
activation event. It is reference evidence only and grants no isolated
permission by itself. The AAIB source remains limited to its named incident.

Keep schedule, machine editorial approval, and publication disabled.

## 6. Human topic decision and research continuation

Open the job in the isolated console and verify the exact topic, pending
`topic_approval`, and isolated policy state. The authorized operator must
explicitly approve the topic. The approval is attributed to the isolated
administrator and is not inferred from the evaluator score. Then use the
separate stage-advance control for that exact `topic_approval` stage run.

After verifying the isolated policy is active and the job is at `research`,
run the existing research stage in a database-bound PowerShell window:

```powershell
Set-Location D:\OddlyTechnical\harness
$env:HARNESS_DATABASE_PATH = 'D:\OddlyTechnical\harness\data\phase-runs\phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7\harness.sqlite'
$env:HARNESS_ARTIFACT_ROOT = 'D:\OddlyTechnical\harness\data\phase-runs\phase6b-airplane-window-c775d5b4-5625-4647-82e7-48510c6205d7\artifacts'
pnpm pipeline:research -- d1b77e91-e878-4d2c-ae41-289e940105b9
```

Research can still hold if evidence or core-group requirements fail. Later
script approval remains a separate human gate. Do not use the production API
or production database for these isolated actions.
