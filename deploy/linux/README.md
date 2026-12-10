# NewsMap pipeline on Linux

The Windows NewsMap is two things: the **news pipeline** (ingest, triage, morning brief, the only writer of the public
feed in PostgreSQL: table `event_wire` and kv row `public:status`) and the owner's **desktop agent** (notes, clipboard,
desktop panel, Stream/Market Wall, window titles, the local key, and the keep-alive of Nova, the Discord bridge, the
vault engine, the anime site and the T3 pin watcher). This kit runs the first on Ubuntu 24.04 as the systemd service
`sphere-newsmap`. news.spherein.space itself stays the public tier in k3s, which reads the feed from PostgreSQL and
passes signed-in and non-GET requests to this server.

## Roles

`NM_ROLE` picks what a copy is (server/config.js):

| | `full` (default on Windows) | `pipeline` (default elsewhere) |
|---|---|---|
| ingest, triage, brief, geocheck, translation, layers (traffic, context, elections, happenings) | yes | yes |
| publisher (`event_wire`, `public:status`), admin page and API, archive, SSE | yes | yes |
| AniList routes (`/api/anime/*`), anime calendar | yes | yes |
| AniList watch detection (window titles, `/api/anime/now*`) | yes | no |
| vault proxy (`/vault`, `vault.<domain>`) | with `VAULT_DIR` | with `VAULT_ENGINE_URL` (or `VAULT_DIR`) |
| vault engine keep-alive | yes (`VAULT_KEEPALIVE` defaults on) | no (defaults off; the engine is its own service) |
| notes, clipboard, desktop panel, walls, local key, netguard, tunnel watch, site watch, activity log, mute key | yes | no: their routes answer 404 `Not available on this server (NM_ROLE=pipeline)` |
| keep-alive of Nova, Discord bridge, anime site, T3 pin watcher | yes | no (one log line says so) |
| "this PC" (a loopback request with a loopback Host is the owner) | yes | no (`NM_LOCAL_OWNER=false`): the owner signs in through the gateway |
| OmniRoute started/stopped on demand | yes (PowerShell script) | no: taken as always up at `OMNIROUTE_BASE_URL` |

The desktop-only routes are `/api/clipboard`, `/api/desktop`, `/streamwall`, `/marketwall`, `/api/notes`,
`/api/local-session`, `/api/netguard`, `/api/schedule`, `/api/vault/browsers`, `/api/anime/now`.

## Build and install

Needs Node 22+ (`node`, `npm` on PATH), `rsync`, `curl`, and a reachable PostgreSQL with database and role `newsmap`.

```sh
git clone <NewsMap repo> /root/src/newsmap && cd /root/src/newsmap
sudo deploy/linux/install.sh            # copies to /opt/sphere/newsmap, npm ci --omit=dev, Anubis, user, unit
sudoedit /etc/sphere/newsmap.env        # fill in (see below)
sudo systemctl enable --now sphere-newsmap
journalctl -u sphere-newsmap -f
```

`install.sh` is idempotent: re-run it after a `git pull` to update the code (dependencies are reinstalled only when
`package-lock.json` changed), then `sudo systemctl restart sphere-newsmap`. Options: `--start` (enable and start),
`--enable`, `--prefix DIR`, `--no-anubis`, `--anubis-tarball FILE` (offline). It never overwrites
`/etc/sphere/newsmap.env` and never starts anything without `--start`.

Layout: code `/opt/sphere/newsmap` (root-owned, read-only to the service), data `/var/lib/sphere/newsmap` (user
`newsmap`, mode 750: `cluster.key`, `anubis-key.hex`, `anilist.json`, `settings.env`, the Claude CLI's home in
`home/`), settings `/etc/sphere/newsmap.env` (root, 600), logs in the journal (Anubis's output too; no log files under
systemd, `NM_LOG_FILES=true` brings back the daily files in `logs/`).

Anubis 1.28.2 (linux-amd64) is fetched by `install-anubis.sh` and checked against a pinned SHA-256
(`69fa671d...fe13`); it runs as a child of the node process (`NM_GATEWAY=self`), restarted with backoff, and dies with
the unit's cgroup. `ANUBIS_BIN` points at another binary. Its metrics bind `127.0.0.1:9090` (also in
`security/anubis-policy.json`): keep that port free.

Ports (same as Windows, all 127.0.0.1): edge 3000 -> Anubis 3002 -> node 3001; cluster edge 3010, cluster node 3011.

## Settings (`/etc/sphere/newsmap.env`)

`newsmap.env.example` here has every key the service needs, with comments; `.env.example` in the repo root lists all
settings. The ones that matter on Linux:

- `NM_ROLE=pipeline`, `NEWSMAP_DATA_DIR=/var/lib/sphere/newsmap`, `NEWSMAP_SETTINGS_FILE=/var/lib/sphere/newsmap/settings.env`
  (the server saves a generated `SESSION_SECRET` and the MyFigureCollection user there; the code folder is read-only).
- `NEWSMAP_DATABASE_URL` (or `NEWSMAP_PG_ENV_FILE` = a file with a `DATABASE_URL=` line): the **direct** address,
  not PgBouncer (session advisory lock, LISTEN). For the sphere cluster: `sslmode=verify-full&sslrootcert=<CA file>`;
  use `127.0.0.1` rather than `localhost` (libpq-style clients try IPv6 first).
- `SPHERE_AUTH_PUBLIC_KEY_FILE`: the gateway's Ed25519 public key (Windows: `%LOCALAPPDATA%\sphere-auth\signing.pub`).
  Without it no gateway sign-in verifies (the copy in `server/sphere-auth.js` is generated from auth-spherein-space;
  do not edit it).
- `ADMIN_GITHUB_IDS`, `VAULT_GITHUB_IDS`, `PUBLIC_URL=http://localhost:3000`, `PUBLIC_HOSTS=news.spherein.space,vault.spherein.space`.
- Models: `CLAUDE_MODE` = `cli`, `api` or `off` (see below); `OMNIROUTE_BASE_URL` / `OMNIROUTE_API_KEY` for the fallback.
- `VAULT_ENGINE_URL` (default `http://127.0.0.1:8765`) and `VAULT_HOST` when the DoujinVault engine runs as its own
  service. That service needs `VAULT_GATE_SECRET` = `SESSION_SECRET=<value> node scripts/vault-gate-secret.mjs`
  (derived from NewsMap's `SESSION_SECRET`; NewsMap passed it to the engine itself when it started it).
- `INGEST=false` polls no source; `TRAFFIC`, `CONTEXT`, `ELECTIONS`, `HAPPENINGS`, `ANIME`, `DIGEST`, `GEO_CHECK`
  `=false` turn single features off.

## Claude model calls

`server/llm.js` calls Claude first, within daily budgets priced at API rates, then falls back to OmniRoute.

- **CLI mode** (`CLAUDE_MODE=cli`, the default): runs `claude -p` on the owner's Claude plan. The CLI must be
  installed and signed in **for the service user**, whose home is `/var/lib/sphere/newsmap/home`:
  `sudo -u newsmap -H bash -c 'curl -fsSL https://claude.ai/install.sh | bash'` puts it in `~/.local/bin` (where
  NewsMap looks; or set `CLAUDE_CLI`), then `sudo -u newsmap -H /var/lib/sphere/newsmap/home/.local/bin/claude` and
  `/login` once. The child gets no `ANTHROPIC_*`/`CLAUDE*` variables and none of the names in the env examples, so it
  never bills an API key and never sees NewsMap's secrets. Each call is a 200-300 MB process for a few seconds
  (`CLAUDE_CLI_CONCURRENCY`, default 2). Not installed or not signed in: triage falls back to OmniRoute, then the
  keyword heuristic, and `/api/status` `llm` says why.
- **API mode** (`CLAUDE_MODE=api`): `ANTHROPIC_API_KEY` in the env file; billed per token (prompt caching on the
  fixed parts, about $0.25/day expected). No CLI needed.
- `CLAUDE_MODE=off`: no Claude; OmniRoute if configured, else the heuristic.

OmniRoute is not started on demand on Linux (Windows uses `scripts/start-omniroute.ps1`). Run it as its own service
on 127.0.0.1:20128 with its 512 MB heap cap, or point `OMNIROUTE_BASE_URL` at another host.

## One writer

The pipeline holds a PostgreSQL session advisory lock for as long as it runs. A second copy (the Windows NewsMap, or
a second Linux one) connects, logs `another pipeline holds the writer lock; waiting` once a minute and does not listen
until the lock is free. **Stop the Windows pipeline before starting this one** (or it is this copy that waits): the
Windows task `NewsMap` runs the pipeline and the desktop agent together, so stopping it also stops Nova's keep-alive,
the Discord bridge, the vault engine and the desktop routes on Windows. If the database drops, the lock is taken again
on reconnect; if another copy took it meanwhile, this one exits (and systemd restarts it into the waiting state).

## The cluster's way in, AniList and the vault

The k3s pods call NewsMap on its cluster ports, where nothing is ever the owner: the anime pod and the gateway's API
connectors send `X-NewsMap-Cluster: <key>` to the node port (3011, `Host: localhost:3000`), which opens only
`/api/anime/*` and GETs of `/api/status|events|archive|digest`; the public tier passes signed-in requests to the
cluster edge (3010). These stay with the pipeline on Linux, AniList included (NewsMap is the only AniList client;
watch detection, which reads Windows window titles, is the one part that does not come along).

- Key: `/var/lib/sphere/newsmap/cluster.key` (made at first start, 600). Sync it to secret `newsmap-cluster` as on
  Windows (`sync-newsmap-cluster-key.sh` reads the Windows path today: point it at this file), or copy the Windows
  `data\cluster.key` over before the first start so the pods' secret stays valid.
- Where the pods reach this host from: `NM_CLUSTER_BIND` (default `127.0.0.1`, for a hostlink-style forwarder like
  today's HAProxy/ssh tunnel) is the address both cluster ports listen on; `NM_CLUSTER_PEERS` (IPs or CIDRs) lets
  callers from that network present the key (loopback always may). For k3s on this same host without a forwarder:
  `NM_CLUSTER_BIND=10.42.0.1` (the node's `cni0` address, present only after k3s starts: order the unit
  `After=k3s.service`), `NM_CLUSTER_PEERS=10.42.0.0/16`, and point the anime pod's NewsMap URL, the gateway's
  `apiSources.newsmap` and the public tier's upstream at `10.42.0.1:3011` / `:3010` (the anime pod's NetworkPolicy
  `anime-egress` allows only `10.77.0.1:3001` today). With `0.0.0.0`, firewall 3010/3011 from the LAN.
- Vault: the pipeline proxies `/vault` and `vault.spherein.space` to `VAULT_ENGINE_URL`, unlocking with the gate
  secret above. The "add from open browser tabs" button reads Windows browser profiles and is off here.

## What to carry over from the Windows PC

| What | Windows | Linux |
|---|---|---|
| settings | `NewsMap\.env` (keys: OpenSky, AISstream, Ticketmaster, AniList client, OmniRoute, `ADMIN_GITHUB_IDS`, `VAULT_*`, `SESSION_SECRET`, budgets) | `/etc/sphere/newsmap.env` (copy the values, not desktop-only keys like `NOVA_DIR`, `DESKTOP_DIR`, `NETGUARD_*`, `TUNNEL_TASK`, `*_TASK`) |
| database address | `Infrastructure\data\sphere-k8s\secrets\newsmap.env` + `pg-ca.crt` | `NEWSMAP_DATABASE_URL` + the CA file (e.g. `/etc/sphere/pg-ca.crt`) |
| gateway public key | `%LOCALAPPDATA%\sphere-auth\signing.pub` | `SPHERE_AUTH_PUBLIC_KEY_FILE` |
| cluster key | `NewsMap\data\cluster.key` | `/var/lib/sphere/newsmap/cluster.key` (owner `newsmap`, 600) |
| Anubis signing key | `NewsMap\data\anubis-key.hex` | `/var/lib/sphere/newsmap/anubis-key.hex` (optional: a new key only makes open pages re-check once) |
| AniList token | `NewsMap\data\anilist.json`, sealed with DPAPI | run `node scripts\export-secret.mjs data\anilist.json anilist.plain.json` on Windows, copy to `/var/lib/sphere/newsmap/anilist.json` (owner `newsmap`, 600), delete the plain copy; or reconnect AniList from the admin page (the redirect URL must match the AniList client's) |
| data | everything else is already in PostgreSQL (db `newsmap`) | nothing to copy |

Not carried over (desktop only): `notes.key` (notes stay on Windows), `notes-api.key`, `local-session.key`, Nova's and
the bridge's files, `data\tools\` (Windows Anubis and nm-helper builds).

## Operating

- Restart: `sudo systemctl restart sphere-newsmap` (SIGTERM: the store's last save, then exit 0; `npm run restart`
  is the Windows way). Logs: `journalctl -u sphere-newsmap`.
- Health: `curl http://127.0.0.1:3000/api/health` (`{"ok":true}`, 503 with problems); on the node port send
  `Host: localhost:3000`. Full status: `/api/status` with the cluster key on 3011, or signed in.
- Heap profile: `touch /var/lib/sphere/newsmap/heap-profile.request` (twice), as on Windows.
- Tests: `npm ci && npm run lint && npm test` (from a checkout, never with live data; `npm test` runs from a temp
  folder with an in-memory store). Two nm-helper tests skip off Windows.
- Git hooks: `git config core.hooksPath .githooks` (POSIX sh: lint, then the tests) works the same on Linux; re-run
  the privacy guard's `install` afterwards if it is used on that machine.
