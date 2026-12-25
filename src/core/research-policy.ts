import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";

function readPolicy(name: string): unknown {
    return parse(fs.readFileSync(path.resolve(process.cwd(), "config", name), "utf8"));
}

export function loadResearchPolicy() {
    // Provenance-only callers validate the fields they consume.
    return z.object({
        version: z.string().min(1),
        source_record: z.object({ required_fields: z.array(z.string()).min(1) }),
        claim_provenance: z.object({ schema: z.object({
            claim_type: z.literal("factual|numerical|comparative|predictive|opinion|anecdotal"),
            source_tier: z.literal("A|B|C|D|E"),
        }) }),
    }).parse(readPolicy("research-policy.yaml"));
}

export function loadExtractionQualityPolicy() {
    return z.object({ extraction_quality: z.object({
        minimum_support_confidence: z.number().int().min(80).max(100),
        minimum_relevance_confidence: z.number().int().min(60).max(100),
        max_review_candidates: z.number().int().min(1).max(24),
    }) }).parse(readPolicy("research-policy.yaml")).extraction_quality;
}

export function loadVerificationRuntimePolicy(env:NodeJS.ProcessEnv=process.env) {
    const configured=z.object({ verification_runtime: z.object({
        max_total_llm_calls: z.number().int().min(0).max(128),
        max_grouping_calls: z.number().int().min(0).max(64),
        max_contradiction_calls: z.number().int().min(0).max(64),
        stale_run_seconds: z.number().int().min(60).max(86400),
    }) }).parse(readPolicy("research-policy.yaml")).verification_runtime;
    const bounded=(name:string,current:number,ceiling:number)=>{
        const raw=env[name];if(raw===undefined)return current;
        if(!/^\d{1,3}$/u.test(raw))throw new Error(`${name.toLowerCase()}_invalid`);
        const value=Number(raw);if(value>ceiling)throw new Error(`${name.toLowerCase()}_exceeds_hard_limit`);
        return value;
    };
    return {...configured,
        max_total_llm_calls:bounded("HARNESS_RESEARCH_VERIFY_MAX_TOTAL_LLM_CALLS",configured.max_total_llm_calls,64),
        max_grouping_calls:bounded("HARNESS_RESEARCH_VERIFY_MAX_GROUPING_CALLS",configured.max_grouping_calls,32),
        max_contradiction_calls:bounded("HARNESS_RESEARCH_VERIFY_MAX_CONTRADICTION_CALLS",configured.max_contradiction_calls,24),
    };
}

export function loadResearchSecurityPolicy() {
    const policy = z.object({
        URL_security: z.object({
            allowed_schemes: z.array(z.literal("https")).min(1),
            localhost_HTTP: z.object({allowed:z.boolean()}).optional(),
            redirects: z.object({ max: z.number().int().nonnegative() }),
        }),
        network: z.object({
            default: z.object({ outbound: z.literal("restricted_allowlist") }),
            allowed_domains_initial: z.array(z.string().min(1)).min(1),
            allowed_exact_urls: z.array(z.string().url()).default([]),
        }),
        resource_limits: z.object({ web_fetch: z.object({
            max_response_mb: z.number().positive(),
        }) }),
    }).parse(readPolicy("security-policy.yaml"));
    return {
        allowedSchemes: policy.URL_security.allowed_schemes,
        localhostHttpAllowed: policy.URL_security.localhost_HTTP?.allowed === true,
        maxRedirects: policy.URL_security.redirects.max,
        maxResponseBytes: policy.resource_limits.web_fetch.max_response_mb * 1024 * 1024,
        allowedDomains: policy.network.allowed_domains_initial,
        allowedExactUrls: policy.network.allowed_exact_urls,
    };
}

export function loadResearchVerificationPolicy() {
    const descriptions = z.object({ trust: z.string().min(1), examples: z.array(z.string()).min(1) });
    const age = z.object({ years: z.number().positive().optional(), months: z.number().positive().optional(),
        days: z.number().positive().optional(), hours: z.number().positive().optional() })
        .refine((value) => Object.keys(value).length === 1, "Exactly one freshness age unit is required");
    const freshness = z.object({ preferred_source_age: age });
    return z.object({
        version: z.string().min(1),
        source_hierarchy: z.object({ tier_a_primary: descriptions, tier_b_authoritative: descriptions,
            tier_c_reputable_reporting: descriptions, tier_d_secondary_explainers: descriptions, tier_e_community: descriptions }),
        freshness_classes: z.object({ evergreen: freshness, slowly_changing: freshness, changing: freshness,
            fast_moving: freshness, breaking: freshness }),
        // Fail closed if policy rules change beyond what this rules engine implements.
        minimum_evidence: z.object({
            ordinary_evergreen_claim: z.object({ preferred: z.tuple([z.literal("one_tier_a_or_b_source")]),
                fallback: z.tuple([z.literal("two_credible_independent_sources")]) }),
            important_current_claim: z.object({ preferred: z.tuple([z.literal("one_current_tier_a_source"),
                z.literal("one_independent_confirmation_when_practical")]) }),
            breaking_or_disputed_claim: z.object({ required: z.tuple([z.literal("primary_or_authoritative_confirmation"),
                z.literal("second_independent_credible_source")]) }),
            numerical_claim: z.object({ required: z.tuple([z.literal("traceable_original_dataset_or_primary_source_when_available")]) }),
        }),
        source_selection: z.object({ independence_check: z.object({ required_for: z.array(z.enum([
            "breaking_news", "disputed_claim", "safety_relevant_claim", "major_statistics",
        ])) }) }),
        numerical_verification: z.object({ requirements: z.array(z.enum(["preserve_original_units", "preserve_time_period",
            "preserve_geographic_scope", "verify_denominator", "verify_percentage_base", "recalculate_derived_numbers"])) }),
        human_review_required: z.object({ always: z.array(z.enum(["unresolved_source_conflict", "potentially_defamatory_claim",
            "breaking_claim_without_clear_primary_confirmation", "highly_sensitive_real_world_claim",
            "major_statistic_with_unclear_methodology", "low_confidence_core_claim"])) }),
    }).parse(readPolicy("research-policy.yaml"));
}
export type ResearchVerificationPolicy = ReturnType<typeof loadResearchVerificationPolicy>;
