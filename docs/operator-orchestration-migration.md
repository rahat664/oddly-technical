# Operator orchestration schema installation

Execution, orchestration, and asset-planning ledger tables are installed only by the explicit authenticated migration command. Normal API startup never creates them. The legacy command name delegates to the same authenticated workflow; there is no supported unaudited migration command.

For an intentionally selected database:

1. Stop the Operator API and every process writing the harness database.
2. Verify `HARNESS_DATABASE_PATH` resolves to `data/harness.db`. Keep a verified pre-migration SQLite online backup while the API is stopped; preserve the original DB and WAL/SHM files.
3. Run `pnpm run operator:execution:migrate:audited -- --baseline-backup <verified-backup-path>` in an interactive local terminal. The command verifies a fresh backup, authenticates the local administrator using the existing session service, displays the DB and backup hashes, and requires the exact confirmation `MIGRATE OPERATOR EXECUTION SCHEMA`.
4. The command writes immutable `AUTHORIZED` and `STARTED` global events before applying schema. Schema creation and the `SUCCEEDED` event commit atomically. A failed migration records `FAILED`; if that event cannot be written, the already-persisted `STARTED` event remains accurate. Audit actor IDs are resolved from the administrator session, never typed into the audit payload.
5. Verify the command's backup/hash, `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, execution/orchestration tables, and the asset-planning ledger schema. Restart the API with `OPERATOR_ACTIONS_ENABLED=true`, `OPERATOR_EXECUTION_ENABLED=false`, and `OPERATOR_ORCHESTRATION_ENABLED=false`. This leaves human actions available while keeping execution and automatic orchestration disabled.

The additive execution migration also installs the asset-planning request ledger tables. Each asset-planning operator execution receives one immutable ledger bound to its job, stage-run, and execution IDs. Inference POSTs are admitted transactionally before transport, with the configured limit stored on the ledger. The current supported ceiling is 16 requests per stage run, configured by `ASSET_PLANNING_MAX_LLM_REQUESTS` (default `16`; values above 16 are rejected). Model health and model-list readiness probes are non-inference traffic and are not counted in this inference allowance. Direct asset-planning CLI inference fails closed without an Operator ledger context.

The migration specifically validates the existing QR job and Attempt 3 remain `RUNNING` with no output and no queued/executing lease before and after schema installation. Migration does not enable execution or start any work. If migration fails, stop and retain the original database and backups. Do not repair schema/data manually. The schema transaction rolls back on failure; if restoration is required, use the verified snapshot with all writers stopped and do not reuse the old WAL/SHM files. Never drop tables while executions may be active.
