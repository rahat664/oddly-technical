import {createHash} from "node:crypto";
import {load} from "cheerio";
import type {EvidenceCandidate} from "./research-agent.js";
export type TrustedSource={origin:string;publisher:string};
export type SourceCapture={url:string;publisher:string;sha256:string;text:string;capturedAt:string;status:"captured_not_verified"};
export async function captureSource(candidate:EvidenceCandidate,registry:readonly TrustedSource[],transport:typeof fetch=fetch):Promise<SourceCapture>{
 const url=new URL(candidate.url);
 const trusted=registry.find(x=>x.origin===url.origin);
 if(!trusted||url.protocol!=="https:"||url.username||url.password||url.port||!trusted.publisher.trim())throw new Error("source_not_allowlisted");
 const response=await transport(url.href,{redirect:"error",signal:AbortSignal.timeout(15000),headers:{Accept:"text/html,text/plain"}});
 if(!response.ok||!response.body)throw new Error("source_unavailable");
 const type=(response.headers.get("content-type")??"").split(";")[0]?.trim().toLowerCase();
 if(type!=="text/html"&&type!=="text/plain")throw new Error("unsupported_source_type");
 const reader=response.body.getReader();const chunks:Uint8Array[]=[];let size=0;
 try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>1_000_000)throw new Error("source_size_limit");chunks.push(part.value);}}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 const raw=Buffer.concat(chunks);let content=raw.toString("utf8");
 if(type==="text/html"){const $=load(content);$("script,style,noscript,nav,footer,header").remove();content=$("body").text();}
 content=content.replace(/\s+/g," ").trim().slice(0,24000);
 if(content.length<100)throw new Error("source_text_insufficient");
 return {url:url.href,publisher:trusted.publisher,sha256:createHash("sha256").update(raw).digest("hex"),text:content,capturedAt:new Date().toISOString(),status:"captured_not_verified"};
}
