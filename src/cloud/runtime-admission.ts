import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Admission } from "./gateway.js";
const exec = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function runtimeAdmission(job: string, owner: string, tokenEstimate: number): Admission {
  if (!uuid.test(job) || !uuid.test(owner) || !Number.isSafeInteger(tokenEstimate) || tokenEstimate < 1) throw new Error("invalid_runtime_admission");
  return async provider => {
    if (!["groq","gemini","cloudflare","tavily"].includes(provider)) return false;
    if (process.env.PGSSLMODE !== "verify-full" || !process.env.PGSSLROOTCERT || !process.env.PGHOST || !process.env.PGUSER || !process.env.PGPASSWORD) return false;
    const sql = "select oddly_cloud.reserve_rate_limited_request('" + job + "'::uuid,'" + owner + "'::uuid,'" + provider + "'," + (provider === "tavily" ? 0 : provider === "cloudflare" ? 20000 : tokenEstimate) + ");";
    try {
      const { stdout } = await exec("psql", ["-X","-w","-At","-v","ON_ERROR_STOP=1","-c",sql], {timeout:15000,maxBuffer:4096,env:{...process.env,PGCONNECT_TIMEOUT:"10"}});
      return stdout.trim() === "t";
    } catch { return false; }
  };
}
