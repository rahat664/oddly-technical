import path from "node:path";

const persistedArtifactPrefix = "data/artifacts/";

/** Resolve a canonical persisted artifact path beneath the configured artifact root. */
export function resolveArtifactStoragePath(persistedPath: string): string {
    const normalized = persistedPath.replaceAll("\\", "/");
    if (
        normalized.startsWith("/") ||
        /^[A-Za-z]:/u.test(normalized) ||
        normalized.split("/").includes("..") ||
        !normalized.startsWith(persistedArtifactPrefix)
    ) {
        throw new Error("Artifact path is not a safe harness artifact path");
    }

    const root = path.resolve(
        process.env.HARNESS_ARTIFACT_ROOT ??
            path.join(process.cwd(), "data", "artifacts"),
    );
    const resolved = path.resolve(
        root,
        normalized.slice(persistedArtifactPrefix.length),
    );
    const relative = path.relative(root, resolved);

    if (
        !relative ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
    ) {
        throw new Error("Artifact path is outside the configured artifact root");
    }

    return resolved;
}
