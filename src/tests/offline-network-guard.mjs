import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";

const BLOCKED = "ERR_TEST_NETWORK_BLOCKED";
const STATE_KEY = Symbol.for("oddly-technical.test-offline-network-guard");
const guardState = globalThis[STATE_KEY] || {
  expectedBlocks: Number(process.env.ODDLY_TEST_EXPECT_BLOCKED_NETWORK === "1"),
  unexpectedBlocks: 0,
  unexpectedStacks: [],
  installed: false,
};
globalThis[STATE_KEY] = guardState;

function destinationFrom(input, protocolDefault) {
  if (input instanceof URL) {
    return { hostname: input.hostname, port: Number(input.port || protocolDefault) };
  }
  if (typeof input === "string") {
    try {
      const url = new URL(input);
      return { hostname: url.hostname, port: Number(url.port || protocolDefault) };
    } catch {
      return { hostname: "", port: protocolDefault };
    }
  }
  if (input && typeof input === "object") {
    const options = input;
    return {
      hostname: String(options.hostname || options.host || "localhost").replace(/^\[|\]$/gu, ""),
      port: Number(options.port || protocolDefault),
    };
  }
  return { hostname: "", port: protocolDefault };
}

function isLoopback(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1" ||
    host === "127.0.0.1" || host.startsWith("127.") || host.startsWith("::ffff:127.");
}

export function assertOfflineDestination(destination) {
  const { hostname, port } = destination;
  if (port === 8080 || !isLoopback(hostname)) {
    const error = new Error(`Test network guard blocked ${hostname || "unknown host"}:${port}`);
    error.code = BLOCKED;
    if (guardState.expectedBlocks > 0) guardState.expectedBlocks -= 1;
    else {
      guardState.unexpectedBlocks += 1;
      guardState.unexpectedStacks.push(error.stack);
    }
    throw error;
  }
}

if (!guardState.installed) {
  guardState.installed = true;
  process.on("exit", () => {
    if (guardState.unexpectedBlocks > 0) {
      console.error(`Offline network guard intercepted ${guardState.unexpectedBlocks} unexpected test network attempt(s).`);
      for (const stack of guardState.unexpectedStacks) console.error(stack);
      process.exitCode = 1;
    }
  });
}

const originalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const raw = input instanceof Request ? input.url : input;
  assertOfflineDestination(destinationFrom(raw, 443));
  return originalFetch(input, { ...init, redirect: "manual" });
};

function guardHttp(module, defaultPort) {
  for (const method of ["request", "get"]) {
    const original = module[method];
    module[method] = function guardedRequest(...args) {
      assertOfflineDestination(destinationFrom(args[0], defaultPort));
      return original.apply(this, args);
    };
  }
}

guardHttp(http, 80);
guardHttp(https, 443);

const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedSocketConnect(...args) {
  const first = args[0];
  // Unix-domain sockets are local IPC and are not network transports.
  if (typeof first === "string") return originalSocketConnect.apply(this, args);
  if (first && typeof first === "object" && (first.path || first.host === undefined && first.port === undefined)) {
    return originalSocketConnect.apply(this, args);
  }
  let destination;
  if (typeof first === "number") {
    destination = { hostname: typeof args[1] === "string" ? args[1] : "localhost", port: first };
  } else {
    destination = destinationFrom(first, 0);
  }
  assertOfflineDestination(destination);
  return originalSocketConnect.apply(this, args);
};

for (const method of ["connect", "createConnection"]) {
  const original = net[method];
  net[method] = function guardedNetConnect(...args) {
    const first = args[0];
    if (typeof first === "string") return original.apply(this, args);
    if (first && typeof first === "object" && (first.path || first.host === undefined && first.port === undefined)) {
      return original.apply(this, args);
    }
    const destination = typeof first === "number"
      ? { hostname: typeof args[1] === "string" ? args[1] : "localhost", port: first }
      : destinationFrom(first, 0);
    assertOfflineDestination(destination);
    return original.apply(this, args);
  };
}

const originalTlsConnect = tls.connect;
tls.connect = function guardedTlsConnect(...args) {
  const first = args[0];
  if (first && typeof first === "object" && (first.path || first.socket)) {
    if (first.socket) return originalTlsConnect.apply(this, args);
  }
  assertOfflineDestination(destinationFrom(first, 443));
  return originalTlsConnect.apply(this, args);
};

for (const method of ["lookup", "resolve", "resolve4", "resolve6", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
  const original = dns[method];
  dns[method] = function guardedDnsLookup(hostname, ...args) {
    if (isLoopback(String(hostname))) return original.call(this, hostname, ...args);
    assertOfflineDestination({ hostname: String(hostname), port: 0 });
  };
}

for (const method of ["lookup", "resolve", "resolve4", "resolve6", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
  const original = dns.promises[method];
  dns.promises[method] = function guardedDnsPromise(hostname, ...args) {
    if (isLoopback(String(hostname))) return original.call(this, hostname, ...args);
    try {
      assertOfflineDestination({ hostname: String(hostname), port: 0 });
    } catch (error) {
      return Promise.reject(error);
    }
    return original.call(this, hostname, ...args);
  };
}

export const offlineNetworkGuardCode = BLOCKED;
