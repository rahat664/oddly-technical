const SECRET_ASSIGNMENT = /((?:[\w-]*?(?:authorization|cookie|csrf|password|passwd|secret|token|session|api[-_]?key)[\w-]*?)\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/giu;
const SECRET_QUERY = /([?&][^=&\s]*(?:authorization|token|secret|password|passwd|key|auth|code|csrf|session|state)[^=&\s]*=)[^&\s)]+/giu;

/** Keep render diagnostics useful while redacting credential-shaped text and bounding browser output. */
export function sanitizeRenderDiagnostic(value: unknown, maxLength = 4000): string {
  if (typeof value !== "string") return "";
  return value
    .replace(SECRET_ASSIGNMENT, "$1[redacted]")
    .replace(SECRET_QUERY, "$1[redacted]")
    .slice(0, maxLength);
}

export function getRenderDiagnostic(error: Error, componentStack: string | null): { name: string; message: string; javascriptStack: string; reactComponentStack: string } {
  return {
    name: sanitizeRenderDiagnostic(error.name || "Error", 120),
    message: sanitizeRenderDiagnostic(error.message || "No exception message was provided.", 1000),
    javascriptStack: sanitizeRenderDiagnostic(error.stack || "JavaScript stack unavailable.", 4000),
    reactComponentStack: sanitizeRenderDiagnostic(componentStack || "React component stack unavailable.", 4000),
  };
}
