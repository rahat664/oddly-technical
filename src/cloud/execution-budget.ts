import type { Admission } from "./gateway.js";
export class ExecutionBudget {
  private llm = 0;
  private search = 0;
  constructor(private readonly reserve: Admission) {}
  readonly admit: Admission = async (provider) => {
    if (provider === "tavily") {
      if (this.search >= 15) return false;
      this.search++;
    } else if (provider === "groq" || provider === "gemini" || provider === "cloudflare") {
      if (this.llm >= 25) return false;
      this.llm++;
    } else return false;
    try { return await this.reserve(provider); }
    catch { return false; }
  };
  snapshot() { return { llm: this.llm, search: this.search }; }
}
