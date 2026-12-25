import fs from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

export const DiscoveryConfigSchema=z.object({
    version:z.string().min(1), max_rounds:z.number().int().min(1).max(10),
    max_queries_per_round:z.number().int().min(6).max(12),
    max_sources_per_round:z.number().int().min(1).max(8), max_total_sources:z.number().int().min(1).max(32),
    max_results_per_query:z.number().int().min(1).max(30), max_llm_calls:z.number().int().min(0).max(256),
    max_llm_calls_by_operation:z.object({topic_evaluation:z.number().int().min(0).max(128).default(8),
        verification_initial:z.number().int().min(0).max(128).default(40),targeted_extraction:z.number().int().min(0).max(128).default(8),
        verification_after_local_review:z.number().int().min(0).max(128).default(12),source_extraction:z.number().int().min(0).max(128).default(8),
        verification_after_source_extraction:z.number().int().min(0).max(128).default(40),model_readiness:z.number().int().min(0).max(128).default(4),
        provider_health:z.number().int().min(0).max(128).default(2),llm_inference:z.number().int().min(0).max(128).default(8),other:z.number().int().min(0).max(128).default(8)}).strict().optional(),
    max_network_requests:z.number().int().min(0).max(256), provider_timeout_ms:z.number().int().min(100).max(30000),
    max_targeted_extractions:z.number().int().min(0).max(8).default(3),
    max_targeted_chunks:z.number().int().min(1).max(6).default(2),
    provider:z.discriminatedUnion("kind",[
        z.object({kind:z.literal("none")}).strict(),
        z.object({kind:z.literal("json_endpoint"),endpoint:z.url().refine(s=>new URL(s).protocol==="https:")}).strict(),
        z.object({kind:z.literal("searxng"),endpoint:z.url().refine(s=>{try{return ["http:","https:"].includes(new URL(s).protocol);}catch{return false;}})}).strict(),
    ]),
}).strict();
export type DiscoveryConfig=z.infer<typeof DiscoveryConfigSchema>;
export function loadDiscoveryConfig():DiscoveryConfig {
    return DiscoveryConfigSchema.parse(parse(fs.readFileSync("config/research-discovery.yaml","utf8")));
}
