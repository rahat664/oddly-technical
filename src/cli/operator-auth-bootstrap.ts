import crypto from "node:crypto";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { openDatabase } from "../db/database.js";
import { bootstrapLocalAdministrator, hasOperatorAuthSchema, initializeOperatorAuthSchema } from "../operator/api/auth.js";

async function readSecret(label: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("Administrator bootstrap requires an interactive local terminal");
  stdout.write(label);
  stdin.setEncoding("utf8");
  stdin.setRawMode(true);
  stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const restore = () => { stdin.off("data", onData); stdin.setRawMode(false); stdout.write("\n"); };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\u0003") { restore(); reject(new Error("Bootstrap cancelled")); return; }
        if (character === "\r" || character === "\n") { restore(); resolve(value); return; }
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else if (character >= " " && value.length < 1024) value += character;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  const db = openDatabase();
  try {
    initializeOperatorAuthSchema(db);
    if (!hasOperatorAuthSchema(db)) throw new Error("Operator authentication schema initialization failed");
    if ((db.prepare("SELECT count(*) AS n FROM operator_users").get() as {n:number}).n !== 0) throw new Error("Local administrator is already initialized; bootstrap is one-time");
    const rl = readline.createInterface({ input: stdin, output: stdout });
    let username: string;
    try { username = (await rl.question("Local administrator username: ")).trim(); } finally { rl.close(); }
    const password = await readSecret("Password (hidden, 14+ characters): ");
    const confirmation = await readSecret("Confirm password: ");
    const passwordBytes = Buffer.from(password);
    const confirmationBytes = Buffer.from(confirmation);
    if (passwordBytes.length !== confirmationBytes.length || !crypto.timingSafeEqual(passwordBytes, confirmationBytes)) throw new Error("Passwords do not match");
    const operator = await bootstrapLocalAdministrator(db, username, password);
    console.log(`Local administrator initialized: ${operator.username} (${operator.id})`);
    console.log("The password was not displayed or stored in plaintext. Keep this local account credential secure.");
  } finally { db.close(); }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Administrator bootstrap failed"); process.exitCode = 1; });
