import readline from "node:readline/promises";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stdin, stdout } from "node:process";
import { openDatabase } from "../db/database.js";
import { hasOperatorAuthSchema, createOperatorSession, resolveOperatorSession, revokeOperatorSession, assertActiveOperator } from "../operator/api/auth.js";
import { applyBatteryExactUrlPolicyChange, BATTERY_SOURCE_POLICY_CONFIRMATION, BATTERY_SOURCE_URLS, prepareBatteryExactUrlPolicy } from "../core/exact-url-policy-change.js";

async function readHidden(label: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("Policy authorization requires an interactive local terminal");
  stdout.write(label); stdin.setEncoding("utf8"); stdin.setRawMode(true); stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => { stdin.off("data", onData); stdin.setRawMode(false); stdout.write("\n"); error ? reject(error) : resolve(value); };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\u0003") { finish(new Error("Authentication cancelled")); return; }
        if (character === "\r" || character === "\n") { finish(); return; }
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else if (character >= " " && value.length < 1024) value += character;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Policy authorization requires an interactive local terminal");
  const db = openDatabase();
  let token: string | undefined;
  try {
    if (!hasOperatorAuthSchema(db)) throw new Error("Local Operator authentication is not initialized; no policy change was made");
    const rl = readline.createInterface({ input: stdin, output: stdout });
    let username: string;
    try { username = await rl.question("Local administrator username: "); } finally { rl.close(); }
    const password = await readHidden("Local administrator password (hidden): ");
    const session = await createOperatorSession(db, username, password, "127.0.0.1");
    if (!session) throw new Error("Authentication failed; no policy change was made");
    token = session.token;
    const principal = resolveOperatorSession(db, token);
    if (!principal) throw new Error("Authenticated session could not be verified; no policy change was made");
    assertActiveOperator(db, principal);

    const configPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../config/security-policy.yaml");
    const before = fs.readFileSync(configPath, "utf8");
    const proposal = prepareBatteryExactUrlPolicy(before);
    console.log(`Authenticated operator: ${principal.username} (${principal.id})`);
    console.log("Purpose: read-only technical source retrieval for battery research job f46f9650-d70d-4bce-a264-c2d184206da5");
    console.log(proposal.content === before
      ? "Both URLs are already effective in the file. Confirmation will audit your approval of the current exact-URL state; it will not claim you made the earlier edit."
      : "Only these exact URLs will be added; this does not approve a candidate or verify scientific claims:");
    for (const url of BATTERY_SOURCE_URLS) console.log(`  ${url}`);
    console.log(`Existing exact URLs preserved: ${proposal.beforeUrls.length}`);
    const confirmRl = readline.createInterface({ input: stdin, output: stdout });
    let confirm: string;
    try { confirm = await confirmRl.question(`Type exactly "${BATTERY_SOURCE_POLICY_CONFIRMATION}" to apply: `); } finally { confirmRl.close(); }
    const result = applyBatteryExactUrlPolicyChange({ db, operator: principal, confirmation: confirm,
      expectedBeforeSha256: crypto.createHash("sha256").update(before, "utf8").digest("hex"), configPath });
    console.log(result.alreadyApplied
      ? `Existing policy state attested and audited for ${result.operator.username} at ${result.changedAt}. Change identity: ${result.changeId}. No file edit was attributed to this operator.`
      : `Policy change ${result.changeId} applied and audited for ${result.operator.username} at ${result.changedAt}.`);
    for (const item of result.permissions) console.log(`${item.permission.status}: ${item.url} (${item.permission.reason})`);
    console.log(`Policy SHA-256: ${result.afterSha256}`);
  } finally {
    if (token) revokeOperatorSession(db, token);
    db.close();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Policy authorization failed"); process.exitCode = 1; });
