import http from "node:http";
import https from "node:https";
import { createPrivateKey, X509Certificate } from "node:crypto";
import path from "node:path";
import { readFileSync } from "node:fs";

const CALLBACK_PATH = "/api/publishing/oauth/facebook/callback";
const isLoopback = (address: string | undefined) => Boolean(address && (address === "::1" || address === "127.0.0.1" || address.startsWith("127.") || address.startsWith("::ffff:127.")));

export type FacebookCallbackTlsConfig = { port: number; certPath: string; keyPath: string; cert: Buffer; key: Buffer };

function isInside(root: string, candidate: string) {
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function validateCertificate(cert: Buffer, key: Buffer) {
    const x509 = new X509Certificate(cert);
    const sans = x509.subjectAltName?.split(/,\s*/u) ?? [];
    if (!sans.includes("DNS:localhost")) throw new Error("meta_callback_certificate_must_have_localhost_san");
    const now = Date.now();
    if (Date.parse(x509.validFrom) > now || Date.parse(x509.validTo) <= now) throw new Error("meta_callback_certificate_not_currently_valid");
    try { if (!x509.checkPrivateKey(createPrivateKey(key))) throw new Error("meta_callback_certificate_key_mismatch"); }
    catch (error) { if (error instanceof Error && error.message === "meta_callback_certificate_key_mismatch") throw error; throw new Error("meta_callback_certificate_key_mismatch"); }
}

export function loadFacebookCallbackTlsConfig(env: NodeJS.ProcessEnv = process.env, repositoryRoot = process.cwd()): FacebookCallbackTlsConfig | null {
    const certPath = env.META_OAUTH_TLS_CERT_PATH?.trim();
    const keyPath = env.META_OAUTH_TLS_KEY_PATH?.trim();
    const redirect = env.META_OAUTH_REDIRECT_URI?.trim();
    if (!certPath && !keyPath) {
        if (redirect?.startsWith("https://localhost:")) throw new Error("meta_callback_tls_certificate_paths_required");
        return null;
    }
    if (!certPath || !keyPath) throw new Error("meta_callback_tls_certificate_and_key_paths_required");
    const port = Number(env.META_OAUTH_TLS_PORT ?? "44310");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("meta_callback_tls_port_invalid");
    const expectedRedirect = `https://localhost:${port}${CALLBACK_PATH}`;
    if (redirect !== expectedRedirect) throw new Error("meta_callback_redirect_uri_must_match_local_tls_listener");
    const resolvedCert = path.resolve(certPath);
    const resolvedKey = path.resolve(keyPath);
    if (isInside(repositoryRoot, resolvedCert) || isInside(repositoryRoot, resolvedKey)) throw new Error("meta_callback_tls_material_must_be_outside_repository");
    const cert = readFileSync(resolvedCert);
    const key = readFileSync(resolvedKey);
    validateCertificate(cert, key);
    return { port, certPath: resolvedCert, keyPath: resolvedKey, cert, key };
}

export function createFacebookOAuthCallbackProxy(options: { cert: Buffer; key: Buffer; port: number; upstreamPort: number }) {
    validateCertificate(options.cert, options.key);
    const server = https.createServer({ cert: options.cert, key: options.key, minVersion: "TLSv1.2" }, (req, res) => {
        const host = req.headers.host?.toLowerCase();
        const address = server.address();
        const boundPort = address && typeof address === "object" ? address.port : options.port;
        const expectedHost = `localhost:${boundPort}`;
        if (!isLoopback(req.socket.remoteAddress) || host !== expectedHost) { res.writeHead(403, { "Cache-Control": "no-store" }).end(); return; }
        if (req.method !== "GET") { res.writeHead(405, { "Allow": "GET", "Cache-Control": "no-store" }).end(); return; }
        if (!req.url?.startsWith("/") || req.url.startsWith("//")) { res.writeHead(400, { "Cache-Control": "no-store" }).end(); return; }
        let callback: URL;
        try { callback = new URL(req.url ?? "/", `https://${expectedHost}`); }
        catch { res.writeHead(400, { "Cache-Control": "no-store" }).end(); return; }
        if (callback.pathname !== CALLBACK_PATH) { res.writeHead(404, { "Cache-Control": "no-store" }).end(); return; }
        const allowed = new Set(["state", "code", "error", "error_reason", "error_description", "error_uri", "error_code"]);
        if ([...callback.searchParams.keys()].some(name => !allowed.has(name)) || [...allowed].some(name => callback.searchParams.getAll(name).length > 1)) {
            res.writeHead(400, { "Cache-Control": "no-store" }).end(); return;
        }
        const stateCount = callback.searchParams.getAll("state").length;
        const codeCount = callback.searchParams.getAll("code").length;
        const errorCount = callback.searchParams.getAll("error").length;
        if (stateCount !== 1 || (errorCount === 0 && codeCount !== 1) || (errorCount === 1 && codeCount !== 0)) {
            res.writeHead(400, { "Cache-Control": "no-store" }).end(); return;
        }

        const upstream = http.request({
            hostname: "127.0.0.1",
            port: options.upstreamPort,
            method: "GET",
            path: `${CALLBACK_PATH}${callback.search}`,
            headers: { Host: `127.0.0.1:${options.upstreamPort}`, Connection: "close" },
            agent: false,
            timeout: 5000,
        }, upstreamResponse => {
            res.statusCode = upstreamResponse.statusCode ?? 502;
            res.setHeader("Cache-Control", "no-store");
            for (const name of ["location", "content-type"] as const) {
                const value = upstreamResponse.headers[name];
                if (value) res.setHeader(name, value);
            }
            upstreamResponse.pipe(res);
        });
        upstream.on("timeout", () => upstream.destroy(new Error("callback_upstream_timeout")));
        upstream.on("error", () => { if (!res.headersSent) res.writeHead(502, { "Cache-Control": "no-store" }); res.end(); });
        upstream.end();
    });
    return server;
}
