# Autonomous research source admission

The approved research policy has two separate capabilities:

* **Scoped authority rules** allow the exact HTTPS host/path/query/topic scope in an immutable administrator-approved policy to be fetched and considered at the declared source tier. Each fetched source still goes through the existing source classification, evidence anchoring, claim support, independence, contradiction, and freshness checks. A rule does not approve a claim.
* **Bounded unclassified discovery** allows newly discovered public HTTPS URLs to be fetched and registered without per-URL review. This is fetch permission only. It is capped per job (at most 16 URLs and 8 distinct hosts), records URL hashes and host/path provenance in the append-only research audit, and never grants authority. Unmatched publishers remain `needs_review`/unclassified and cannot establish a scientific claim on their own.

Both capabilities default off. They are included in an immutable autonomous policy draft, require an authenticated administrator decision, and require a separate explicit policy activation. Activation does not enable the daily production schedule, editorial approvals not explicitly listed, publishing, or the scheduler.

Every automatic source fetch uses the existing HTTPS-only transport, DNS pinning, public-address checks, manual redirect revalidation, response content-type/size limits, and host budgets. Bounded discovery also checks same-origin `robots.txt`; a disallowed path, non-retrievable policy file, redirecting robots file, or positive crawl-delay/request-rate is held. A 404 robots file is treated as no published robots rules. Search snippets are navigation metadata only. Retrieved page text is untrusted data and is not a policy instruction. The source pipeline fetches HTML/text research pages only; it does not acquire or reuse image/video assets. Asset use continues through the separate acquisition and rights/provenance gates.

The topic-specific draft in the Operator is a proposal, not an approval. It has three exact URL scopes:

* Airbus Safety First: exact host, article path, and both article query parameters; Tier A for typical aircraft window pane/vent-hole construction only.
* UK AAIB: exact report path, Tier A only for findings of the named A321-253NX investigation.
* Smithsonian: exact explainer path, Tier B educational context.

The AAIB report is incident-specific and is not evidence for the general vent-hole mechanism. The Smithsonian URL must be fetched and reviewed before its text is relied on. A source policy cannot replace scientific claim review or cross-source consistency.

No production policy was created, approved, activated, or used during implementation. No requested page was fetched by the earlier isolated render attempt. The render remains blocked pending an authorized administrator decision.
