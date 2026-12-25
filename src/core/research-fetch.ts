import { spendResearchBudget } from "./research-budget.js";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import https from "node:https";
import { Readable } from "node:stream";
import { loadResearchSecurityPolicy } from "./research-policy.js";

export class ResearchFetchError extends Error {}

export class ResearchHostRequestBudgetError extends ResearchFetchError {
    readonly code = "source_host_request_budget_exhausted" as const;
    constructor() { super("source_host_request_budget_exhausted"); }
}

export interface ProtectedHostRequestDiagnostic {
    invocationId:string;
    targetHostname:"www.qrcode.com";
    phase:"reservation"|"outcome";
    attemptNumber:number;
    admitted:boolean;
    failureCategory:string|null;
    redirectHop:number;
    remainingAllowance:number;
}

/** One per persisted discovery invocation. Reservation is synchronous and shared by its async work. */
export class DensoHostRequestGuard {
    private attempts=0;
    constructor(
        readonly invocationId:string,
        private readonly onDiagnostic?:(diagnostic:ProtectedHostRequestDiagnostic)=>void,
    ) {
        if(typeof invocationId!=="string" || !invocationId.trim())throw new Error("source_host_request_guard_invocation_required");
    }

    beforeTransport(url:URL,redirectHop:number):void {
        if(typeof this.invocationId!=="string" || !this.invocationId.trim() || !Number.isInteger(this.attempts) || this.attempts<0 || this.attempts>1)
            throw new ResearchHostRequestBudgetError();
        const hostname=url.hostname.replace(/\.$/,"").toLowerCase();
        if(hostname!=="www.qrcode.com")return;
        const attemptNumber=this.attempts+1;
        if(this.attempts>=1) {
            this.onDiagnostic?.({invocationId:this.invocationId,targetHostname:"www.qrcode.com",attemptNumber,
                phase:"reservation",admitted:false,failureCategory:"source_host_request_budget_exhausted",redirectHop,remainingAllowance:0});
            throw new ResearchHostRequestBudgetError();
        }
        // Spend before transport. A failed or interrupted request is never refunded.
        this.attempts++;
        this.onDiagnostic?.({invocationId:this.invocationId,targetHostname:"www.qrcode.com",attemptNumber,
            phase:"reservation",admitted:true,failureCategory:null,redirectHop,remainingAllowance:0});
    }

    recordOutcome(url:URL,redirectHop:number,failureCategory:string|null):void {
        const hostname=url.hostname.replace(/\.$/,"").toLowerCase();
        if(hostname!=="www.qrcode.com" || this.attempts===0)return;
        this.onDiagnostic?.({invocationId:this.invocationId,targetHostname:"www.qrcode.com",attemptNumber:1,
            phase:"outcome",admitted:true,failureCategory,redirectHop,remainingAllowance:0});
    }

    get remainingAllowance():number { return Math.max(0,1-this.attempts); }
}

export interface ResearchSecurityAudit {
    redirectStatus?: number;
    redirectTarget?: string;
    rejectedHostname?: string;
    rejectedPath?: string;
    permissionStatus?: "allowed" | "approval_required" | "blocked_by_policy";
    permissionReason?: string;
}

export class ResearchSecurityError extends ResearchFetchError {
    constructor(message: string, public readonly audit?: ResearchSecurityAudit) {
        super(message);
    }
}

export type ResearchDnsLookup = (hostname: string) => Promise<{ address: string; family: number }[]>;
export type ResearchTransport = (url: URL, options: {
    signal: AbortSignal;
    address: string;
    family: number;
    redirect: "manual";
    accept?: string;
}) => Promise<Response>;

const blockedIPv4 = new BlockList();
for (const [address, prefix] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
    ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
    ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
    ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedIPv4.addSubnet(address, prefix, "ipv4");
blockedIPv4.addAddress("168.63.129.16", "ipv4"); // Azure platform virtual IP
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
const blockedIPv6 = new BlockList();
// Exclude transition/tunnel and documentation ranges as well as non-global IPs.
blockedIPv6.addSubnet("2001::", 23, "ipv6");
blockedIPv6.addSubnet("2001:db8::", 32, "ipv6");
blockedIPv6.addSubnet("2002::", 16, "ipv6");

export function isPublicResearchAddress(address: string): boolean {
    if (isIP(address) === 4) return !blockedIPv4.check(address, "ipv4");
    if (isIP(address) === 6) {
        return globalIPv6.check(address, "ipv6") && !blockedIPv6.check(address, "ipv6");
    }
    return false;
}

// HTTPS connects to the validated IP, retaining the original Host and TLS
// hostname verification. There is no second DNS resolution or proxy fallback.
export const pinnedHttpsTransport: ResearchTransport = (url, options) => new Promise((resolve, reject) => {
    const req = https.request(url, {
        agent: false,
        signal: options.signal,
        lookup: (_hostname, _options, callback) => {
            if (_options.all) callback(null, [{ address: options.address, family: options.family }]);
            else callback(null, options.address, options.family);
        },
        headers: {
            "User-Agent": "OddlyTechnicalResearch/0.1",
            Accept: options.accept ?? "text/html",
            "Accept-Encoding": "identity",
        },
    }, (incoming) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        }
        const status = incoming.statusCode ?? 502;
        if ([204, 205, 304].includes(status)) {
            incoming.resume();
            resolve(new Response(null, { status, headers }));
        } else {
            resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers }));
        }
    });
    req.on("error", reject);
    req.end();
});

export interface ResearchFetchDependencies {
    beforeRequest?: (url:URL)=>void;
    signal?: AbortSignal;
    lookup?: ResearchDnsLookup;
    fetch?: ResearchTransport;
    permission?: (rawUrl:string) => ResearchPermission;
    densoHostRequestGuard?:DensoHostRequestGuard;
    enforceRobots?:boolean;
    robotsCheckedHosts?:Set<string>;
    rejectRedirects?:boolean;
}

function robotsRules(text:string,userAgent="OddlyTechnicalResearch/0.1"):Array<{allow:boolean;path:string}>{
    const groups:Array<{agents:string[];rules:Array<{allow:boolean;path:string}>;crawlDelay:boolean}>=[];let current:{agents:string[];rules:Array<{allow:boolean;path:string}>;crawlDelay:boolean}|null=null;
    for(const raw of text.split(/\r?\n/u)){const line=raw.replace(/#.*$/u,"").trim();if(!line)continue;const split=line.indexOf(":");if(split<1)continue;
        const key=line.slice(0,split).trim().toLowerCase(),value=line.slice(split+1).trim();
        if(key==="user-agent") {if(!current||current.rules.length){current={agents:[],rules:[],crawlDelay:false};groups.push(current);}current.agents.push(value.toLowerCase());continue;}
        if(!current)continue;
        if(key==="allow"||key==="disallow"){if(value)current.rules.push({allow:key==="allow",path:value});}
        if(key==="crawl-delay"&&Number(value)>0)current.crawlDelay=true;
        if(key==="request-rate")current.crawlDelay=true;
    }
    const specific=groups.filter(group=>group.agents.some(agent=>agent!=="*"&&userAgent.toLowerCase().includes(agent)));
    const applicable=specific.length?specific:groups.filter(group=>group.agents.includes("*"));
    if(applicable.some(group=>group.crawlDelay))throw new ResearchSecurityError("Robots policy specifies a crawl delay/rate; automated fetch is held for review");
    return applicable.flatMap(group=>group.rules);
}
function robotsPathMatches(pattern:string,target:string):boolean{
    const anchored=pattern.endsWith("$");const source=anchored?pattern.slice(0,-1):pattern;
    const escaped=source.replace(/[.+?^${}()|[\]\\]/gu,"\\$&").replace(/\*/gu,".*");
    try{return new RegExp(`^${escaped}${anchored?"$":""}`,"u").test(target);}catch{return false;}
}
function assertRobotsAllowed(text:string,target:URL):void{
    const rules=robotsRules(text);const pathAndQuery=`${target.pathname}${target.search}`;
    const matches=rules.filter(rule=>robotsPathMatches(rule.path,pathAndQuery)).sort((a,b)=>b.path.replace(/[\*$]/gu,"").length-a.path.replace(/[\*$]/gu,"").length);
    const winner=matches[0];if(winner&&!winner.allow)throw new ResearchSecurityError("Robots policy disallows automated access to this path");
}

function parseExternalUrl(rawUrl: string): URL {
    let url: URL;
    try { url = new URL(rawUrl); }
    catch { throw new ResearchSecurityError("Invalid research URL"); }
    if (url.username || url.password) throw new ResearchSecurityError("URL credentials are prohibited");
    return url;
}

export type ResearchPermission = {status:"allowed"|"approval_required"|"blocked_by_policy";reason:string};
export function researchUrlPermission(rawUrl:string): ResearchPermission {
    let url:URL;
    try { url=parseExternalUrl(rawUrl); } catch { return {status:"blocked_by_policy",reason:"invalid_url_or_credentials"}; }
    const policy=loadResearchSecurityPolicy();
    if (!policy.allowedSchemes.some(s=>url.protocol===`${s}:`)) return {status:"blocked_by_policy",reason:"https_required"};
    const host=url.hostname.replace(/^\[|\]$/g,"").replace(/\.$/,"").toLowerCase();
    if (host==="localhost" || host.endsWith(".localhost") || (isIP(host) && !isPublicResearchAddress(host)))
        return {status:"blocked_by_policy",reason:"unsafe_host"};
    if (policy.allowedExactUrls.some(entry=>{
        try { return url.href===new URL(entry).href; } catch { return false; }
    })) return {status:"allowed",reason:"trusted_exact_url_policy"};
    const allowed=policy.allowedDomains.some(entry=>{
        const approved=new URL(`https://${entry}`);
        return (host===approved.hostname || host.endsWith(`.${approved.hostname}`)) &&
            (approved.pathname==="/" || url.pathname===approved.pathname || url.pathname.startsWith(`${approved.pathname}/`));
    });
    return allowed ? {status:"allowed",reason:"trusted_network_policy"} : {status:"approval_required",reason:"domain_not_allowed"};
}

function safeRedirectTarget(rawUrl: string): { target: string; hostname: string; path: string } | null {
    try {
        const url = new URL(rawUrl);
        return { target: `${url.origin}${url.pathname}`, hostname: url.hostname, path: url.pathname };
    } catch { return null; }
}

export async function fetchResearchHtml(rawUrl: string, dependencies: ResearchFetchDependencies = {}) {
    return fetchResearchDocument(rawUrl, dependencies, ["text/html"]);
}

// Same pinned-DNS, redirect and size protections for configured search adapters.
export async function fetchResearchDocument(rawUrl: string, dependencies: ResearchFetchDependencies = {},
    acceptedTypes=["text/html"], firstRequestBudgeted=false) {
    const policy = loadResearchSecurityPolicy();
    const resolve = dependencies.lookup ?? ((hostname) => lookup(hostname, { all: true, verbatim: true }));
    const transport = dependencies.fetch ?? pinnedHttpsTransport;
    const signal = dependencies.signal ? AbortSignal.any([dependencies.signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
    // DNS and mocked transports must also obey the whole-fetch deadline.
    async function withinDeadline<T>(work: Promise<T>): Promise<T> {
        signal.throwIfAborted();
        let abort: () => void = () => {};
        try {
            return await Promise.race([work, new Promise<never>((_resolve, reject) => {
                abort = () => reject(new ResearchFetchError("Research fetch timed out"));
                signal.addEventListener("abort", abort, { once: true });
            })]);
        } finally { signal.removeEventListener("abort", abort); }
    }
    let url = parseExternalUrl(rawUrl);
    let redirectAudit: ResearchSecurityAudit | undefined;
    const robotsCheckedHosts=dependencies.robotsCheckedHosts??new Set<string>();
    for (let redirects = 0; ; redirects += 1) {
        dependencies.beforeRequest?.(url);
        if (!policy.allowedSchemes.some((scheme) => url.protocol === `${scheme}:`)) {
            throw new ResearchSecurityError("External research URLs must use HTTPS");
        }
        const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
        if (hostname === "localhost" || hostname.endsWith(".localhost") ||
            (isIP(hostname) && !isPublicResearchAddress(hostname))) {
            throw new ResearchSecurityError("Unsafe research host");
        }
        const permission = dependencies.permission ? dependencies.permission(url.href) : researchUrlPermission(url.href);
        if (permission.status !== "allowed") throw new ResearchSecurityError("Research URL is not permitted", redirectAudit && {
            ...redirectAudit, rejectedHostname: hostname, rejectedPath: url.pathname,
            permissionStatus: permission.status, permissionReason: permission.reason,
        });
        const addresses = isIP(hostname)
            ? [{ address: hostname, family: isIP(hostname) }]
            : await withinDeadline(resolve(hostname));
        if (addresses.length === 0 || addresses.some((item) =>
            !isPublicResearchAddress(item.address) || isIP(item.address) !== item.family)) {
            throw new ResearchSecurityError("Research DNS resolved an unsafe address", redirectAudit && {
                ...redirectAudit, rejectedHostname: hostname, rejectedPath: url.pathname,
                permissionStatus: "blocked_by_policy", permissionReason: "unsafe_host",
            });
        }
        const address = addresses[0]!;
        if(dependencies.enforceRobots&&!robotsCheckedHosts.has(hostname)&&url.pathname!=="/robots.txt"){
            const robotsUrl=new URL("/robots.txt",url.origin);
            const originalPermission=dependencies.permission;
            const robotsDependencies:ResearchFetchDependencies={...dependencies,enforceRobots:false,robotsCheckedHosts,rejectRedirects:true,
                permission:(raw)=>{const target=new URL(raw);if(target.hostname.toLowerCase()===hostname&&target.pathname==="/robots.txt")return{status:"allowed",reason:"same_host_robots_policy_probe"};return originalPermission?originalPermission(raw):researchUrlPermission(raw);},
                fetch:async(target,options)=>{const response=await transport(target,options);if(response.status===404){void response.body?.cancel().catch(()=>{});return new Response("",{status:200,headers:{"content-type":"text/plain"}});}return response;}};
            const robots=await fetchResearchDocument(robotsUrl.href,robotsDependencies,["text/plain"]);
            assertRobotsAllowed(robots.html,url);robotsCheckedHosts.add(hostname);
        }
        if (!firstRequestBudgeted || redirects>0) spendResearchBudget("network");
        // This is after URL permission and DNS/SSRF validation, immediately before
        // the manual-redirect transport boundary. Every redirect hop is checked.
        if(dependencies.densoHostRequestGuard && !(dependencies.densoHostRequestGuard instanceof DensoHostRequestGuard))
            throw new ResearchHostRequestBudgetError();
        dependencies.densoHostRequestGuard?.beforeTransport(url,redirects);
        let response:Response;
        try {
            response = await withinDeadline(transport(url, { ...address, signal, redirect: "manual", accept:acceptedTypes.join(", ") }));
        } catch(error) {
            const message=error instanceof Error ? error.message : "";
            const category=signal.aborted || /timeout|timed out|abort/i.test(message) ? "transport_timeout" : "transport_failed";
            dependencies.densoHostRequestGuard?.recordOutcome(url,redirects,category);
            throw error;
        }
        dependencies.densoHostRequestGuard?.recordOutcome(url,redirects,response.ok ? null : `http_${response.status}`);
        try {
            if (response.redirected || (response.url && new URL(response.url).href !== url.href)) {
                throw new ResearchSecurityError("Transport followed an unvalidated redirect");
            }
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                if(dependencies.rejectRedirects)throw new ResearchSecurityError("Research policy document redirects; automated fetch is held for review");
                if (redirects >= policy.maxRedirects) throw new ResearchSecurityError("Research redirect limit exceeded");
                const location = response.headers.get("location");
                if (!location) throw new ResearchFetchError("Redirect has no Location header");
                const redirectUrl = new URL(location, url).href;
                const redirectTarget = safeRedirectTarget(redirectUrl);
                try { url = parseExternalUrl(redirectUrl); }
                catch (error) {
                    if (error instanceof ResearchSecurityError) throw error;
                    throw new ResearchSecurityError("Invalid redirect URL");
                }
                redirectAudit = redirectTarget ? {
                    redirectStatus: response.status,
                    redirectTarget: redirectTarget.target,
                    rejectedHostname: redirectTarget.hostname,
                    rejectedPath: redirectTarget.path,
                    permissionStatus: (dependencies.permission ? dependencies.permission(url.href) : researchUrlPermission(url.href)).status,
                    permissionReason: (dependencies.permission ? dependencies.permission(url.href) : researchUrlPermission(url.href)).reason,
                } : { redirectStatus: response.status };
                continue;
            }
            if (!response.ok) throw new ResearchFetchError(`Research HTTP status ${response.status}`);
            const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
            if (!acceptedTypes.includes(contentType)) throw new ResearchFetchError("Unsupported research content type");
            const encoding = response.headers.get("content-encoding");
            if (encoding && encoding !== "identity") throw new ResearchFetchError("Unsupported research content encoding");
            const length = response.headers.get("content-length");
            if (length !== null && (!/^\d+$/.test(length) || Number(length) > policy.maxResponseBytes)) {
                throw new ResearchSecurityError("Research Content-Length exceeds response limit or is invalid");
            }
            if (!response.body) throw new ResearchFetchError("Research response has no body");
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let contentBytes = 0;
            try {
                for (;;) {
                    let chunk:ReadableStreamReadResult<Uint8Array>;
                    try { chunk = await withinDeadline(reader.read()); }
                    catch(error) {
                        const message=error instanceof Error ? error.message : "";
                        const category=signal.aborted || /timeout|timed out|abort/i.test(message) ? "response_body_timeout" : "response_body_failed";
                        dependencies.densoHostRequestGuard?.recordOutcome(url,redirects,category);
                        throw error;
                    }
                    if (chunk.done) break;
                    contentBytes += chunk.value.byteLength;
                    if (contentBytes > policy.maxResponseBytes) throw new ResearchSecurityError("Research streaming response exceeds size limit");
                    chunks.push(chunk.value);
                }
            } finally {
                void reader.cancel().catch(() => {});
                reader.releaseLock();
            }
            return { html: Buffer.concat(chunks).toString("utf8"), contentBytes, contentType,
                canonicalUrl: url.href, domain: hostname, httpStatus: response.status };
        } finally {
            if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
        }
    }
}
