# Operator API lifecycle and controlled replacement

## Future API instances

The API advertises a versioned build/capability contract at `GET /api/health`. The desktop launcher reuses an owned API only when that contract matches the source it is launching. An owned listener with an old or absent contract is reported as stale and is never killed or replaced automatically.

On Windows, each API instance starts `scripts/operator-api-control.ps1` as a same-user named-pipe server. The pipe name is derived from the current Windows SID and API port, and the server uses `PipeOptions.CurrentUserOnly`. `pnpm operator:api:stop` sends a local stop command over this pipe. The API stops accepting requests, drains existing HTTP and HTTPS callback connections for up to 25 seconds, then closes SQLite handles and acknowledges completion. If the drain times out, remaining connections are closed and the bounded shutdown is reported. The stop command never terminates a process if the pipe is absent or does not confirm shutdown.

The mechanism is not an HTTP endpoint and does not use an unauthenticated network control route. Do not share the Windows account with untrusted local processes; local administrators remain outside this current-user boundary.

## One-time replacement of a legacy detached API

The old detached instance on port 4310 predates the named-pipe mechanism. It cannot acknowledge a graceful stop through this repository. The launcher will report `api_blocked_stale_owned_listener` and leave it running. Replacing it requires a separate explicit operator authorization for one-time controlled termination after confirming its PID, executable, command line, port ownership, active executions, and database snapshot. The operator must use the approved local process-management procedure, verify that only the recorded API process is stopped, then launch the current API and check `/api/health` plus the authenticated `/api/autonomous-production` route. This task does not authorize or perform that termination.

## Database prerequisite

The route exists in the current API. When authenticated, it returns an explicit `schemaReady:false` response if the autonomous-production tables are missing. The current production database also lacks the editorial progression runtime/decision tables, index, and immutable triggers required by `hasAutonomousEditorialProgressionSchema`. Apply the documented, audited autonomous-production migration only after a separate authorization, verified SQLite backup, and the repository's interactive administrator confirmation. No migration is run by API startup or by the desktop launcher.

The production scheduler, machine editorial approval, and public publishing remain disabled. The API lifecycle does not start workers or alter those flags.
