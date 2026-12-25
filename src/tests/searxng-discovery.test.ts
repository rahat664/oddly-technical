import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import { searxngProvider, parseSearxngResults } from "../providers/searxng.js";
import { configuredDiscoveryProvider } from "../providers/research-discovery.js";
import { DiscoveryProviderError } from "../providers/discovery-provider-error.js";
import { loadDiscoveryConfig, DiscoveryConfigSchema } from "../core/research-discovery-config.js";
import { researchUrlPermission, fetchResearchHtml } from "../core/research-fetch.js";
import { researchBudget, spendResearchBudget, type ResearchBudget } from "../core/research-budget.js";
import { loadResearchSecurityPolicy } from "../core/research-policy.js";

const endpoint="http://127.0.0.1:8888";
const timestamp="2026-09-09T12:00:00Z";
const options=()=>({limit:2,signal:AbortSignal.timeout(1000)});
const json=(data:unknown)=>new Response(JSON.stringify(data),{headers:{"content-type":"application/json"}});

test("SearXNG maps content/description and preserves provider order with a trusted result cap",()=>{
    const mapped=parseSearxngResults({results:[
        {url:"https://example.org/a",title:" A ",content:"snippet A",score:0.2},
        {url:"https://example.org/b",title:"B",content:null,description:"snippet B",score:99},
        {url:"https://example.org/c",title:"C"},
    ],query:"test",number_of_results:300},2,timestamp);
    assert.deepEqual(mapped,[
        {url:"https://example.org/a",title:"A",snippet:"snippet A",rank:1,provider:"searxng",discovered_at:timestamp},
        {url:"https://example.org/b",title:"B",snippet:"snippet B",rank:2,provider:"searxng",discovered_at:timestamp},
    ]);
});

test("unsupported SearXNG entries are ignored without converting metadata into results",()=>{
    const results=parseSearxngResults({results:[null,{answer:"not a URL"},{url:"/relative",title:"relative"},
        {url:"file:///secret",title:"file"},{url:"https://user:secret@example.org",title:"credentials"},
        {url:"https://example.org",title:" "},{url:"https://example.org",title:34},
        {url:"https://example.org",title:"huge",content:"x".repeat(3001)},
        {url:"https://example.org/valid",title:"Valid",content:"",description:"fallback"}]},2,timestamp);
    assert.equal(results.length,1);assert.equal(results[0]!.rank,9);assert.equal(results[0]!.snippet,"fallback");
    assert.deepEqual(parseSearxngResults({results:[]},2,timestamp),[]);
    for(const data of [null,{}, {results:"bad"},{results:Array.from({length:1001},()=>({}))}])assert.throws(()=>parseSearxngResults(data,2));
});

test("SearXNG uses GET /search q, JSON format and English without trusting upstream count",async()=>{
    const provider=searxngProvider(endpoint,{fetch:async(url,request)=>{
        assert.equal(url.origin,endpoint);assert.equal(url.pathname,"/search");
        assert.deepEqual(Object.fromEntries(url.searchParams),{q:"QR code & damage",format:"json",language:"en"});
        assert.equal(request.address,"127.0.0.1");assert.equal(request.redirect,"manual");
        return json({results:Array.from({length:5},(_,i)=>({url:`https://example.org/${i}`,title:`Result ${i}`}))});
    }});
    assert.equal((await provider.search("QR code & damage",options())).length,2);
});

test("local SearXNG configuration is permitted but does not authorize local research-source fetching",async()=>{
    const config=DiscoveryConfigSchema.parse({...loadDiscoveryConfig(),provider:{kind:"searxng",endpoint}});
    assert.equal(configuredDiscoveryProvider(config).name,"searxng");
    assert.equal(researchUrlPermission(endpoint).status,"blocked_by_policy");
    await assert.rejects(fetchResearchHtml(endpoint,{fetch:async()=>{assert.fail("Local source bypass");}}),/HTTPS/);
    for(const bad of ["http://google.com","http://192.168.1.2:8888","http://localhost.attacker.test:8888","https://unknown.example","http://user:secret@localhost:8888"])
        assert.throws(()=>searxngProvider(bad),/security-policy approval/);
});

test("disabled localhost HTTP policy is respected without editing the policy file",t=>{
    const original=fs.readFileSync;
    t.mock.method(fs,"readFileSync",(...args:Parameters<typeof fs.readFileSync>)=>{
        const value=Reflect.apply(original,fs,args);
        return String(args[0]).endsWith("security-policy.yaml") ? String(value).replace(/(localhost_HTTP:\s+allowed:) true/,"$1 false") : value;
    });
    assert.equal(loadResearchSecurityPolicy().localhostHttpAllowed,false);
    assert.throws(()=>searxngProvider(endpoint),/security-policy approval/);
});

test("localhost DNS must be loopback only and local redirects cannot reach another origin",async()=>{
    for(const address of ["93.184.216.34","10.0.0.1","169.254.169.254"]){
        const provider=searxngProvider("http://localhost:8888",{lookup:async()=>[{address,family:4}],fetch:async()=>{assert.fail("Unsafe DNS connected");}});
        await assert.rejects(provider.search("test",options()),e=>e instanceof DiscoveryProviderError && e.code==="provider_blocked_by_policy");
    }
    for(const location of ["http://127.0.0.1:9999/search","https://google.com/search","http://169.254.169.254/","/admin"]){
        let calls=0;
        await assert.rejects(searxngProvider(endpoint,{fetch:async()=>{calls++;return new Response(null,{status:302,headers:{location}});}}).search("test",options()),/blocked/);
        assert.equal(calls,1);
    }
});

test("local SearXNG redirects are bounded and consume the existing network budget",async()=>{
    const usage:ResearchBudget={llm:0,network:0,maxLlm:0,maxNetwork:1};
    let calls=0;
    await researchBudget.run(usage,async()=>{
        spendResearchBudget("network");
        await assert.rejects(searxngProvider(endpoint,{fetch:async()=>{calls++;return new Response(null,{status:302,headers:{location:"/search?retry=1"}});}}).search("test",options()),/network_budget_exhausted/);
    });
    assert.equal(calls,1);assert.equal(usage.network,1);
    calls=0;
    await assert.rejects(searxngProvider(endpoint,{fetch:async()=>{calls++;return new Response(null,{status:302,headers:{location:"/search"}});}}).search("test",options()),/blocked/);
    assert.equal(calls,loadResearchSecurityPolicy().maxRedirects+1);
});

test("unreachable SearXNG has an actionable error and empty results are successful",async()=>{
    await assert.rejects(searxngProvider(endpoint,{fetch:async()=>{throw new Error("ECONNREFUSED secret transport detail");}}).search("test",options()),e=>{
        assert.ok(e instanceof DiscoveryProviderError);assert.equal(e.code,"provider_unavailable");
        assert.match(e.message,/Start the configured instance/);assert.doesNotMatch(e.message,/secret/);return true;
    });
    assert.deepEqual(await searxngProvider(endpoint,{fetch:async()=>json({results:[]})}).search("test",options()),[]);
});

test("malformed, oversized and timed-out local responses fail closed",async()=>{
    for(const response of [()=>json({wrong:[]}),()=>new Response("{",{headers:{"content-type":"application/json"}})])
        await assert.rejects(searxngProvider(endpoint,{fetch:async()=>response()}).search("test",options()),/malformed or oversized JSON/);
    let cancelled=false;
    await assert.rejects(searxngProvider(endpoint,{fetch:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{
        headers:{"content-type":"application/json","content-length":String(loadResearchSecurityPolicy().maxResponseBytes+1)}})}).search("test",options()),/size policy/);
    assert.equal(cancelled,true);
    await assert.rejects(searxngProvider(endpoint,{fetch:async()=>new Promise<Response>(()=>{})}).search("test",{limit:2,signal:AbortSignal.timeout(20)}));
});

test("remote SearXNG keeps allowlist and public DNS checks",async()=>{
    const provider=searxngProvider("https://google.com",{lookup:async()=>[{address:"127.0.0.1",family:4}],fetch:async()=>{assert.fail("Remote SSRF bypass");}});
    await assert.rejects(provider.search("test",options()),/blocked/);
    assert.equal((await searxngProvider("https://google.com",{lookup:async()=>[{address:"93.184.216.34",family:4}],fetch:async()=>json({results:[]})}).search("test",options())).length,0);
    assert.throws(()=>configuredDiscoveryProvider({...loadDiscoveryConfig(),provider:{kind:"none"}}),/not configured/);
    assert.equal(configuredDiscoveryProvider({...loadDiscoveryConfig(),provider:{kind:"json_endpoint",endpoint:"https://google.com/search"}}).name,"json_endpoint");
    assert.throws(()=>configuredDiscoveryProvider({...loadDiscoveryConfig(),provider:{kind:"json_endpoint",endpoint}}),/approval/);
});

test("local HTTP transport speaks to a loopback test server without a proxy",async()=>{
    const server=http.createServer((request,response)=>{assert.equal(request.method,"GET");response.setHeader("content-type","application/json");response.end('{"results":[]}');});
    server.listen(0,"127.0.0.1");await once(server,"listening");
    try{
        const port=(server.address() as {port:number}).port;
        assert.deepEqual(await searxngProvider(`http://127.0.0.1:${port}`).search("test",options()),[]);
    }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});


test("json_endpoint response mapping and strict result limits remain unchanged",async()=>{
    const config={...loadDiscoveryConfig(),provider:{kind:"json_endpoint" as const,endpoint:"https://google.com/search"}};
    const provider=configuredDiscoveryProvider(config,{lookup:async()=>[{address:"93.184.216.34",family:4}],fetch:async(url)=>{
        assert.equal(url.searchParams.get("limit"),"2");
        return json({results:[{url:"https://example.org",title:"Example",snippet:"navigation",rank:4}]});
    }});
    const mapped=await provider.search("test",options());
    assert.equal(mapped[0]!.provider,"json_endpoint");assert.equal(mapped[0]!.rank,4);
    await assert.rejects(configuredDiscoveryProvider(config,{lookup:async()=>[{address:"93.184.216.34",family:4}],fetch:async()=>json({results:Array.from({length:3},()=>({url:"https://example.org",title:"Example",rank:1}))})}).search("test",options()));
});

test("local SearXNG streaming body cannot exceed policy limits with a lying Content-Length",async()=>{
    let reads=0,cancelled=false;
    await assert.rejects(searxngProvider(endpoint,{fetch:async()=>new Response(new ReadableStream<Uint8Array>({
        pull(controller){reads++;controller.enqueue(new Uint8Array(1024*1024));},cancel(){cancelled=true;},
    },{highWaterMark:0}),{headers:{"content-type":"application/json","content-length":"1"}})}).search("test",options()),/size policy/);
    assert.equal(reads,21);assert.equal(cancelled,true);
});
