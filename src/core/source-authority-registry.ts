import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const ScopedAuthorityRuleSchema=z.object({authority_kind:z.enum(["official_first_party","authoritative","academic_institutional_technical","supplier_technical"]),tier:z.enum(["A","B","C","D"]),publisher:z.string().min(1),applies_to:z.array(z.string().min(1)).min(1),topic_terms:z.array(z.string().min(1)).min(1),topic_context_terms:z.array(z.string().min(1)).min(1),claim_terms:z.array(z.string().min(1)).min(1),path_exact:z.array(z.string().startsWith("/")).optional(),path_prefixes:z.array(z.string().startsWith("/")).optional(),query_exact:z.array(z.string()).optional()}).strict().superRefine((rule,ctx)=>{
    if(Boolean(rule.path_exact)===Boolean(rule.path_prefixes))ctx.addIssue({code:"custom",message:"Scoped authority requires exactly one exact path or path-prefix boundary"});
    if(rule.authority_kind==="official_first_party"&&rule.tier!=="A")ctx.addIssue({code:"custom",message:"First-party scoped authority requires Tier A"});
    if(rule.authority_kind==="supplier_technical"&&(rule.tier!=="B"||!rule.path_exact))ctx.addIssue({code:"custom",message:"Supplier technical scoped authority requires Tier B and an exact path"});
});

export const AuthorityEntrySchema = z.object({
    publisher: z.string().min(1).optional(),
    authority_kind: z.enum(["official_first_party", "authoritative", "academic_institutional_technical", "supplier_technical", "reporting", "secondary_explainer", "community", "patent_repository"]),
    tier: z.enum(["A", "B", "C", "D", "E"]).nullable(),
    confidence: z.number().min(0).max(100).optional(),
    applies_to: z.array(z.string().min(1)).min(1),
    topic_terms: z.array(z.string().min(1)).min(1).optional(),
    topic_context_terms: z.array(z.string().min(1)).min(1).optional(),
    claim_terms: z.array(z.string().min(1)).min(1).optional(),
    path_terms: z.array(z.string().min(1)).min(1).optional(),
    path_exact: z.array(z.string().startsWith("/")).min(1).optional(),
    query_exact: z.array(z.string()).min(1).optional(),
    scoped_rules:z.array(ScopedAuthorityRuleSchema).min(1).optional(),
    path_prefixes: z.array(z.string().startsWith("/")).min(1).optional(),
    reviewed_reference: z.url().optional(),
}).strict().superRefine((entry, ctx) => {
    if (entry.authority_kind === "official_first_party" && (!entry.topic_terms || !entry.claim_terms))
        ctx.addIssue({ code: "custom", message: "First-party authority requires topic and claim scope" });
    if (entry.authority_kind === "official_first_party" && entry.tier !== "A")
        ctx.addIssue({ code: "custom", message: "First-party authority requires Tier A" });
    if (entry.authority_kind === "supplier_technical" && (entry.tier !== "B" || !entry.scoped_rules))
        ctx.addIssue({ code: "custom", message: "Supplier technical authority requires Tier B scoped rules" });
    if ((entry.tier === "E") !== (entry.authority_kind === "community"))
        ctx.addIssue({ code: "custom", message: "Tier E is reserved for community sources" });
    if (entry.authority_kind === "patent_repository" && entry.tier !== null)
        ctx.addIssue({ code: "custom", message: "Repository identity alone cannot grant document authority" });
});
export const AuthorityRegistrySchema = z.object({ version: z.string().min(1),
    domains: z.record(z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/), AuthorityEntrySchema),
}).strict();
export type AuthorityRegistry = z.infer<typeof AuthorityRegistrySchema>;
export function loadAuthorityRegistry(): AuthorityRegistry {
    return AuthorityRegistrySchema.parse(parse(fs.readFileSync(path.resolve(process.cwd(), "config/source-authority-registry.yaml"), "utf8"), { merge: true }));
}
export function lookupAuthority(host: string, registry: AuthorityRegistry) {
    const domain = Object.keys(registry.domains).filter(domain => host === domain || host.endsWith(`.${domain}`))
        .sort((a,b) => b.length-a.length)[0];
    return domain ? registry.domains[domain] : undefined;
}
export function matchesAuthorityTerms(text: string, terms: string[]): boolean {
    const normalized = ` ${text.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ")} `;
    return terms.some(term => normalized.includes(` ${term.toLowerCase()} `));
}
