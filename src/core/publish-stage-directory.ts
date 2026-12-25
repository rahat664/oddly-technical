import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

type Rename = (source: string, destination: string) => Promise<void>;
type Delay = (milliseconds: number) => Promise<void>;
type CopyFile = (source: string, destination: string, mode?: number) => Promise<void>;

const retryableWindowsRenameCodes = new Set(["EPERM", "EACCES", "EBUSY"]);
const retryDelaysMs = [100, 250, 500];

const delay: Delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function fileSha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function copyAndVerifyDirectory(source: string, destination: string, copyFile: CopyFile): Promise<void> {
  const sourceStat = await fs.lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink())
    throw new Error("Stage publication source must be a regular directory");

  // mkdir without recursive=true reserves the destination and fails closed on collisions.
  await fs.mkdir(destination);
  try {
    const copyTree = async (from: string, to: string): Promise<void> => {
      const entries = await fs.readdir(from, { withFileTypes: true });
      for (const entry of entries) {
        const fromPath = path.join(from, entry.name);
        const toPath = path.join(to, entry.name);
        if (entry.isSymbolicLink())
          throw new Error("Stage publication does not accept symbolic links");
        if (entry.isDirectory()) {
          await fs.mkdir(toPath);
          await copyTree(fromPath, toPath);
          continue;
        }
        if (!entry.isFile()) throw new Error("Stage publication encountered a non-regular file");
        const before = await fs.stat(fromPath);
        await copyFile(fromPath, toPath, fs.constants.COPYFILE_EXCL);
        const after = await fs.stat(toPath);
        if (
          before.size !== after.size ||
          await fileSha256(fromPath) !== await fileSha256(toPath)
        )
          throw new Error(`Stage publication integrity check failed for ${entry.name}`);
      }
    };

    await copyTree(source, destination);
  } catch (error) {
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }

  // Destination is now complete and hash-verified; a locked staging tree is safe to
  // leave for the caller's cleanup attempt and must not invalidate publication.
  try {
    await fs.rm(source, { recursive: true });
  } catch {
    console.warn(`Verified stage publication left a locked staging directory: ${source}`);
  }
}

export async function publishStageDirectory(source: string, destination: string, rename: Rename = fs.rename, wait: Delay = delay, copyFile: CopyFile = fs.copyFile): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const pause = retryDelaysMs[attempt];
      if (!retryableWindowsRenameCodes.has(code ?? "")) throw error;
      if (pause !== undefined) {
        await wait(pause);
        continue;
      }
      // Some Windows filesystem filters can continue denying a directory rename after
      // the producing child has closed. Fall back to an exclusive, hash-verified copy.
      if (await fs.stat(destination).then(() => true, () => false))
        throw new Error("Stage publication destination already exists after rename failure");
      if (!await fs.stat(source).then((stat) => stat.isDirectory(), () => false))
        throw new Error("Stage publication source disappeared after rename failure");
      await copyAndVerifyDirectory(source, destination, copyFile);
      return;
    }
  }
}
