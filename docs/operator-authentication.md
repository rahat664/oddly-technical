# Local Operator authentication

Operator mutations require a local administrator session. The API binds to loopback by default, uses an HttpOnly `SameSite=Strict` cookie, checks a per-session CSRF token on every mutation, and stores only a SHA-256 digest of the random session token. Passwords are salted and derived with Node's built-in scrypt implementation. Sessions expire after eight hours; logout revokes the server-side session.

## One-time local bootstrap

1. Stop the Operator API before bootstrapping. Confirm `HARNESS_DATABASE_PATH` points at the intended local Harness database; if unset, the CLI uses `data/harness.db` under the current repository directory.
2. From the repository root run `pnpm operator:auth:bootstrap` in an interactive local terminal. Choose a username and a password of at least 14 characters. The password is entered without terminal echo and is never accepted as a command-line argument.
3. Bootstrap is one-time for that database. It refuses to add or replace an administrator after the account exists. It initializes only the additive Operator authentication tables and does not create an approval or change a job.
4. Start the API and UI locally with `pnpm operator:dev`. For mutation controls, set the existing explicit opt-ins `OPERATOR_ACTIONS_ENABLED=true`; stage execution and orchestration still additionally require their existing `OPERATOR_EXECUTION_ENABLED=true` and `OPERATOR_ORCHESTRATION_ENABLED=true` settings.
5. Open `http://127.0.0.1:5173`, sign in, review the validated claims and sources, and use the existing approval controls. The API derives the actor from the session. Names supplied in request bodies are rejected and never become audit identity.

Password login and Operator mutation routes reject non-loopback clients. Do not put this local HTTP service behind a public reverse proxy. The session cookie gains `Secure` when the API itself is served over TLS.

`pnpm approval:decide` remains disabled. There is no authenticated CLI session workflow, so approval decisions must use the Operator UI.

Unauthenticated read-only job and artifact inspection remains available on the loopback API. Authentication does not enable actions or execution by itself; existing action, execution, orchestration, scientific validation, and approval gates remain in force.
