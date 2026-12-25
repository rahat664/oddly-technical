import { z } from "zod";
import type { DiscoveryConfig } from "../core/research-discovery-config.js";
import { fetchResearchDocument, researchUrlPermission, type ResearchFetchDependencies } from "../core/research-fetch.js";
import { searxngProvider } from "./searxng.js";

export const DiscoveryResultSchema=z.object({
    url:z.string().min(1).max(4096),title:z.string().max(1000),snippet:z.string().max(3000).optional(),
    rank:z.number().int().min(1),provider:z.string().min(1).max(100),discovered_at:z.iso.datetime(),
}).strict();
export type DiscoveryResult=z.infer<typeof DiscoveryResultSchema>;
export interface DiscoveryProvider {
    readonly name:string;
    search(query:string, options:{limit:number;signal:AbortSignal}):Promise<DiscoveryResult[]>;
}
// Provider-specific credentials/permissions belong in adapters, never in core.
// GET endpoint?q=<query>&limit=<n> -> {results:[{url,title,snippet?,rank}]}.
export function configuredDiscoveryProvider(config:DiscoveryConfig,dependencies:ResearchFetchDependencies={}):DiscoveryProvider {
    if (config.provider.kind==="none") throw new Error("Research discovery provider is not configured. Set provider in config/research-discovery.yaml to a reviewed HTTPS JSON search endpoint.");
    if (config.provider.kind==="searxng") return searxngProvider(config.provider.endpoint,dependencies);
    const endpoint=config.provider.endpoint;
    if (researchUrlPermission(endpoint).status!=="allowed") throw new Error("Research discovery provider endpoint requires security-policy approval.");
    return {name:"json_endpoint",async search(query,{limit,signal}) {
        signal.throwIfAborted();
        const url=new URL(endpoint);url.searchParams.set("q",query);url.searchParams.set("limit",String(limit));
        const response=await fetchResearchDocument(url.href,{...dependencies,signal},["application/json"],true);
        signal.throwIfAborted();
        const schema=z.object({results:z.array(z.object({url:z.string(),title:z.string(),snippet:z.string().optional(),rank:z.number().int().positive()}).strict()).max(limit)}).strict();
        return schema.parse(JSON.parse(response.html)).results.map(r=>DiscoveryResultSchema.parse({...r,provider:"json_endpoint",discovered_at:new Date().toISOString()}));
    }};
}
