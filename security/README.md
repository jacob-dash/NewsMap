# NewsMap security gateway

NewsMap keeps its GitHub-only sign-in, rate limits, signed cookies, and
cross-site request checks. Anubis adds a browser proof-of-work check before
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

The supervisor starts three processes, all on loopback, and restarts all of them if
any one exits:

```
browser / cloudflared -> edge (3000) -> Anubis (ANUBIS_PORT, 3002) -> NewsMap (3001)
```

The edge (`server/edge.js`) exists because Anubis can take the client address from
only one place. `USE_REMOTE_ADDRESS` made every tunnel visitor `127.0.0.1`
(cloudflared's own connection), so the whole internet shared one browser check and
one pass. `CUSTOM_REAL_IP_HEADER=CF-Connecting-IP` breaks a browser on this PC,
which sends no such header. The edge:

- sets `X-Real-IP` / `X-Forwarded-For` to `CF-Connecting-IP` when the connection
  comes from loopback (Cloudflare sets that header itself and replaces any copy a
  visitor sends), otherwise to the socket address. Client-sent `X-Real-IP`,
  `X-Forwarded-For` and `Forwarded` headers are dropped first.
- sets `X-NewsMap-Pass-Scope: <host>|<client>`. Anubis checks its pass against this
  header (`JWT_RESTRICTION_HEADER`), so a pass earned on the news name is refused on
  the vault name, and a copied cookie is refused from another network.
- answers `404` to paths with a `.` or `..` segment, plain or percent-encoded.
  Anubis 1.28 drops `X-Real-IP` on such paths and shows its "administrator has
  misconfigured Anubis" page. Browsers never send these paths.

Express does the same itself (`clientIp` in `server/security.js`): it believes
`CF-Connecting-IP` from a loopback connection and never reads `X-Forwarded-For` or
`X-Real-IP`. Rate limits, open live streams and the "local" checks all use that
address. Metrics bind to loopback port 9090. Do not expose the backend, the Anubis
port or metrics directly.

The policy challenges all browser/API paths except `/api/health` and `/robots.txt`,
at difficulty 5. It intentionally has no User-Agent or loopback allowlist that would
bypass the challenge. Existing login requirements still apply after passing Anubis.
`/api/health` tells the internet only `{ "ok": true|false }`. This PC and signed-in
users get the details.

Anubis cookies are first-party, HttpOnly and SameSite=Lax (`COOKIE_SAME_SITE`; an
earlier `COOKIE_SAME_SITE_MODE` was not a setting Anubis reads, so they used to be
SameSite=None). Partitioned
cookies are explicitly disabled because browsers require Secure for that flag.
The cookie prefix is specific to NewsMap, and redirects are restricted to its host.
HTTP cookies are allowed only for this local HTTP setup. For Internet deployment,
put a TLS reverse proxy in front, use an HTTPS `PUBLIC_URL`, and review the bind
and trusted-proxy settings. Publishing through a Cloudflare Tunnel instead is
described below.

## Public hostname (Cloudflare Tunnel)

This installation is also published at `https://news.spherein.space`. The tunnel
rule points at the edge in front of the gateway, `http://localhost:3000`, never at
the Anubis or backend port, so every visitor gets the Anubis check. The `PUBLIC_HOSTS`
names (and `VAULT_HOST`) get `Strict-Transport-Security: max-age=31536000;
includeSubDomains`. `.env` names the host:

```dotenv
PUBLIC_HOSTS=news.spherein.space
```

`PUBLIC_URL` stays `http://localhost:3000`. The supervisor adds the names in
`PUBLIC_HOSTS`, and `127.0.0.1` on the gateway port, to the hosts the browser check
may return to (`REDIRECT_DOMAINS`). Anubis 1.28 stops at startup on an entry such as
`127.0.0.1:3000`, so that one is written `127.0.0.1*3000`.

By default visitors on the public name get the public map and nothing else. Cloudflare marks
their requests with its own headers, so `LOGIN_LOCAL_ONLY` refuses sign-in and every
signed-in route (403), and writes are refused because the origin is not `PUBLIC_URL`.
The backend answers `Unrecognized host` to that name if it is ever pointed at port
3001 directly. Sign in at `http://localhost:3000`; `http://127.0.0.1:3000` shows the
map but cannot sign in, for the same origin rule.

### Sign-in: GitHub only

There is no password and no other provider. "Continue with GitHub" is the only way
in, for the accounts listed by numeric id in `ADMIN_GITHUB_IDS`. `LOGIN_REMOTE=github`
also offers it on the `PUBLIC_HOSTS` names, the same way Nova's page does it.

```dotenv
LOGIN_REMOTE=github
OAUTH_GITHUB_CLIENT_ID=<the GitHub app's client id>
OAUTH_GITHUB_CLIENT_SECRET_FILE=C:/Users/<you>/AppData/Local/newsmap/github-oauth.key
ADMIN_GITHUB_IDS=<numeric account id>
```

- The GitHub app needs `https://news.spherein.space/auth/github/callback` among its
  callback URLs (and `http://localhost:3000/auth/github/callback` for the button on
  this PC).
- The allowlist is the numeric account id, not the login: a renamed account keeps
  its id, and whoever registers the old name does not get it. Every request checks
  the session's id against the list again, so removing an id locks that account out
  at once.
- The secret is read from the key file at each sign-in and is not in `.env`.
- Sessions are signed with a key derived from `SESSION_SECRET` only (generated on
  first start). Any `ADMIN_PASSWORD` or `ADMIN_PASSWORD_HASH` left in `.env` is
  removed at startup and could not sign anything anyway.

### Nova's notes key

Nova lists and adds notes without a sign-in, using a key NewsMap makes at startup
in `data/notes-api.key` (readable by this Windows account only). The key:

- opens `GET /api/notes` and `POST /api/notes` only, not editing, deleting or any
  other route;
- works only from this PC (loopback socket and forwarding headers, a `localhost`
  Host, no tunnel headers), so it is useless through the tunnel or the LAN;
- is sent as `Authorization: Bearer <key>` and is not derived from `SESSION_SECRET`.

Delete the file to revoke it at once (NewsMap makes a new one at the next start), or
set `NOVA_NOTES=false` to turn it off. Nova used to sign her own session from
NewsMap's `.env` instead; that no longer works.
- A signed-in browser on the public name reaches every signed-in route (admin,
  notes, clipboard, desktop tools, vault). Remove `LOGIN_REMOTE` and restart to
  close it again; sessions made there stop working at once.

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
Changing `SESSION_SECRET` invalidates every session. These runtime files
and the downloaded executables are excluded from Git.
