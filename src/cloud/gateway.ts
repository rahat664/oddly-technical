// Cloud gateway foundation. No implicit local or paid provider fallback.
export type CloudProvider = {
  name: string;
  generate(prompt: string, signal: AbortSignal): Promise<unknown>;
};
export type Admission = (provider: string) => Promise<boolean>;
export class CloudGateway {
  constructor(private readonly providers: readonly CloudProvider[],
    private readonly admit: Admission) {}
  async generate<T>(prompt: string, validate: (value: unknown) => T): Promise<T> {
    for (const provider of this.providers) {
      // Admission must reserve quota before transport, including failed calls.
      if (!(await this.admit(provider.name))) continue;
      try {
        const value = await provider.generate(prompt, AbortSignal.timeout(30000));
        return validate(value);
      } catch {
        // Never expose provider response bodies, prompts or credentials.
      }
    }
    throw new Error("cloud_providers_unavailable");
  }
}
