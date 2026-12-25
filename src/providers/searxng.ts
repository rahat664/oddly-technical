import { z } from "zod";
import { DiscoveryResultSchema, type DiscoveryProvider, type DiscoveryResult } from "./research-discovery.js";
import { DiscoveryProviderError } from "./discovery-provider-error.js";
import { fetchLocalSearxngJson, isLocalSearxngEndpoint } from "./searxng-local-http.js";
import { fetchResearchDocument, researchUrlPermission, ResearchSecurityError, type ResearchFetchDependencies } from "../core/research-fetch.js";
import { loadResearchSecurityPolicy } from "../core/research-policy.js";
import { ResearchBudgetExceeded } from "../core/research-budget.js";

const SearxngResponseSchema=z.object({results:z.array(z.unknown()).max(1000)});
const SearxngResultSchema=z.object({
    url:z.url().max(4096).refine(value=>{try{const url=new URL(value);return ["http:","https:"].includes(url.protocol) && !url.username && !url.password;}catch{return false;}}),
    title:z.string().trim().min(1).max(1000),
    content:z.string().max(3000).nullable().optional(),description:z.string().max(3000).nullable().optional(),
});
export function parseSearxngResults(data:unknown,limit:number,discoveredAt=new Date().toISOString()):DiscoveryResult[] {
    z.number().int().min(1).max(30).parse(limit);
    const response=SearxngResponseSchema.parse(data),results:DiscoveryResult[]=[];
    for(const [index,item] of response.results.entries()) {
        const parsed=SearxngResultSchema.safeParse(item);if(!parsed.success)continue;
        const {url,title,content,description}=parsed.data;
        const snippet=content?.trim() || description?.trim();
        results.push(DiscoveryResultSchema.parse({url,title,...(snippet ? {snippet}:{}),rank:index+1,provider:"searxng",discovered_at:discoveredAt}));
        if(results.length===limit)break;
    }
    return results;
}
export function searxngProvider(endpoint:string,dependencies:ResearchFetchDependencies={}):DiscoveryProvider {
    const base=new URL(endpoint),search=new URL("/search",base);
    const local=base.protocol==="http:" && isLocalSearxngEndpoint(base);
    if(base.username || base.password || (local ? !loadResearchSecurityPolicy().localhostHttpAllowed :
        base.protocol!=="https:" || researchUrlPermission(search.href).status!=="allowed"))
        throw new DiscoveryProviderError("provider_blocked_by_policy","SearXNG provider endpoint requires security-policy approval; HTTP is permitted only for a configured loopback instance.");
    return {name:"searxng",async search(query,{limit,signal}) {
        signal.throwIfAborted();z.number().int().min(1).max(30).parse(limit);
        const url=new URL(search);url.searchParams.set("q",query);url.searchParams.set("format","json");url.searchParams.set("language","en");
        let text:string;
        try {
            const fetchDependencies={...dependencies,signal};
            text=local ? await fetchLocalSearxngJson(url,fetchDependencies) :
                (await fetchResearchDocument(url.href,fetchDependencies,["application/json"],true)).html;
        }catch(error){
            if(signal.aborted || error instanceof ResearchBudgetExceeded)throw error;
            if(error instanceof ResearchSecurityError)throw new DiscoveryProviderError("provider_blocked_by_policy","SearXNG response or redirect was blocked by network/size policy.");
            throw new DiscoveryProviderError("provider_unavailable",local ?
                "Local SearXNG is unavailable. Start the configured instance and enable its JSON Search API." :
                "SearXNG is unavailable. Check the configured HTTPS endpoint and JSON Search API.");
        }
        try{return parseSearxngResults(JSON.parse(text),limit);}
        catch{throw new DiscoveryProviderError("provider_invalid_response","SearXNG returned malformed or oversized JSON search results.");}
    }};
}
