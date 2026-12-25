# Exact battery source URL policy change

Run `pnpm policy:authorize-battery-sources` from the repository root in an interactive local terminal. The command authenticates the local administrator through the existing Operator session service, prints the exact URL additions and purpose, and requires typing `AUTHORIZE THESE TWO EXACT URLS`.

The command is fixed to two HTTPS page URLs for the battery research job. It preserves every existing policy entry, rejects concurrent edits, validates the resulting YAML, and confirms both URLs through the normal URL permission resolver. For a new change, it records a prepared audit event before replacing the policy and an applied event afterward. If the URLs are already present, it requires the same authenticated confirmation and records an attestation of the current state; it explicitly does not attribute the earlier edit to that operator. Events include the server-derived operator ID and username, timestamp, purpose, exact before/after URL lists, change identity, and file hashes. Policy authorization events cannot be updated or deleted through the application database.

This policy authorization permits retrieval of only those exact URLs. It does not approve discovered candidates, establish source authority, verify claims, or run research. Research must be separately started through its normal job-scoped workflow after the effective permission is checked.

If the command is interrupted after its prepared audit event, inspect that event and the recorded file hashes before attempting another change. Do not delete a leftover lock without reconciling the policy and audit state.
