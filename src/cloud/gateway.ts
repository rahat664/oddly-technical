export type OutputKind="script"|"quality"|"visuals"|"metadata";
// Cloud gateway foundation. No implicit local or paid provider fallback.
export type CloudProvider = {
  name: string;
  generate(prompt: string, signal: AbortSignal, kind?:OutputKind): Promise<unknown>;
};
export type Admission = (provider: string) => Promise<boolean>;
export class CloudGateway {
  constructor(private readonly providers: readonly CloudProvider[],
    private readonly admit: Admission) {}
  async generate<T>(prompt: string, validate: (value: unknown) => T, kind?:OutputKind): Promise<T> {
    for (const provider of this.providers) {
      // Admission must reserve quota before transport, including failed calls.
      if (!(await this.admit(provider.name))) continue;
      try {
        const value = await provider.generate(prompt, AbortSignal.timeout(30000),kind);
        return validate(value);
      } catch (error) {
        if(provider.name==="cloudflare" || provider.name==="groq"){
          const code=error instanceof Error?error.message:"";
          const safe=/^(cloud_http_[1-5][0-9]{2}|invalid_scene_mapping|visual_schema_invalid|groq_400_(?:json_validate_failed|context_length_exceeded|invalid_request_error|tool_use_failed|other)|groq_truncated|script_word_budget|voice_length|spoken_citation|review_unavailable|review_failed|review_json_invalid|invalid_review|invalid_source_quote|insufficient_publisher_diversity|invalid_claim_index|incomplete_adjudication|cloud_credential_missing)$/.test(code)
            ?code:error instanceof SyntaxError?"invalid_json":error instanceof Error && ["AbortError","TimeoutError"].includes(error.name)?"timeout":"request_failed";
          console.warn("review_diagnostic",provider.name,safe);
        }
        // Never expose provider response bodies, prompts or credentials.
      }
    }
    throw new Error("cloud_providers_unavailable");
  }
}
