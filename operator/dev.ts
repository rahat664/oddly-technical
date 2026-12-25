import { spawn } from "node:child_process";

const commands = [
  ["operator:api", ["run", "operator:api"]],
  ["operator:web", ["run", "operator:web"]],
].map(([name, args]) => {
  const command = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "pnpm";
  const commandArgs = process.platform === "win32" ? ["/d", "/s", "/c", "pnpm", ...(args as string[])] : args as string[];
  const child = spawn(command, commandArgs, { stdio: "inherit", env: process.env, windowsHide: true });
  child.on("error", (error) => { console.error(`${name} failed to start: ${error.message}`); process.exitCode = 1; });
  child.on("exit", (code) => { if (code && code !== 0) process.exitCode = code; });
  return { name, child };
});

console.log("Operator Console: http://127.0.0.1:5173");
console.log("Operator API: http://127.0.0.1:4310");
const shutdown = () => { for (const { child } of commands) child.kill(); };
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
