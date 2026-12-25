import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";

const marker = "data/artifacts/";
export function artifactRoot(): string { return path.resolve(process.env.HARNESS_ARTIFACT_ROOT ?? path.join(process.cwd(), "data", "artifacts")); }

export function resolveRegisteredArtifactPath(row: { job_id: string; path: string }): string {
  if (path.isAbsolute(row.path)) throw new Error("Artifact path is absolute");
  if (row.path.split(/[\\/]+/u).includes("..")) throw new Error("Artifact path contains traversal");
  const relative = row.path.startsWith(marker) ? row.path.slice(marker.length) : row.path;
  const root = artifactRoot();
  const resolved = path.resolve(root, relative);
  const rel = path.relative(root, resolved);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error("Artifact path is outside the artifact root");
  return resolved;
}

export function getRegisteredArtifact(db: Database.Database, id: string): any | undefined {
  return db.prepare("SELECT id,job_id,stage,kind,path,sha256,created_at FROM artifacts WHERE id=?").get(id) as any;
}

export function contentTypeForArtifact(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case ".mp4": return "video/mp4";
    case ".png": return "image/png";
    case ".jpg": case ".jpeg": return "image/jpeg";
    case ".wav": return "audio/wav";
    case ".json": return "application/json";
    case ".srt": return "application/x-subrip";
    case ".txt": return "text/plain";
    default: return "application/octet-stream";
  }
}

export function sendArtifactContent(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, db: Database.Database, id: string): void {
  const row = getRegisteredArtifact(db, id);
  if (!row) return json(res, 404, { error: { code: "artifact_not_found", message: "Artifact not found" } });
  let file: string;
  try { file = resolveRegisteredArtifactPath(row); } catch { return json(res, 400, { error: { code: "unsafe_artifact_path", message: "Artifact path is unsafe" } }); }
  if (!fs.existsSync(file)) return json(res, 404, { error: { code: "artifact_file_missing", message: "Registered artifact file is missing" } });
  const stat = fs.statSync(file), range = req.headers.range;
  res.setHeader("Content-Type", contentTypeForArtifact(file)); res.setHeader("Accept-Ranges", "bytes");
  if (!range) { res.statusCode = 200; res.setHeader("Content-Length", stat.size); fs.createReadStream(file).pipe(res); return; }
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
  if (!match) return json(res, 416, { error: { code: "invalid_range", message: "Invalid byte range" } });
  const start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2] || 0));
  const end = match[2] ? Number(match[2]) : stat.size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= stat.size) { res.statusCode = 416; res.setHeader("Content-Range", `bytes */${stat.size}`); return json(res, 416, { error: { code: "invalid_range", message: "Range not satisfiable" } }); }
  const boundedEnd = Math.min(end, stat.size - 1); res.statusCode = 206; res.setHeader("Content-Range", `bytes ${start}-${boundedEnd}/${stat.size}`); res.setHeader("Content-Length", boundedEnd - start + 1); fs.createReadStream(file, { start, end: boundedEnd }).pipe(res);
}

function json(res: import("node:http").ServerResponse, status: number, value: unknown): void { res.statusCode = status; res.setHeader("Content-Type", "application/json; charset=utf-8"); res.end(JSON.stringify(value)); }
