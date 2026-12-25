import type { PackagingDiagnostics } from "./api.js";

export function PackagingPanel({ data }: { data: PackagingDiagnostics }) {
  return <div className="diagnostic-notes" data-testid="packaging-diagnostics">
    <strong>Title &amp; thumbnail packaging</strong>
    <span>{data.status === "not_evaluated" ? "Not evaluated: no proposed title or distinct thumbnail text is available." : "Advisory diagnostics only."}</span>
    {data.findings.map((finding, index) => <em key={`${finding.code}-${index}`}>
      {finding.code}: {finding.message} {finding.action}
    </em>)}
    <small>Scene overlay text is not treated as thumbnail copy. No engagement prediction is made.</small>
  </div>;
}
