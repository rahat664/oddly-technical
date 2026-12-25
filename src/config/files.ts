export const CONFIG_FILES = [
    "content-constitution.yaml",
    "platform-policy.yaml",
    "analytics-policy.yaml",
    "strategy.yaml",
    "brand.yaml",
    "research-policy.yaml",
    "asset-policy.yaml",
    "voice-policy.yaml",
    "render-policy.yaml",
    "security-policy.yaml",
    "providers.yaml",
    "runtime.yaml",
    "creator-voice.yaml",
    "publishing-policy.yaml",
] as const;

export type ConfigFileName = (typeof CONFIG_FILES)[number];
