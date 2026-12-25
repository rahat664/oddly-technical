import type { CloudProvider } from "./gateway.js";

type Fetcher = typeof fetch;
function key(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error("cloud_credential_missing");
  return value;
}
async function request(url: string, headers: Record<string,string>, body: unknown, signal: AbortSignal, transport: Fetcher): Promise<any> {
  const response = await transport(url, {method:"POST", headers:{"Content-Type":"application/json", ...headers}, body:JSON.stringify(body), signal, redirect:"error"});
  if (!response.ok) throw new Error("cloud_http_" + response.status);
  return response.json();
}
export function groqProvider(transport: Fetcher = fetch): CloudProvider {
  return {name:"groq", async generate(prompt, signal) {
    const result = await request("https://api.groq.com/openai/v1/chat/completions",
      {Authorization:"Bearer " + key("GROQ_API_KEY")},
      {model:"openai/gpt-oss-20b", messages:[{role:"user",content:prompt}], response_format:{type:"json_object"}, max_completion_tokens:2048},signal,transport);
    return JSON.parse(result.choices[0].message.content);
  }};
}
export function geminiProvider(model: string, transport: Fetcher = fetch): CloudProvider {
  if (!/^gemini-[a-z0-9.-]+$/.test(model)) throw new Error("invalid_cloud_model");
  return {name:"gemini", async generate(prompt, signal) {
    const result = await request("https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent",
      {"x-goog-api-key":key("GEMINI_API_KEY")},
      {contents:[{parts:[{text:prompt}]}], generationConfig:{responseMimeType:"application/json",maxOutputTokens:2048}},signal,transport);
    return JSON.parse(result.candidates[0].content.parts.map((p:{text?:string})=>p.text??"").join(""));
  }};
}
export async function tavilySearch(query: string, admit: (provider:string)=>Promise<boolean>, transport: Fetcher = fetch): Promise<unknown> {
  if (!query.trim() || query.length>400) throw new Error("invalid_search_query");
  if (!(await admit("tavily"))) throw new Error("search_quota_unavailable");
  return request("https://api.tavily.com/search",{Authorization:"Bearer "+key("TAVILY_API_KEY")},
    {query,search_depth:"basic",max_results:5,include_answer:false,include_raw_content:false},AbortSignal.timeout(15000),transport);
}
