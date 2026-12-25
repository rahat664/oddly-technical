import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("approval CLI fails closed before opening a database without authenticated identity", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-approval-identity-"));
  const databasePath = path.join(temp, "must-not-open", "harness.sqlite");
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli/approval-decide.ts", "--id", "00000000-0000-4000-8000-000000000001", "--decision", "approved"], {
      cwd: process.cwd(),
      env: { ...process.env, HARNESS_DATABASE_PATH: databasePath },
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /no authenticated operator identity provider is configured/u);
    assert.equal(fs.existsSync(databasePath), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
