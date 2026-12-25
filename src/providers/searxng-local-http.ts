import http from "node:http";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { loadResearchSecurityPolicy } from "../core/research-policy.js";
import { ResearchFetchError, ResearchSecurityError, type ResearchFetchDependencies, type ResearchTransport } from "../core/research-fetch.js";
import { spendResearchBudget } from "../core/research-budget.js";
import { abortable } from "../core/verification-work.js";

const loopback=(address:string)=>address==="127.0.0.1" || address==="::1";
export function isLocalSearxngEndpoint(url:URL):boolean {
    return ["localhost","127.0.0.1","[::1]"].includes(url.hostname);
}
// This transport is private to the configured SearXNG adapter. Discovered URLs
// never enter this path; research-source fetching still rejects localhost/HTTP.
const pinnedLocalHttp:ResearchTransport=(url,options)=>new Promise((resolve,reject)=>{
    const request=http.request(url,{agent:false,signal:options.signal,
        lookup:(_host,opts,callback)=>opts.all ? callback(null,[{address:options.address,family:options.family}]) : callback(null,options.address,options.family),
        headers:{Accept:"application/json","Accept-Encoding":"identity","User-Agent":"OddlyTechnicalResearch/0.1"},
    },incoming=>{
        const headers=new Headers();
        for(const [key,value] of Object.entries(incoming.headers))if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(", "):value);
        const status=incoming.statusCode ?? 502;
        if([204,205,304].includes(status)){incoming.resume();resolve(new Response(null,{status,headers}));}
        else resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>,{status,headers}));
    });
    request.on("error",reject);request.end();
});

export async function fetchLocalSearxngJson(initial:URL,dependencies:ResearchFetchDependencies={}):Promise<string> {
    const policy=loadResearchSecurityPolicy();
    if(!policy.localhostHttpAllowed || initial.protocol!=="http:" || !isLocalSearxngEndpoint(initial) || initial.username || initial.password)
        throw new ResearchSecurityError("Local SearXNG HTTP is not permitted by security policy");
    const signal=dependencies.signal ? AbortSignal.any([dependencies.signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
    const resolve=dependencies.lookup ?? ((host:string)=>lookup(host,{all:true,verbatim:true}));
    const transport=dependencies.fetch ?? pinnedLocalHttp;
    let url=initial;
    for(let redirects=0;;redirects++) {
        signal.throwIfAborted();
        // Even a local provider cannot redirect queries to another service/port.
        if(url.origin!==initial.origin || url.username || url.password || url.pathname!=="/search")
            throw new ResearchSecurityError("Local SearXNG redirect left the configured search endpoint");
        const host=url.hostname.replace(/^\[|\]$/g,"");
        const addresses=isIP(host) ? [{address:host,family:isIP(host)}] : await abortable(resolve(host),signal);
        if(!addresses.length || addresses.some(a=>!loopback(a.address) || isIP(a.address)!==a.family))
            throw new ResearchSecurityError("Local SearXNG DNS must resolve only to loopback");
        // Discovery orchestration already charged the initial search request.
        if(redirects>0)spendResearchBudget("network");
        const address=addresses.find(a=>a.family===4) ?? addresses[0]!;
        const response=await abortable(transport(url,{...address,signal,redirect:"manual",accept:"application/json"}),signal);
        try {
            if(response.redirected || (response.url && response.url!==url.href))throw new ResearchSecurityError("Unvalidated SearXNG redirect");
            if([301,302,303,307,308].includes(response.status)) {
                if(redirects>=policy.maxRedirects)throw new ResearchSecurityError("SearXNG redirect limit exceeded");
                const location=response.headers.get("location");if(!location)throw new ResearchFetchError("SearXNG redirect has no location");
                url=new URL(location,url);continue;
            }
            if(!response.ok)throw new ResearchFetchError("SearXNG HTTP request failed");
            if(response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()!=="application/json")throw new ResearchFetchError("SearXNG response must be JSON");
            const encoding=response.headers.get("content-encoding");
            if(encoding && encoding!=="identity")throw new ResearchFetchError("Unsupported SearXNG response encoding");
            const length=response.headers.get("content-length");
            if(length!==null && (!/^\d+$/.test(length) || Number(length)>policy.maxResponseBytes))throw new ResearchSecurityError("SearXNG response size limit exceeded");
            if(!response.body)throw new ResearchFetchError("SearXNG response has no body");
            const reader=response.body.getReader(),chunks:Uint8Array[]=[];
            let bytes=0;
            try {
                for(;;){const chunk=await abortable(reader.read(),signal);if(chunk.done)break;
                    bytes+=chunk.value.byteLength;if(bytes>policy.maxResponseBytes)throw new ResearchSecurityError("SearXNG response size limit exceeded");
                    chunks.push(chunk.value);
                }
            }finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
            return Buffer.concat(chunks).toString("utf8");
        }finally{if(response.body && !response.body.locked)void response.body.cancel().catch(()=>{});}
    }
}
