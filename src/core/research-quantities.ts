export interface TechnicalPercentage {
    value:number;
    denominator:string|null;
    clause:string;
}

const denominatorPattern=String.raw`(?:(?:total|all)\s+(?:QR\s+Code\s+)?codewords?|(?:QR\s+Code\s+)?original\s+(?:data\s+)?codewords?|(?:QR\s+Code\s+)?codewords?|Reed[- ]Solomon\s+codewords?|(?:total|all)\s+bytes?|(?:data|original)\s+bytes?|bytes?|(?:total|all)\s+symbols?|symbols?|modules?)`;

function canonicalDenominator(value:string):string {
    const normalized=value.toLowerCase().replace(/\s+/g," ").trim();
    if(/reed[- ]solomon/.test(normalized))return "reed_solomon_codewords";
    if(/\btotal\b|\ball\b/.test(normalized))return normalized.includes("byte")?"total_bytes":normalized.includes("symbol")?"total_symbols":normalized.includes("module")?"total_modules":"total_codewords";
    if(/\bqr\s+code\b/.test(normalized)||/\boriginal\b|\bdata\b/.test(normalized))return normalized.includes("byte")?"data_bytes":"qr_data_codewords";
    if(/byte/.test(normalized))return "bytes";
    if(/symbol/.test(normalized))return "symbols";
    if(/module/.test(normalized))return "modules";
    return "codewords";
}

function sentenceStart(text:string,index:number):number {
    let start=0;
    for(const match of text.slice(0,index).matchAll(/[.!?;](?:\s+|$)/g))start=(match.index??0)+match[0].length;
    return start;
}

function denominatorForPercentage(text:string,index:number):string|null {
    const start=sentenceStart(text,index);
    const clause=text.slice(start,index);
    const after=text.slice(index).replace(/^\d+(?:\.\d+)?\s*(?:%|percent(?:age)?\b)\s*/i,"");
    const following=new RegExp(String.raw`^(?:of|relative\s+to)\s+(?:the\s+)?(${denominatorPattern})\b`,"i").exec(after);
    if(following)return canonicalDenominator(following[1]!);

    // Bind the percentage to the nearest denominator phrase in its own
    // sentence. This handles both "50% of total codewords" and prose such as
    // "the rate for QR Code codewords ... is 50%" without borrowing a nearby
    // denominator from a different percentage in the same source passage.
    const patterns=[
        /\btotal\s+(?:qr\s+code\s+)?codewords?\b/ig,
        /\ball\s+(?:qr\s+code\s+)?codewords?\b/ig,
        /\b(?:qr\s+code\s+)?original\s+(?:data\s+)?codewords?\b/ig,
        /\breed[- ]solomon\s+codewords?\b/ig,
        /\bqr\s+code\s+codewords?\b/ig,
        /\b(?:total|all)\s+bytes?\b/ig,
        /\b(?:data|original)\s+bytes?\b/ig,
        /\b(?:total|all)\s+symbols?\b/ig,
        /\bmodules?\b/ig,
        /\bcodewords?\b/ig,
        /\bbytes?\b/ig,
        /\bsymbols?\b/ig,
    ];
    let selected:{value:string;index:number;end:number}|undefined;
    for(const pattern of patterns)for(const match of clause.matchAll(pattern)){
        const candidate={value:match[0],index:match.index??0,end:(match.index??0)+match[0].length};
        if(!selected||candidate.end>selected.end)selected=candidate;
    }
    return selected?canonicalDenominator(selected.value):null;
}

export function extractTechnicalPercentages(text:string):TechnicalPercentage[] {
    const result:TechnicalPercentage[]=[];
    for(const match of text.matchAll(/(\d+(?:\.\d+)?)\s*(?:%|percent(?:age)?\b)/gi)){
        const index=match.index??0;
        const start=sentenceStart(text,index);
        result.push({value:Number(match[1]),denominator:denominatorForPercentage(text,index),clause:text.slice(start,text.length).split(/[.!?;](?:\s+|$)/,1)[0]!.trim()});
    }
    return result;
}

export function technicalPercentageDenominator(text:string):string|null {
    const values=extractTechnicalPercentages(text);
    return values.length===1?values[0]!.denominator:null;
}

export function hasTraceableTechnicalPercentage(text:string,topic=""):boolean {
    const values=extractTechnicalPercentages(text);
    if(!values.length||values.some(value=>value.denominator===null))return false;
    // QR correction rates are defined over codewords in the reviewed DENSO
    // evidence. A percentage of bytes, modules, symbol area, scans, etc. is a
    // different measure and must not inherit the QR codeword fast path.
    if(/\bqr\s+codes?\b/i.test(topic)||/\bqr\s+codes?\b/i.test(text))
        return values.every(value=>["codewords","qr_data_codewords","total_codewords","reed_solomon_codewords"].includes(value.denominator!));
    return true;
}

const exampleScopePattern=/\b(?:in (?:this|the) example|example above|for example|illustrative example|in this case|as an illustration)\b/i;

/**
 * Check whether a percentage keeps the denominator and example scope carried
 * by its cited evidence. A matching numeric value alone is not entailment.
 */
export function hasUnsupportedTechnicalPercentageScope(text:string,evidenceTexts:readonly string[]):boolean {
    const candidatePercentages=extractTechnicalPercentages(text);
    if(!candidatePercentages.length)return false;
    return candidatePercentages.some(candidate=>{
        const sources=evidenceTexts.flatMap(evidence=>extractTechnicalPercentages(evidence).map(value=>({value,evidence})));
        const matching=sources.filter(source=>source.value.value===candidate.value);
        if(!matching.length)return true;
        return !matching.some(({value,evidence})=>{
            if(value.denominator===null||candidate.denominator===null||value.denominator!==candidate.denominator)return false;
            if(exampleScopePattern.test(value.clause)&&!exampleScopePattern.test(candidate.clause))return false;
            return true;
        });
    });
}
