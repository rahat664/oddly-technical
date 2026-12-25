export class DiscoveryProviderError extends Error {
    constructor(public readonly code:"provider_unavailable"|"provider_invalid_response"|"provider_blocked_by_policy", message:string) {
        super(message);
    }
}
