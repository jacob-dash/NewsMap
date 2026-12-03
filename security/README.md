# NewsMap security gateway

NewsMap keeps its password login, single-use CAPTCHA, rate limits, signed cookies,
and cross-site request checks. Anubis adds a browser proof-of-work check before
requests reach those protections. It does not replace login or HTTPS.

## Windows setup

Anubis is **enabled** on this installation. The official Windows archive was
downloaded and its SHA-256 verified. The gateway runs on localhost port 3000 and
forwards verified requests to the loopback backend on port 3001.

The pinned release is [Anubis v1.28.2](https://github.com/TecharoHQ/anubis/releases/tag/v1.28.2).
The installer verifies its SHA-256 against the release asset digest:
`21f03c35b376efdb6e5b36274340e644464d0622201d59a73b34d8e135f4498f`.

To activate it yourself from the project directory:

1. Run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-anubis.ps1`.
2. Set the following values in your local `.env`:

   ```dotenv
   PORT=3001
   BIND_HOST=127.0.0.1
   PUBLIC_URL=http://localhost:3000
   TRUST_PROXY=loopback
   ANUBIS_ENABLED=true
   ```

3. Restart using `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-task.ps1`.
4. Open `http://localhost:3000` in your browser. Complete the Anubis check and
   verify the map, live stream, admin login, and anime calendar.

The supervisor starts Node on loopback port 3001 and Anubis on loopback port 3000.
It restarts the pair if either process exits. Anubis reads the actual socket IP,
not a user-supplied IP header. Only the loopback proxy is trusted by Express.
Metrics bind to loopback port 9090. Do not expose the backend or metrics directly.

The policy challenges all browser/API paths except `/api/health` and `/robots.txt`.
It intentionally has no User-Agent or loopback allowlist that would bypass the
challenge. Existing login requirements still apply after passing Anubis.

Local HTTP uses first-party HttpOnly cookies with SameSite=Lax. Partitioned
cookies are explicitly disabled because browsers require Secure for that flag.
The cookie prefix is specific to NewsMap, and redirects are restricted to its host.
HTTP cookies are allowed only for this local HTTP setup. For Internet deployment,
put a TLS reverse proxy in front, use an HTTPS `PUBLIC_URL`, and review the bind
and trusted-proxy settings. Publishing through a Cloudflare Tunnel instead is
described below.

## Public hostname (Cloudflare Tunnel)

This installation is also published at `https://news.spherein.space`. The tunnel
rule points at the gateway, `http://localhost:3000`, never at the backend port, so
every visitor gets the Anubis check. `.env` names the host:

```dotenv
PUBLIC_HOSTS=news.spherein.space
```

`PUBLIC_URL` stays `http://localhost:3000`. The supervisor adds the names in
`PUBLIC_HOSTS`, and `127.0.0.1` on the gateway port, to the hosts the browser check
may return to (`REDIRECT_DOMAINS`). Anubis 1.28 stops at startup on an entry such as
`127.0.0.1:3000`, so that one is written `127.0.0.1*3000`.

Visitors on the public name get the public map and nothing else. Cloudflare marks
their requests with its own headers, so `LOGIN_LOCAL_ONLY` refuses sign-in and every
signed-in route (403), and writes are refused because the origin is not `PUBLIC_URL`.
The backend answers `Unrecognized host` to that name if it is ever pointed at port
3001 directly. Sign in at `http://localhost:3000`; `http://127.0.0.1:3000` shows the
map but cannot sign in, for the same origin rule.

To take the site offline, remove the tunnel rule and the DNS record (Nova's
`remove_subdomain news`) and delete `PUBLIC_HOSTS`.

## Rollback

Set `ANUBIS_ENABLED=false`, `PORT=3000`, and `BIND_HOST=127.0.0.1`, keep
`PUBLIC_URL=http://localhost:3000`, then restart the scheduled task. The backend
returns to serving the local app directly.

## Session security

Signing out revokes that particular session server-side, including copied cookies.
Revocations persist in `data/session-revocations.json`; only token hashes and
expiration times are stored. Corrupt revocation storage fails closed at startup.
Password rotation continues to invalidate all older sessions. These runtime files
and the downloaded executables are excluded from Git.
