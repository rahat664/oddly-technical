import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import { spawnSync } from "node:child_process";

const blockedCode = "ERR_TEST_NETWORK_BLOCKED";
const guardState = (globalThis as any)[Symbol.for("oddly-technical.test-offline-network-guard")];

function expectBlocked(operation: () => unknown): void {
  guardState.expectedBlocks += 1;
  assert.throws(operation, (error: NodeJS.ErrnoException) => error.code === blockedCode);
}

test("offline test boundary blocks accidental provider fallback before transport", async () => {
  expectBlocked(() => fetch("http://[::1]:8080/v1/chat/completions"));
  expectBlocked(() => fetch("https://provider.example/v1/models"));
  expectBlocked(() => http.request({ hostname: "127.0.0.1", port: 8080 }));
  expectBlocked(() => http.request({ hostname: "provider.example", port: 80 }));
  expectBlocked(() => https.request({ hostname: "::1", port: 8080 }));
  expectBlocked(() => https.request({ hostname: "provider.example", port: 443 }));
  expectBlocked(() => tls.connect({ host: "127.0.0.1", port: 8080 }));
  const socket = new net.Socket();
  expectBlocked(() => socket.connect({ host: "127.0.0.1", port: 8080 }));
  socket.destroy();
  expectBlocked(() => net.connect({ host: "provider.example", port: 443 }));
  expectBlocked(() => dns.lookup("provider.example", () => undefined));
});

test("test child processes inherit the offline provider boundary", () => {
  assert.match(process.env.NODE_OPTIONS ?? "", /offline-network-guard\.mjs/u);
  const source = "try { await fetch('http://127.0.0.1:8080/v1/models'); process.exitCode=2; } catch (e) { process.stdout.write(e.code || 'NO_CODE'); process.exitCode=e.code==='ERR_TEST_NETWORK_BLOCKED'?0:1; }";
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...process.env, ODDLY_TEST_EXPECT_BLOCKED_NETWORK: "1" },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.equal(child.stdout, blockedCode);
});

test("offline test boundary permits local ephemeral integration-test sockets", () => {
  assert.doesNotThrow(() => net.connect({ host: "127.0.0.1", port: 5173 }).destroy());
  assert.doesNotThrow(() => net.connect({ host: "::1", port: 43127 }).destroy());
});
