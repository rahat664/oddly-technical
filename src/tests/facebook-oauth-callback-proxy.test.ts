import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFacebookOAuthCallbackProxy, loadFacebookCallbackTlsConfig } from "../operator/api/facebook-oauth-callback-proxy.js";

const fixtureDir = path.join(process.cwd(), "src/tests/fixtures");
const cert = readFileSync(path.join(fixtureDir, "facebook-callback-test-cert.pem"));
const key = readFileSync(path.join(fixtureDir, "facebook-callback-test-key.pem"));
const listen = (server: http.Server | https.Server, port: number, host: string) => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.removeListener("error", reject); resolve(); });
});
const close = (server: http.Server | https.Server) => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));

test("Meta callback TLS config requires exact localhost redirect and cert files outside the repository", () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "harness-meta-callback-"));
    const root = path.join(temp, "repo");
    const secure = path.join(temp, "local-certs");
    mkdirSync(root); mkdirSync(secure);
    const certPath = path.join(secure, "localhost-cert.pem");
    const keyPath = path.join(secure, "localhost-key.pem");
    writeFileSync(certPath, cert); writeFileSync(keyPath, key);
    const env = { META_OAUTH_REDIRECT_URI: "https://localhost:44310/api/publishing/oauth/facebook/callback", META_OAUTH_TLS_CERT_PATH: certPath, META_OAUTH_TLS_KEY_PATH: keyPath };
    try {
        const config = loadFacebookCallbackTlsConfig(env, root);
        assert.equal(config?.port, 44310);
        assert.equal(config?.certPath, certPath);
        assert.throws(() => loadFacebookCallbackTlsConfig({ ...env, META_OAUTH_REDIRECT_URI: "https://localhost:44311/api/publishing/oauth/facebook/callback" }, root), /meta_callback_redirect_uri_must_match_local_tls_listener/);
        assert.throws(() => loadFacebookCallbackTlsConfig({ ...env, META_OAUTH_TLS_KEY_PATH: path.join(root, "private-key.pem") }, root), /meta_callback_tls_material_must_be_outside_repository/);
        assert.throws(() => loadFacebookCallbackTlsConfig({ ...env, META_OAUTH_TLS_KEY_PATH: certPath }, root), /meta_callback_certificate_key_mismatch/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("HTTPS listener forwards only the exact Facebook OAuth callback to loopback API", async () => {
    let received: { url: string | undefined; host: string | undefined; cookie: string | undefined; authorization: string | undefined } = { url: undefined, host: undefined, cookie: undefined, authorization: undefined };
    const upstream = http.createServer((req, res) => {
        received = { url: req.url, host: req.headers.host, cookie: req.headers.cookie, authorization: req.headers.authorization };
        res.writeHead(303, { Location: "http://127.0.0.1:5173/publishing/oauth/callback?state=opaque-state" });
        res.end();
    });
    await listen(upstream, 0, "127.0.0.1");
    const upstreamPort = (upstream.address() as import("node:net").AddressInfo).port;
    const proxy = createFacebookOAuthCallbackProxy({ cert, key, port: 0, upstreamPort });
    await listen(proxy, 0, "localhost");
    const proxyPort = (proxy.address() as import("node:net").AddressInfo).port;
    try {
        const result = await new Promise<{ status: number | undefined; location: string | undefined }>((resolve, reject) => {
            const request = https.request({ hostname: "localhost", family: 6, port: proxyPort, path: "/api/publishing/oauth/facebook/callback?state=opaque-state&code=disposable-code", method: "GET", ca: cert, servername: "localhost", headers: { Cookie: "must-not-forward=1", Authorization: "must-not-forward" } }, response => {
                response.resume(); response.on("end", () => resolve({ status: response.statusCode, location: response.headers.location }));
            });
            request.once("error", reject); request.end();
        });
        assert.equal(result.status, 303);
        assert.equal(result.location, "http://127.0.0.1:5173/publishing/oauth/callback?state=opaque-state");
        assert.equal(received.url, "/api/publishing/oauth/facebook/callback?state=opaque-state&code=disposable-code");
        assert.equal(received.host, `127.0.0.1:${upstreamPort}`);
        assert.equal(received.cookie, undefined);
        assert.equal(received.authorization, undefined);
    } finally { await close(proxy); await close(upstream); }
});

test("HTTPS callback proxy rejects unrelated paths, malformed query, and non-GET requests", async () => {
    let upstreamRequests = 0;
    const upstream = http.createServer((_req, res) => { upstreamRequests++; res.writeHead(204).end(); });
    await listen(upstream, 0, "127.0.0.1");
    const upstreamPort = (upstream.address() as import("node:net").AddressInfo).port;
    const proxy = createFacebookOAuthCallbackProxy({ cert, key, port: 0, upstreamPort });
    await listen(proxy, 0, "localhost");
    const proxyPort = (proxy.address() as import("node:net").AddressInfo).port;
    try {
        const get = (pathAndQuery: string, method = "GET") => new Promise<number | undefined>((resolve, reject) => {
            const request = https.request({ hostname: "localhost", family: 6, port: proxyPort, path: pathAndQuery, method, ca: cert, servername: "localhost" }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
            request.once("error", reject); request.end();
        });
        assert.equal(await get("/other?state=x&code=y"), 404);
        assert.equal(await get("/api/publishing/oauth/facebook/callback?state=x&state=y&code=z"), 400);
        assert.equal(await get("/api/publishing/oauth/facebook/callback?state=x&code=z", "POST"), 405);
        assert.equal(upstreamRequests, 0);
    } finally { await close(proxy); await close(upstream); }
});
