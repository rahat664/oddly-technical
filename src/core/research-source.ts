import { createHash, randomUUID } from "node:crypto";
import * as cheerio from "cheerio";
import type Database from "better-sqlite3";
import { getJobById } from "../db/jobs.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { loadResearchPolicy } from "./research-policy.js";
import { fetchResearchHtml, ResearchFetchError, ResearchSecurityError,
    type ResearchFetchDependencies } from "./research-fetch.js";
import { hasResearchSourceCaptureSchema } from "../db/research-source-captures-v15.js";

export interface ResearchSourceResult {
    id: string;
    url: string;
    title: string | null;
    httpStatus: number;
    contentLength: number;
    contentBytes: number;
    sha256: string;
}

function normalizeWhitespace(value: string): string {
    return value.replace(/\s+/g, " ").trim();
}

function parseExplicitPublicationDate(raw:string|null):string|null {
    if(!raw)return null;
    const value=normalizeWhitespace(raw);
    if(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)&&Number.isFinite(Date.parse(value)))return value;
    const months=new Map(["january","february","march","april","may","june","july","august","september","october","november","december"].map((m,i)=>[m,i+1]));
    const match=/^(?:(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})|(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4}))$/i.exec(value);
    if(!match)return null;
    const month=months.get((match[1]??match[5]!).toLowerCase()),day=Number(match[2]??match[4]),year=Number(match[3]??match[6]);
    if(!month||day<1||day>31||year<1900||year>2200)return null;
    const date=new Date(Date.UTC(year,month-1,day));
    if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month-1||date.getUTCDate()!==day)return null;
    return date.toISOString().slice(0,10);
}

/**
 * Recover only an explicitly labeled source date from a previously stored
 * readable body. This deliberately ignores arbitrary dates mentioned in the
 * article (for example, the date of a cited safety bulletin).
 */
export function extractExplicitPublicationDateFromText(text:string):{date:string;provenance:string}|null {
    const months="January|February|March|April|May|June|July|August|September|October|November|December";
    const date=`(?:${months}\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+(?:${months})\\s+\\d{4})`;
    const normalized=normalizeWhitespace(text);
    const leading=normalized.length<=240?new RegExp(`^(?:posted|published)\\s+on\\s+(${date})(?:\\s+at\\s+\\d{1,2}:\\d{2}\\s*(?:am|pm))?(?:\\s|$)` ,"i").exec(normalized):null;
    const footer=new RegExp(`(?:^|\\s)posted\\s+on\\s+(${date})\\s+at\\s+\\d{1,2}:\\d{2}\\s*(?:am|pm)\\s+categories\\s*:`,"i").exec(normalized);
    if(footer&&footer.index<normalized.length*0.8)return null;
    const match=leading??footer;
    if(!match)return null;
    const parsed=parseExplicitPublicationDate(match[1]??null);
    return parsed?{date:parsed,provenance:leading?"stored_body:leading_explicit_publication_label":"stored_body:dated_categories_footer"}:null;
}

/** Extract a publisher-labeled or structured update date separately from an
 * original publication date. Copyright years and arbitrary body dates do not
 * qualify. */
export function extractExplicitUpdateDateFromHtml(html:string):{date:string;provenance:string}|null {
    const $=cheerio.load(html);
    const read=(selector:string)=>normalizeWhitespace($(selector).first().attr("content")??"")||null;
    for(const [selector,provenance] of [
        ['meta[property="article:modified_time"]','meta:article:modified_time'],
        ['meta[itemprop="dateModified"]','meta:itemprop=dateModified'],
        ['meta[name="dateModified"]','meta:name=dateModified'],
    ] as const){const date=parseExplicitPublicationDate(read(selector));if(date)return {date,provenance};}
    for(const node of $('script[type="application/ld+json"]').slice(0,16).toArray()){
        const raw=$(node).text();if(Buffer.byteLength(raw,"utf8")>64*1024)continue;
        let parsed:unknown;try{parsed=JSON.parse(raw);}catch{continue;}
        let result:{date:string;provenance:string}|null=null,visited=0;
        const visit=(value:unknown,depth:number)=>{
            if(result||depth>6||visited++>1000)return;
            if(Array.isArray(value)){for(const item of value.slice(0,100))visit(item,depth+1);return;}
            if(!value||typeof value!=="object")return;
            const object=value as Record<string,unknown>;
            if(typeof object.dateModified==="string"){
                const date=parseExplicitPublicationDate(object.dateModified);if(date)result={date,provenance:"json-ld:dateModified"};
            }
            for(const [key,item] of Object.entries(object))if(key!=="dateModified")visit(item,depth+1);
        };
        visit(parsed,0);if(result)return result;
    }
    const date="(?:January|February|March|April|May|June|July|August|September|October|November|December)\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\\s+\\d{4}";
    const labeled=new RegExp(`\\b(last\\s+updated|last\\s+modified|updated)\\s*:?\\s*(${date})`,"i");
    const root=$("main").first().length?$("main").first():$("article").first().length?$("article").first():$("body");
    for(const node of root.find("p,time,li,h1,h2,h3,span,div").slice(0,500).toArray()){
        const text=normalizeWhitespace($(node).text());if(text.length>300)continue;
        const match=labeled.exec(text);if(!match)continue;
        const dateValue=parseExplicitPublicationDate(match[2]??null);
        if(dateValue)return {date:dateValue,provenance:`visible_label:${(match[1]??"updated").toLowerCase().replace(/\s+/g,"_")}`};
    }
    return null;
}

export function extractReadableText(html: string) {
    const $ = cheerio.load(html);
    const meta = (selector: string) => normalizeWhitespace($(selector).first().attr("content") ?? "") || null;
    const title = normalizeWhitespace($("title").first().text()) || meta('meta[property="og:title"]');
    const publisher = meta('meta[property="og:site_name"]') ?? meta('meta[name="publisher"]');
    let dateCandidate:{value:string;provenance:string}|undefined;
    for(const [selector,provenance] of [[ 'meta[property="article:published_time"]','meta:article:published_time'],
        ['meta[itemprop="datePublished"]','meta:itemprop=datePublished'],['meta[name="date"]','meta:name=date'],['meta[name="pubdate"]','meta:name=pubdate']] as const){
        const value=meta(selector);if(value&&parseExplicitPublicationDate(value)){dateCandidate={value,provenance};break;}
    }
    if(!dateCandidate){
        const datePublishedScripts=$('script[type="application/ld+json"]').slice(0,16).toArray();
        let inspected=0;
        const visit=(value:unknown,depth:number)=>{
            if(depth>6||inspected++>1000||dateCandidate)return;
            if(Array.isArray(value)){for(const item of value.slice(0,100))visit(item,depth+1);return;}
            if(!value||typeof value!=="object")return;
            const record=value as Record<string,unknown>;
            if(typeof record.datePublished==="string"&&parseExplicitPublicationDate(record.datePublished))dateCandidate={value:record.datePublished,provenance:"json-ld:datePublished"};
            for(const [key,item] of Object.entries(record))if(key!=="datePublished")visit(item,depth+1);
        };
        for(const script of datePublishedScripts){const content=$(script).text();if(Buffer.byteLength(content,"utf8")>64*1024)continue;
            try{visit(JSON.parse(content),0);}catch{/* malformed untrusted JSON-LD is ignored */}}
    }
    if(!dateCandidate){
        const explicitTime=$('time[itemprop="datePublished"][datetime],time[pubdate][datetime]').first().attr("datetime");
        if(explicitTime&&parseExplicitPublicationDate(explicitTime))dateCandidate={value:explicitTime,provenance:"time:datePublished-or-pubdate-datetime"};
    }
    if(!dateCandidate){
        $("script,style,noscript,svg,nav,footer,header,form,iframe,object,embed,[hidden],[aria-hidden='true']").remove();
        // Accept only an explicitly labeled visible publication date. Arbitrary
        // years in body text (for example, a referenced bulletin date) are not dates.
        const visibleRoot=$("main").first().length?$("main").first():$("article").first().length?$("article").first():$("body");
        const visibleNodes=visibleRoot.find("p,time,li,h1,h2,h3").toArray();
        const visible=visibleNodes.length?visibleNodes.map(node=>normalizeWhitespace($(node).text())).join(" "):normalizeWhitespace(visibleRoot.text());
        const explicitNode=visibleNodes.map(node=>normalizeWhitespace($(node).text())).filter(value=>value.length<=240)
            .map(value=>extractExplicitPublicationDateFromText(value)).find(Boolean);
        const explicitTail=extractExplicitPublicationDateFromText(visible);
        const observed=explicitNode??explicitTail;
        if(observed&&parseExplicitPublicationDate(observed.date))dateCandidate={value:observed.date,provenance:observed.provenance.startsWith("stored_body:")?
            observed.provenance.replace("stored_body:","visible_label:"):"visible_label:posted-or-published-on"};
    }
    const publicationDate=dateCandidate?parseExplicitPublicationDate(dateCandidate.value):null;
    // Explicit syndication/original-source metadata is evidence of dependence,
    // never permission to fetch the referenced URLs or overwrite canonical_url.
    const originUrls = $('meta[name="original-source"],meta[name="syndication-source"],meta[property="article:source"]')
        .map((_index, element) => $(element).attr("content") ?? "").get()
        .filter((value) => { try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; } })
        .slice(0, 20);
    $("script,style,noscript,svg,nav,footer,header,form,iframe,object,embed,[hidden],[aria-hidden='true']").remove();
    const root = $("main").first().length ? $("main").first() :
        $("article").first().length ? $("article").first() : $("body");
    return { title, publisher, publicationDate, publicationDateProvenance:dateCandidate?{kind:dateCandidate.provenance,observedValue:dateCandidate.value}:null,
        originUrls, text: normalizeWhitespace(root.text()) };
}

export async function fetchResearchSource(
    db: Database.Database, jobId: string, rawUrl: string,
    dependencies: ResearchFetchDependencies = {},
): Promise<ResearchSourceResult> {
    const job = getJobById(db, jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (job.status !== "running" || job.current_stage !== "research") {
        throw new Error("Job must be running at research");
    }
    loadResearchPolicy();
    let id:string = randomUUID();
    let inserted = false;
    try {
        let url: URL;
        try { url = new URL(rawUrl); }
        catch { throw new ResearchSecurityError("Invalid research URL"); }
        // Do not persist URL credentials, including in rejected-source audit rows.
        if (url.username || url.password) throw new ResearchSecurityError("URL credentials are prohibited");
        const existing = db.prepare("SELECT id,status FROM research_sources WHERE job_id = ? AND url = ?").get(jobId, url.href) as {id:string;status:string}|undefined;
        if (existing?.status === "pending" || existing?.status === "fetched") throw new ResearchFetchError("Source already exists for this job");
        if (existing) {
            // SQLite keeps source identity unique per job. A failed/rejected
            // attempt is therefore retried in place, while the failed attempt
            // remains auditable through its append-only event history.
            id = existing.id;
            db.prepare("UPDATE research_sources SET status='pending', metadata_json=? WHERE id=?")
                .run(JSON.stringify({retry_of: existing.status}), id);
        } else {
            db.prepare("INSERT INTO research_sources (id, job_id, url, status) VALUES (?, ?, ?, 'pending')")
                .run(id, jobId, url.href);
        }
        inserted = true;
        const fetched = await fetchResearchHtml(url.href, dependencies);
        const extracted = extractReadableText(fetched.html);
        if (extracted.text.length < 200) throw new ResearchFetchError("Source contains too little readable text");
        // Hash the exact persisted extraction input, preserving the original hash semantics.
        const sha256 = createHash("sha256").update(extracted.text, "utf8").digest("hex");
        const responseSha256=createHash("sha256").update(fetched.html,"utf8").digest("hex");
        const updateObservation=extractExplicitUpdateDateFromHtml(fetched.html);
        const sourceUpdateDate=updateObservation?{date:updateObservation.date,kind:updateObservation.provenance,
            sourceContentSha256:sha256,sourceResponseSha256:responseSha256}:null;
        db.transaction(() => {
            db.prepare(`UPDATE research_sources SET canonical_url = @canonicalUrl, domain = @domain,
                title = @title, publisher = @publisher, publication_date = @publicationDate,
                content_type = @contentType, content_bytes = @contentBytes, metadata_json = @metadata,
                fetched_at = CURRENT_TIMESTAMP, http_status = @httpStatus,
                content_text = @text, content_sha256 = @sha256, status = 'fetched'
                WHERE id = @id`).run({ id, canonicalUrl: fetched.canonicalUrl, domain: fetched.domain,
                    title: extracted.title, publisher: extracted.publisher, publicationDate: extracted.publicationDate,
                    metadata: JSON.stringify({ origin_urls: extracted.originUrls,publication_date_provenance:extracted.publicationDateProvenance,
                        ...(sourceUpdateDate?{source_update_date:sourceUpdateDate}:{}) }),
                    contentType: fetched.contentType, contentBytes: fetched.contentBytes,
                    httpStatus: fetched.httpStatus, text: extracted.text, sha256 });
            if(hasResearchSourceCaptureSchema(db)){
                const previousVersion=(db.prepare("SELECT MAX(version) AS version FROM research_source_captures WHERE job_id=? AND source_id=?").get(jobId,id) as {version:number|null}).version;
                db.prepare(`INSERT INTO research_source_captures(id,job_id,source_id,version,capture_kind,url,canonical_url,title,publisher,publication_date,
                    publication_date_provenance_json,update_date,update_date_provenance_json,fetched_at,http_status,content_type,content_bytes,content_text,content_sha256,response_sha256,metadata_json)
                    VALUES(?,?,?,?,'initial_fetch',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),jobId,id,(previousVersion??0)+1,url.href,fetched.canonicalUrl,
                    extracted.title,extracted.publisher,extracted.publicationDate,extracted.publicationDateProvenance?JSON.stringify(extracted.publicationDateProvenance):null,
                    updateObservation?.date??null,sourceUpdateDate?JSON.stringify(sourceUpdateDate):null,new Date().toISOString(),fetched.httpStatus,fetched.contentType,
                    fetched.contentBytes,extracted.text,sha256,responseSha256,JSON.stringify({origin_urls:extracted.originUrls,
                        publication_date_provenance:extracted.publicationDateProvenance,...(sourceUpdateDate?{source_update_date:sourceUpdateDate}:{})}));
            }
            appendResearchEvent(db, jobId, "research_source_fetch_succeeded", {
                sourceId: id, contentBytes: fetched.contentBytes, sha256,
            });
        })();
        return { id, url: fetched.canonicalUrl, title: extracted.title, httpStatus: fetched.httpStatus,
            contentLength: extracted.text.length, contentBytes: fetched.contentBytes, sha256 };
    } catch (error) {
        const rejected = error instanceof ResearchSecurityError;
        // Transport/parser messages may contain URLs or source data. Only our
        // controlled errors are safe for storage and CLI output.
        const message = error instanceof ResearchFetchError ? error.message : "Research fetch transport or parsing failed";
        const securityAudit = error instanceof ResearchSecurityError ? error.audit : undefined;
        const metadata = { error: message, ...(securityAudit ? { security_audit: securityAudit } : {}) };
        db.transaction(() => {
            if (inserted) db.prepare("UPDATE research_sources SET status = ?, metadata_json = ? WHERE id = ?")
                .run(rejected ? "rejected" : "failed", JSON.stringify(metadata), id);
            appendResearchEvent(db, jobId, rejected ? "research_source_security_rejected" : "research_source_fetch_failed",
                { sourceId: inserted ? id : null, error: message, ...(securityAudit ? { securityAudit } : {}) });
        })();
        throw new Error(`Research source fetch failed: ${message}`);
    }
}
