import type {TrustedSource} from "./source-verification.js";
export const proposedPublishers:readonly TrustedSource[]=Object.freeze([
 {origin:"https://www.nist.gov",publisher:"NIST"},
 {origin:"https://csrc.nist.gov",publisher:"NIST"},
 {origin:"https://www.w3.org",publisher:"W3C"},
 {origin:"https://www.rfc-editor.org",publisher:"RFC Editor"},
 {origin:"https://www.ietf.org",publisher:"IETF"},
 {origin:"https://developer.mozilla.org",publisher:"Mozilla"},
 {origin:"https://docs.python.org",publisher:"Python Software Foundation"},
 {origin:"https://www.postgresql.org",publisher:"PostgreSQL Global Development Group"},
 {origin:"https://nodejs.org",publisher:"OpenJS Foundation"},
 {origin:"https://www.cisa.gov",publisher:"CISA"}
].map(x=>Object.freeze(x)));
export function approvedRegistry(approvedOrigins:readonly string[]):readonly TrustedSource[]{
 const allowed=new Set(approvedOrigins);
 if([...allowed].some(origin=>!proposedPublishers.some(p=>p.origin===origin)))throw new Error("unknown_publisher_origin");
 return proposedPublishers.filter(p=>allowed.has(p.origin));
}

// Founder approved proposed registry for Oddly Technical.
export const founderApprovedRegistry=approvedRegistry(proposedPublishers.map(p=>p.origin));
