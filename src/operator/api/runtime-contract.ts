/** Bump when the Operator API route/lifecycle contract changes. */
export const OPERATOR_API_BUILD_ID = "operator-api-2026-11-03-discovery-timeout-v1";

export const OPERATOR_API_REQUIRED_CAPABILITIES = [
  "autonomous-production-v1",
  "current-user-shutdown-pipe-v1",
] as const;
