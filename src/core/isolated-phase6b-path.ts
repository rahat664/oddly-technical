import path from "node:path";

const RUN_PATTERN = /^phase6b-airplane-window-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Restrict isolated setup commands to the existing, task-specific disposable run. */
export function resolvePhase6BIsolatedDatabase(databasePath: string, repositoryRoot: string): string {
  const root = path.resolve(repositoryRoot);
  const resolved = path.resolve(databasePath);
  const relative = path.relative(path.join(root, "data", "phase-runs"), resolved);
  const parts = relative.split(path.sep);
  if (path.resolve(root, "data", "harness.db") === resolved ||
      parts.length !== 2 ||
      !RUN_PATTERN.test(parts[0] ?? "") ||
      parts[1]?.toLowerCase() !== "harness.sqlite" ||
      path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error("isolated_phase6b_database_path_rejected");
  }
  return resolved;
}
