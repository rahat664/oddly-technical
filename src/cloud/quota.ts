import type { Database } from "better-sqlite3";

export type QuotaRule = Readonly<{provider:string; period:"day"|"month"; limit:number}>;
export function createQuotaAdmission(db: Database, rules: readonly QuotaRule[], now:()=>Date=()=>new Date()) {
  const policy = new Map<string,QuotaRule>();
  for(const rule of rules) {
    if(!rule.provider || !["day","month"].includes(rule.period) || !Number.isSafeInteger(rule.limit) || rule.limit<1 || policy.has(rule.provider)) throw new Error("invalid_quota_policy");
    policy.set(rule.provider,{...rule});
  }
  db.exec("CREATE TABLE IF NOT EXISTS cloud_request_quota (provider TEXT NOT NULL, period TEXT NOT NULL, used INTEGER NOT NULL CHECK(used >= 0), PRIMARY KEY(provider,period))");
  const reserve=db.prepare("INSERT INTO cloud_request_quota(provider,period,used) VALUES(?,?,1) ON CONFLICT(provider,period) DO UPDATE SET used=used+1 WHERE used < ?");
  return async (provider:string):Promise<boolean>=>{
    const rule=policy.get(provider);
    if(!rule) return false;
    const iso=now().toISOString();
    const period=rule.period+":"+iso.slice(0,rule.period==="day"?10:7);
    return reserve.run(provider,period,rule.limit).changes===1;
  };
}
