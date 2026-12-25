import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ClientRequest, IncomingMessage } from "node:http";
import Database from "better-sqlite3";
import { initializeSchema } from "../db/schema.js";
import { extractExplicitUpdateDateFromHtml, fetchResearchSource } from "../core/research-source.js";
import { DensoHostRequestGuard, fetchResearchHtml, isPublicResearchAddress, type ResearchFetchDependencies } from "../core/research-fetch.js";
import { loadResearchSecurityPolicy } from "../core/research-policy.js";

const url = "https://en.wikipedia.org/wiki/Test?token=not-for-logs";
const text = "This is source evidence about a specific technical mechanism. ".repeat(6);
const html = `<html><head><title>Source title</title><meta property="og:site_name" content="Publisher name">
    <meta property="article:published_time" content="2026-09-08T12:00:00Z"></head>
    <body><script>RUN SECRET COMMAND</script><form>steal credentials</form><main>${text}</main></body></html>`;
const safeDns = async () => [{ address: "93.184.216.34", family: 4 }];
const response = () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });

test("autonomous source fetch obeys robots disallow and permits a 404 robots file",async()=>{
    const requests:string[]=[];
    await assert.rejects(fetchResearchHtml("https://new-source.example/article",{enforceRobots:true,permission:()=>({status:"allowed",reason:"test"}),lookup:safeDns,fetch:async(target)=>{
        requests.push(target.pathname);return target.pathname==="/robots.txt"?new Response("User-agent: *\nDisallow: /article",{headers:{"content-type":"text/plain"}}):response();
    }}),/Robots policy disallows/);
    assert.deepEqual(requests,["/robots.txt"]);
    const second:string[]=[];
    const result=await fetchResearchHtml("https://new-source.example/article",{enforceRobots:true,permission:()=>({status:"allowed",reason:"test"}),lookup:safeDns,fetch:async(target)=>{
        second.push(target.pathname);return target.pathname==="/robots.txt"?new Response(null,{status:404}):response();
    }});
    assert.equal(result.httpStatus,200);assert.deepEqual(second,["/robots.txt","/article"]);
});

function database() {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    initializeSchema(db);
    db.exec("INSERT INTO jobs (id, content_type, topic, status, current_stage) VALUES ('job', 'short', 'Test topic', 'running', 'research')");
    return db;
}

for (const unsafe of ["http://en.wikipedia.org/test", "https://localhost", "https://sub.localhost",
    "https://127.0.0.1", "https://127.1", "https://2130706433", "https://10.0.0.1", "https://172.16.0.1",
    "https://192.168.1.1", "https://169.254.169.254", "https://100.100.100.200", "https://0.0.0.0",
    "https://[::1]", "https://[fc00::1]", "https://[fd00::1]", "https://[fe80::1]", "https://[::ffff:127.0.0.1]",
    "https://user:password@en.wikipedia.org/test", "file:///etc/passwd", "https://wikipedia.org.attacker.test"]) {
    test(`external research rejects ${unsafe}`, async () => {
        let fetched = false;
        await assert.rejects(fetchResearchHtml(unsafe, {
            lookup: safeDns, fetch: async () => { fetched = true; return response(); },
        }));
        assert.equal(fetched, false);
    });
}

test("all DNS answers must be safe, including IPv6", async () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "fe80::1", "fd00::1"]) {
        await assert.rejects(fetchResearchHtml(url, {
            lookup: async () => [...await safeDns(), { address, family: address.includes(":") ? 6 : 4 }],
            fetch: async () => { assert.fail("Unsafe DNS must not connect"); },
        }), /unsafe address/);
    }
    assert.equal(isPublicResearchAddress("2606:4700:4700::1111"), true);
});

test("safe HTTPS source persists provenance and logs no content or URL secrets", async () => {
    const db = database();
    try {
        let calls = 0;
        const result = await fetchResearchSource(db, "job", url, {
            lookup: safeDns,
            fetch: async (target, options) => {
                assert.equal(options.address, "93.184.216.34");
                assert.equal(options.redirect, "manual");
                assert.ok(options.signal);
                calls += 1;
                return calls === 1 ? new Response(null, { status: 302, headers: { location: "/wiki/Final" } }) : response();
            },
        });
        assert.equal(calls, 2);
        const source = db.prepare("SELECT * FROM research_sources WHERE id = ?").get(result.id) as Record<string, unknown>;
        assert.equal(source.url, url);
        assert.equal(source.canonical_url, "https://en.wikipedia.org/wiki/Final");
        assert.equal(source.domain, "en.wikipedia.org");
        assert.equal(source.title, "Source title");
        assert.equal(source.publisher, "Publisher name");
        assert.equal(source.publication_date, "2026-09-08T12:00:00Z");
        assert.equal(source.content_type, "text/html");
        assert.equal(source.content_bytes, Buffer.byteLength(html));
        assert.equal(source.content_text, text.trim());
        assert.equal(source.content_sha256, createHash("sha256").update(text.trim()).digest("hex"));
        assert.ok(source.fetched_at);
        assert.equal(source.source_tier, null);
        assert.equal(source.freshness_class, null);
        assert.equal(source.verified_at, null);
        const events = db.prepare("SELECT * FROM events").all();
        assert.match(JSON.stringify(events), /research_source_fetch_succeeded/);
        assert.doesNotMatch(JSON.stringify(events), /not-for-logs|RUN SECRET|technical mechanism/);
    } finally { db.close(); }
});

test("historical failed source rows are retryable append-only", async () => {
    const db = database();
    try {
        db.prepare("INSERT INTO research_sources(id,job_id,url,status,metadata_json) VALUES('failed-old','job',?,'failed',?)")
            .run(url, JSON.stringify({error:"temporary fetch failure"}));
        const result = await fetchResearchSource(db, "job", url, {lookup:safeDns, fetch:async()=>response()});
        assert.equal(result.id, "failed-old");
        assert.equal((db.prepare("SELECT status FROM research_sources WHERE id='failed-old'").get() as {status:string}).status, "fetched");
        assert.match((db.prepare("SELECT metadata_json FROM research_sources WHERE id='failed-old'").get() as {metadata_json:string}).metadata_json, /origin_urls/);
    } finally { db.close(); }
});

test("explicit visible publication dates are stored with provenance, while incidental document dates are not inferred",async()=>{
    const db=database();
    try{
        const body=`<html><head><title>Aircraft window explanation</title></head><body><main><p>Posted on December 2, 2016</p>${text}</main></body></html>`;
        const result=await fetchResearchSource(db,"job","https://en.wikipedia.org/wiki/Date-test",{permission:()=>({status:"allowed",reason:"test"}),lookup:safeDns,fetch:async()=>new Response(body,{headers:{"content-type":"text/html"}})});
        const source=db.prepare("SELECT publication_date,metadata_json FROM research_sources WHERE id=?").get(result.id) as {publication_date:string|null;metadata_json:string};
        assert.equal(source.publication_date,"2016-12-02");
        assert.deepEqual(JSON.parse(source.metadata_json).publication_date_provenance,{kind:"visible_label:leading_explicit_publication_label",observedValue:"2016-12-02"});
        const unrelated=`<html><body><main><p>A cited bulletin was published on December 2, 2016. ${text}</p></main></body></html>`;
        const second=await fetchResearchSource(db,"job","https://en.wikipedia.org/wiki/Unrelated-date-test",{permission:()=>({status:"allowed",reason:"test"}),lookup:safeDns,fetch:async()=>new Response(unrelated,{headers:{"content-type":"text/html"}})});
        const undated=db.prepare("SELECT publication_date,metadata_json FROM research_sources WHERE id=?").get(second.id) as {publication_date:string|null;metadata_json:string};
        assert.equal(undated.publication_date,null);assert.equal(JSON.parse(undated.metadata_json).publication_date_provenance,null);
    }finally{db.close();}
});

test("explicit Last Updated metadata is stored separately with content and response hash provenance",async()=>{
    const db=database();
    try{
        const body=`<html><head><title>Thermos demonstration</title></head><body><main><p>Last Updated: March 27, 2026</p>${text}</main><footer>© 2026</footer></body></html>`;
        const result=await fetchResearchSource(db,"job","https://physics.example/thermos",{permission:()=>({status:"allowed",reason:"test"}),lookup:safeDns,
            fetch:async()=>new Response(body,{headers:{"content-type":"text/html"}})});
        const row=db.prepare("SELECT publication_date,content_sha256,metadata_json FROM research_sources WHERE id=?").get(result.id) as {publication_date:string|null;content_sha256:string;metadata_json:string};
        const metadata=JSON.parse(row.metadata_json);
        assert.equal(row.publication_date,null,"update date must not be relabeled as original publication date");
        assert.deepEqual(metadata.source_update_date,{date:"2026-03-27",kind:"visible_label:last_updated",sourceContentSha256:row.content_sha256,
            sourceResponseSha256:createHash("sha256").update(body).digest("hex")});
        assert.equal(extractExplicitUpdateDateFromHtml("<html><body><main><p>© 2026 Example</p>${text}</main></body></html>"),null,
            "copyright year is not a page update date");
        assert.deepEqual(extractExplicitUpdateDateFromHtml(`<html><head><meta property="article:modified_time" content="2026-03-27T00:00:00Z"></head><body>${text}</body></html>`),
            {date:"2026-03-27T00:00:00Z",provenance:"meta:article:modified_time"});
    }finally{db.close();}
});

test("PDF content is rejected by the HTML-only research fetcher without parsing or trust promotion",async()=>{
    let bodyRead=false;
    await assert.rejects(fetchResearchHtml("https://en.wikipedia.org/wiki/brochure.pdf",{permission:()=>({status:"allowed",reason:"test"}),lookup:safeDns,fetch:async()=>new Response(new ReadableStream({
        start(controller){controller.enqueue(new TextEncoder().encode("%PDF-1.7"));controller.close();},cancel(){bodyRead=true;}
    }),{headers:{"content-type":"application/pdf"}})}),/content type|Content-Type|unsupported/i);
    assert.equal(bodyRead,true);
});

test("unsafe redirect is rejected before the next fetch", async () => {
    for (const target of ["https://127.0.0.1", "http://en.wikipedia.org", "https://user:secret@en.wikipedia.org", "https://evil.test"]) {
        let calls = 0;
        await assert.rejects(fetchResearchHtml(url, {
            lookup: safeDns, fetch: async () => {
                calls += 1;
                return new Response(null, { status: 302, headers: { location: target } });
            },
        }));
        assert.equal(calls, 1);
    }
});

test("exact approved source URL redirects cannot broaden page permission",async()=>{
    const canonical="https://www.dynamsoft.com/blog/insights/read-damaged-barcodes/";
    const unapprovedInitial="https://www.dynamsoft.com/blog/insights/read-damaged-barcodes";
    let calls=0;
    await assert.rejects(fetchResearchHtml(unapprovedInitial,{lookup:safeDns,fetch:async()=>{calls++;return response();}}),/not permitted/);
    assert.equal(calls,0,"an unapproved no-slash URL must not become approved through its redirect destination");
    calls=0;
    await assert.rejects(fetchResearchHtml(canonical,{lookup:safeDns,fetch:async()=>{calls++;return new Response(null,{status:302,headers:{location:"/blog/insights/read-damaged-barcodes/related/"}});}}),/not permitted/);
    assert.equal(calls,1,"the canonical approved initial URL may be fetched, but its sibling redirect must be rejected");
});

test("rejected redirects persist redacted target diagnostics without query secrets", async () => {
    const db = database();
    try {
        await assert.rejects(fetchResearchSource(db, "job", url, {
            lookup: safeDns,
            fetch: async () => new Response(null, {
                status: 302,
                headers: { location: "https://evil.test/blocked?token=secret" },
            }),
        }));
        const source = db.prepare("SELECT metadata_json FROM research_sources WHERE job_id='job'").get() as {metadata_json:string};
        assert.match(source.metadata_json, /redirectTarget.*evil\.test\/blocked/);
        assert.match(source.metadata_json, /redirectStatus.*302/);
        assert.doesNotMatch(source.metadata_json, /token|secret/);
    } finally { db.close(); }
});

test("redirected host DNS is validated again", async () => {
    let resolutions = 0;
    let calls = 0;
    await assert.rejects(fetchResearchHtml(url, {
        lookup: async () => ++resolutions === 1 ? safeDns() : [{ address: "10.0.0.1", family: 4 }],
        fetch: async () => {
            calls += 1;
            return new Response(null, { status: 301, headers: { location: "https://www.wikipedia.org/final" } });
        },
    }), /unsafe address/);
    assert.equal(calls, 1);
    assert.equal(resolutions, 2);
});

for (const redirects of [5, 6]) {
    test(`${redirects} redirects ${redirects === 5 ? "succeed" : "exceed policy limit"}`, async () => {
        let calls = 0;
        const dependencies: ResearchFetchDependencies = {
            lookup: safeDns,
            fetch: async () => ++calls <= redirects ? new Response(null, {
                status: 302, headers: { location: `/redirect/${calls}` },
            }) : response(),
        };
        if (redirects === 5) await fetchResearchHtml(url, dependencies);
        else await assert.rejects(fetchResearchHtml(url, dependencies), /redirect limit/);
        assert.equal(calls, 6);
    });
}

test("oversized Content-Length is rejected without reading the body", async () => {
    let reads = 0;
    let cancelled = false;
    await assert.rejects(fetchResearchHtml(url, {
        lookup: safeDns,
        fetch: async () => new Response(new ReadableStream({
            pull() { reads += 1; }, cancel() { cancelled = true; },
        }, { highWaterMark: 0 }), { headers: { "content-type": "text/html", "content-length": String(21 * 1024 * 1024) } }),
    }), /Content-Length/);
    assert.equal(reads, 0);
    assert.equal(cancelled, true);
});

test("streaming enforces 20 MB even with a lying Content-Length", async () => {
    assert.equal(loadResearchSecurityPolicy().maxResponseBytes, 20 * 1024 * 1024);
    for (const declaredLength of [null, "1"]) {
        let cancelled = false;
        let reads = 0;
        await assert.rejects(fetchResearchHtml(url, {
            lookup: safeDns,
            fetch: async () => new Response(new ReadableStream<Uint8Array>({
                pull(controller) { reads += 1; controller.enqueue(new Uint8Array(1024 * 1024)); },
                cancel() { cancelled = true; },
            }, { highWaterMark: 0 }), { headers: {
                "content-type": "text/html", ...(declaredLength ? { "content-length": declaredLength } : {}),
            } }),
        }), /streaming response exceeds/);
        assert.equal(reads, 21);
        assert.equal(cancelled, true);
    }
});

test("security rejections and transport failures produce safe audit events", async () => {
    const db = database();
    try {
        await assert.rejects(fetchResearchSource(db, "job", "https://u:secret@en.wikipedia.org"));
        await assert.rejects(fetchResearchSource(db, "job", "https://127.0.0.1"));
        await assert.rejects(fetchResearchSource(db, "job", url, {
            lookup: safeDns, fetch: async () => { throw new Error("secret transport URL token"); },
        }), /transport or parsing failed/);
        const events = db.prepare("SELECT type, payload_json FROM events").all();
        assert.equal(events.length, 3);
        assert.match(JSON.stringify(events), /research_source_security_rejected/);
        assert.match(JSON.stringify(events), /research_source_fetch_failed/);
        assert.doesNotMatch(JSON.stringify(events), /secret|token/);
        const sources = db.prepare("SELECT status FROM research_sources ORDER BY rowid").all();
        assert.deepEqual(sources, [{ status: "rejected" }, { status: "failed" }]);
    } finally { db.close(); }
});

test("non-HTML and automatically followed transport responses are rejected", async () => {
    await assert.rejects(fetchResearchHtml(url, { lookup: safeDns,
        fetch: async () => new Response("data", { headers: { "content-type": "application/json" } }),
    }), /Unsupported/);
    const followed = response();
    Object.defineProperty(followed, "url", { value: "https://127.0.0.1" });
    await assert.rejects(fetchResearchHtml(url, { lookup: safeDns, fetch: async () => followed }), /unvalidated redirect/);
});

const densoUrl="https://www.qrcode.com/en/about/error_correction.html";
const densoGuard=(id:string,events:any[]=[])=>new DensoHostRequestGuard(id,event=>events.push(event));

test("DENSO invocation guard admits one request and denies the next before transport",async()=>{
    const events:any[]=[],guard=densoGuard("discovery-run-one",events);let calls=0;
    const deps:ResearchFetchDependencies={lookup:safeDns,densoHostRequestGuard:guard,fetch:async(_url,options)=>{
        assert.equal(options.redirect,"manual");calls++;return response();
    }};
    await fetchResearchHtml(densoUrl,deps);
    await assert.rejects(fetchResearchHtml(densoUrl,deps),/source_host_request_budget_exhausted/);
    assert.equal(calls,1);
    assert.deepEqual(events.filter(e=>e.phase==="reservation").map(e=>[e.attemptNumber,e.admitted,e.failureCategory,e.remainingAllowance]),
        [[1,true,null,0],[2,false,"source_host_request_budget_exhausted",0]]);
});

test("DENSO HTTP failure and timeout consume the invocation slot",async()=>{
    for(const failure of ["http", "timeout"]){
        const events:any[]=[],guard=densoGuard(`failed-${failure}`,events);let calls=0;
        const deps:ResearchFetchDependencies={lookup:safeDns,densoHostRequestGuard:guard,fetch:async()=>{
            calls++;if(failure==="timeout")throw new Error("request timed out");return new Response("denied",{status:503});
        }};
        await assert.rejects(fetchResearchHtml(densoUrl,deps));
        await assert.rejects(fetchResearchHtml(densoUrl,deps),/source_host_request_budget_exhausted/);
        assert.equal(calls,1);
        assert.ok(events.some(event=>event.phase==="outcome" && event.admitted && event.failureCategory===
            (failure==="http" ? "http_503" : "transport_timeout")));
    }
});

test("a policy-denied DENSO URL does not consume the HTTP request slot",async()=>{
    const guard=densoGuard("policy-denied-run");let calls=0;
    await assert.rejects(fetchResearchHtml("https://www.qrcode.com/en/about/error_correction.html/sibling",{
        lookup:safeDns,densoHostRequestGuard:guard,permission:()=>({status:"approval_required",reason:"domain_not_allowed"}),
        fetch:async()=>{calls++;return response();},
    }),/not permitted/);
    assert.equal(calls,0);assert.equal(guard.remainingAllowance,1);
});

test("DENSO redirect re-entry is guarded before a second transport",async()=>{
    let calls=0;const events:any[]=[],guard=densoGuard("redirect-run",events);
    await assert.rejects(fetchResearchHtml(densoUrl,{lookup:safeDns,densoHostRequestGuard:guard,fetch:async()=>{
        calls++;return new Response(null,{status:302,headers:{location:densoUrl}});
    }}),/source_host_request_budget_exhausted/);
    assert.equal(calls,1);
    assert.deepEqual(events.filter(e=>e.phase==="reservation").map(e=>[e.admitted,e.redirectHop]),[[true,0],[false,1]]);
});

test("DENSO guard failure persists as a fetch failure, never fetched evidence",async()=>{
    const db=database();let calls=0;
    try {
        await assert.rejects(fetchResearchSource(db,"job",densoUrl,{lookup:safeDns,densoHostRequestGuard:densoGuard("persisted-run"),
            permission:()=>({status:"allowed",reason:"test_allowed"}),fetch:async()=>{
                calls++;return new Response(null,{status:302,headers:{location:densoUrl}});
            }}),/source_host_request_budget_exhausted/);
        assert.equal(calls,1);
        const source=db.prepare("select status,metadata_json from research_sources where job_id='job'").get() as {status:string;metadata_json:string};
        assert.equal(source.status,"failed");assert.match(source.metadata_json,/source_host_request_budget_exhausted/);
        assert.equal((db.prepare("select count(*) n from research_sources where status='fetched'").get() as {n:number}).n,0);
    } finally {db.close();}
});

test("redirect from another permitted host consumes the single DENSO slot",async()=>{
    const guard=densoGuard("redirect-in-run");let calls=0;
    const start="https://en.wikipedia.org/wiki/Test";
    await fetchResearchHtml(start,{lookup:safeDns,densoHostRequestGuard:guard,fetch:async(url)=>{
        calls++;return url.hostname==="en.wikipedia.org"
            ? new Response(null,{status:302,headers:{location:densoUrl}}):response();
    }});
    assert.equal(calls,2);
    await assert.rejects(fetchResearchHtml(densoUrl,{lookup:safeDns,densoHostRequestGuard:guard,fetch:async()=>{calls++;return response();}}),/source_host_request_budget_exhausted/);
    assert.equal(calls,2);
    assert.equal(guard.remainingAllowance,0);
});

test("concurrent requests in one DENSO invocation cannot both reach transport",async()=>{
    const guard=densoGuard("concurrent-run");let calls=0,release!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;});
    const deps:ResearchFetchDependencies={lookup:safeDns,densoHostRequestGuard:guard,fetch:async()=>{
        calls++;await held;return response();
    }};
    const first=fetchResearchHtml(densoUrl,deps);
    await new Promise(resolve=>setImmediate(resolve));
    const second=fetchResearchHtml(densoUrl,deps);
    await assert.rejects(second,/source_host_request_budget_exhausted/);
    release();await first;assert.equal(calls,1);
});

test("DENSO guard is invocation-scoped, exact-host matched, and disabled by default",async()=>{
    assert.throws(()=>new DensoHostRequestGuard(""),/invocation_required/);
    const first=densoGuard("invocation-a"),second=densoGuard("invocation-b");
    first.beforeTransport(new URL("https://WWW.QRCODE.COM./anything"),0);
    assert.throws(()=>first.beforeTransport(new URL(densoUrl),1),/source_host_request_budget_exhausted/);
    second.beforeTransport(new URL(densoUrl),0);
    // Similar-looking hosts and ordinary unguarded calls do not spend this host's allowance.
    first.beforeTransport(new URL("https://www.qrcode.com.attacker.test/path"),0);
    let calls=0;
    await fetchResearchHtml(url,{lookup:safeDns,fetch:async()=>{calls++;return response();}});
    assert.equal(calls,1);
});

test("corrupted required DENSO guard state fails closed before transport",async()=>{
    const guard=densoGuard("corrupt-run");(guard as any).attempts=Number.NaN;let calls=0;
    await assert.rejects(fetchResearchHtml(densoUrl,{lookup:safeDns,densoHostRequestGuard:guard,fetch:async()=>{calls++;return response();}}),
        /source_host_request_budget_exhausted/);
    assert.equal(calls,0);
});

test("HTTPS transport pins the validated DNS answer and retains the TLS hostname", async (t) => {
    let dnsCalls = 0;
    let connections = 0;
    t.mock.method(https, "request", (target: URL, options: https.RequestOptions, callback: (response: IncomingMessage) => void) => {
        connections += 1;
        assert.equal(target.hostname, "en.wikipedia.org");
        assert.equal(options.agent, false);
        assert.notEqual(options.rejectUnauthorized, false);
        assert.ok(options.signal);
        assert.ok(options.lookup);
        for (const all of [true, false]) {
            options.lookup("en.wikipedia.org", { all }, (error, address, family) => {
                assert.equal(error, null);
                if (all) assert.deepEqual(address, [{ address: "93.184.216.34", family: 4 }]);
                else {
                    assert.equal(address, "93.184.216.34");
                    assert.equal(family, 4);
                }
            });
        }
        return Object.assign(new EventEmitter(), { end() {
            const incoming = Object.assign(new PassThrough(), {
                statusCode: 200, headers: { "content-type": "text/html" },
            });
            callback(incoming as unknown as IncomingMessage);
            incoming.end(html);
        } }) as ClientRequest;
    });
    const fetched = await fetchResearchHtml(url, {
        lookup: async () => {
            dnsCalls += 1;
            // A second lookup would return a private address; it must never happen.
            return [{ address: dnsCalls === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
        },
    });
    assert.equal(fetched.html, html);
    assert.equal(dnsCalls, 1);
    assert.equal(connections, 1);
});
