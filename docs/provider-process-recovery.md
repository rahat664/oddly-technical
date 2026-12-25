# Local provider process recovery

## Current audit result

The recorded local deployment fingerprint is in `local-provider-deployment-fingerprint.json`. It identifies the bytes currently at the configured model path; it does not authenticate their upstream source or establish equivalence to the missing historical model path.

The configured filename and `general.file_type` both claim Q4_K_M, but the parsed tensor directory contains 145 F32, 37 IQ2_XXS, and 216 Q6_K tensors, with no Q4_K tensors. The local auditor therefore marks quantization consistency false and the process-only launcher refuses to start this file. Do not alter the model path or runtime parameters to make this check pass. Obtain an approved model artifact and trusted digest, then audit that artifact.

## Dry run

From the repository root, run:

```powershell
pnpm llm:start -- --dry-run
```

This calculates a local fingerprint, constructs the exact executable argument array, and inspects the configured port using OS process metadata. It does not launch llama.cpp, contact HTTP, or infer. An occupied listener or known model quantization mismatch is reported as a blocker.

## Controlled process-only start

Only after the GGUF is independently approved and its SHA-256 is known:

1. In the original WebStorm terminal running `pnpm run llm:start`, press Ctrl+C once. The launcher’s signal handler asks its child process to exit. Do not use `taskkill`, `Stop-Process`, or a second launcher.
2. Recheck the process tree and port 8080 using Windows process/listener metadata. Continue only when the old launcher/server tree is gone and the listener is free. If the task is restarted or the listener remains, stop and investigate; do not launch another instance.
3. Run `pnpm llm:start -- --start-only --expected-model-sha256 <approved-sha256>` from the repository root. The start-only mode rehashes the file, checks the expected hash, rechecks the port immediately before spawn, and runs no readiness or inference request.
4. Verify the new executable, model argument, PID ancestry, runtime parameters, and loopback listener using OS metadata. Its startup report means process creation only; it does not mean API or inference readiness.
5. A later separately authorized stage-bound operation must perform metered API readiness. Do not issue an unmetered probe.

## Failure containment

If the start-only command fails or returns an ambiguous result, inspect current process and listener state before any further action. It does not automatically retry or replace a process. Do not blindly repeat the command. There is no verified rollback target for the old model because its prior path is missing; if recovery fails, leave the endpoint stopped and resolve artifact provenance before another start.

The existing default `pnpm run llm:start` path now rejects a known mismatch between the configured quantization label, GGUF file type, and tensor types before its previous API readiness and structured-output smoke checks. With a consistent file it retains those checks. Do not use that mode when an HTTP-free process start is required.
