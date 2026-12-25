# Local HTTPS callback for Meta OAuth

The Operator API continues to bind to loopback HTTP on `127.0.0.1:4310`. When the Meta TLS settings are present, the same process also starts a separate HTTPS listener on the loopback hostname `localhost:44310`. That listener accepts only `GET /api/publishing/oauth/facebook/callback` and forwards only the callback path and query to the local API. Other paths and methods are rejected. It does not forward cookies, authorization headers, or arbitrary request headers.

The callback remains validated by the existing API. OAuth `state` is still consumed and checked by the existing callback service; the authorization code is exchanged using the exact `META_OAUTH_REDIRECT_URI`. The callback proxy does not create or select a Page connection. After the API redirects back to the Operator, the existing authenticated session is required to inspect and select the pending account.

## Meta app redirect

Use this exact URI in both the Operator environment and Meta's Facebook Login redirect allowlist:

```text
https://localhost:44310/api/publishing/oauth/facebook/callback
```

Facebook Login settings must allow the exact callback. Keep Client OAuth Login, Web OAuth Login, HTTPS enforcement, and strict redirect matching enabled. Meta's app mode, role restrictions, Page permissions, and review requirements continue to apply. Microsoft's Facebook Login integration documentation uses an HTTPS `localhost` callback in Meta's Valid OAuth Redirect URIs, which supports this local callback pattern; the Meta Dashboard must still accept and save this exact URI for the actual app.

## Local certificate

Create a trusted `localhost` certificate with a local development CA such as [mkcert](https://github.com/FiloSottile/mkcert). Install/trust that CA only in the Windows user context that runs the Operator, then create the certificate and private key outside the repository. Example PowerShell (after installing mkcert):

```powershell
$certDir = Join-Path $env:LOCALAPPDATA 'OddlyTechnical\certs'
New-Item -ItemType Directory -Force -Path $certDir | Out-Null
mkcert -install
mkcert -cert-file (Join-Path $certDir 'localhost.pem') `
  -key-file (Join-Path $certDir 'localhost-key.pem') localhost
```

Restrict the directory and private-key ACL to the Windows account running the Operator. Do not commit the certificate key or copy it into the repository. The API checks that the certificate is currently valid, has a `localhost` DNS SAN, matches the private key, and both files resolve outside the repository.

Set these variables in the local Operator process environment (never in source control):

```text
META_OAUTH_REDIRECT_URI=https://localhost:44310/api/publishing/oauth/facebook/callback
META_OAUTH_TLS_PORT=44310
META_OAUTH_TLS_CERT_PATH=<absolute path to localhost.pem>
META_OAUTH_TLS_KEY_PATH=<absolute path to localhost-key.pem>
```

Then restart the Operator API through its normal local launch procedure. Startup fails closed if the configured redirect, port, certificate, or key does not match. No account connection occurs at startup.

## Local TLS regression fixture

`src/tests/fixtures/facebook-callback-test-cert.pem` and `facebook-callback-test-key.pem` are disposable self-signed test-only material. They are not trusted by browsers and must never be used by the Operator.
