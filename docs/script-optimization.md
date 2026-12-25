# Step 5B script optimization

Step 5B layers bounded editorial optimization around the Step 5A safety
kernel:

```text
validated evidence -> grounded hook candidates -> deterministic hook scoring
                    -> shortlist -> grounded script candidates
                    -> pacing/density metrics and quality scoring
                    -> deterministic selection -> immutable output v2
                    -> script approval
```

Only `ResearchValidationOutput.scriptEvidence` is supplied as factual input.
Grounding, claim binding, numeric protection, exclusions, and semantic support
remain hard eligibility gates. Editorial scores cannot make an unsafe
candidate eligible. V1 script outputs remain readable and immutable; new
optimized attempts use V2 metadata while preserving the original research
validation binding.

The default bounded target is four hook candidates, two shortlisted hooks, and
two script candidates. No network, discovery, source fetch, analytics, or
publishing operation is used. Rejected approvals re-enter through the existing
script rework operation and retain the same research trust boundary.
