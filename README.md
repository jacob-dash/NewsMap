<div align="center">

<img src="public/icons/icon-192.png" width="96" alt="NewsMap icon" />

# NewsMap

**A live, AI-curated world map of what's happening right now, with an anime tracker built in.**

NewsMap watches more than 4,000 news sources around the clock. Claude ranks every headline by importance and pins the ones that matter on a real-time map. The same map shows flights, military aircraft and ships moving around each story. NewsMap runs as a native Windows desktop app.

![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=nodedotjs&logoColor=white)
![Claude](https://img.shields.io/badge/AI-Claude-D97757?logo=anthropic&logoColor=white)
![Tauri](https://img.shields.io/badge/Desktop-Tauri%202-24C8DB?logo=tauri&logoColor=white)
![Leaflet](https://img.shields.io/badge/Map-Leaflet-199900?logo=leaflet&logoColor=white)
![Express](https://img.shields.io/badge/Server-Express%205-000000?logo=express&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-blue)

<img src="docs/screenshot.png" alt="NewsMap: live AI-curated world news map with layers panel and live feed" width="100%" />

</div>

> [!NOTE]
> **Hosted version coming soon.** Running NewsMap yourself requires your own Anthropic API key. I'm preparing a public hosted instance that runs on my own server and API usage, so anyone can explore the live map without setting up a key or paying for tokens. Until then, follow the [Quick start](#quick-start) to run it locally.

---

## Highlights

| | |
|---|---|
| **AI news desk** | Thousands of RSS feeds, Telegram channels and official government sources are polled continuously. Claude decides what's newsworthy, scores severity, writes a clean English headline, geolocates the story and merges duplicate coverage into one pin. |
| **Live traffic** | Civil flights (OpenSky), military aircraft (adsb.lol) and ships (AIS) move smoothly across the map. Each story shows what's in the air and at sea within 150 km of it. |
| **Context layers** | Wildfires, storm tracks, volcanoes, rocket launches, shipping chokepoints, GPS interference, submarine cables, military sites and public cameras. |
| **Elections and happenings** | Upcoming and live elections worldwide, plus what's on tonight in each city: concerts, club nights, sports, festivals. |
| **Anime tracker** | A weekly airing calendar with AniList sync. NewsMap detects which episode you're watching in your browser or media player and updates your progress automatically. |
| **Desktop app** | A lightweight Tauri shell with a tray icon, native notifications, start at login and remembered window size and position. |
| **Cheap to run** | A two-stage Claude pipeline, batching and hourly caps keep the whole news desk at about **$1–2 a day**. |

---

## How it works

```mermaid
flowchart LR
    A["4,000+ sources<br/>RSS · Telegram · Google News<br/>USGS · GDACS · officials"] --> B["Scheduler<br/>tiered polling, dedupe"]
    B --> C["Stage 1 · Claude Haiku<br/>fast headline screen"]
    C --> D["Desk · Claude Sonnet<br/>score, rewrite, geocode, cluster"]
    D --> E["Event store<br/>one pin per incident"]
    E -- "Server-Sent Events" --> F["Live map and feed"]
    G["Flights · Military · Ships"] --> F
```

1. **Ingest.** Sources are polled in tiers: wire services and breaking-news channels every 60 seconds, major world desks every 3 minutes, and a wide net of thousands of regional outlets every 10–30 minutes. Failing feeds back off automatically.
2. **Screen.** A cheap, fast model (Claude Haiku) reads every headline and drops the noise: sports, product launches, celebrity news.
3. **Desk.** Headlines that pass go to Claude Sonnet in batches, along with the stories already on the map. For each item the model returns a structured verdict: newsworthiness score, category, severity from 1 to 5, a rewritten English headline and summary, coordinates, and whether it updates an existing event.
4. **Cluster.** Several outlets reporting the same incident become one event that moves from *new* to *developing* to *confirmed* as independent sources corroborate it. Statements from governments and state media are labeled as claims, never treated as fact.
5. **Stream.** Events are pushed to the browser in real time over Server-Sent Events.

Earthquakes (USGS M5+) and disaster alerts (GDACS) arrive with coordinates and go straight onto the map without a model call.

---

## Quick start

**Requirements:** Node.js 18 or later, and an [Anthropic API key](https://console.anthropic.com).

```bash
git clone https://github.com/ru-dash/NewsMap.git
cd NewsMap
npm install
cp .env.example .env     # then set ANTHROPIC_API_KEY
npm start
```

Open **http://localhost:3000**.

> Without an API key, NewsMap still runs, but triage falls back to keyword rules and a small gazetteer, which is noticeably worse.

### Run it in the background (Windows)

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1
```

This registers a scheduled task that starts the server at logon with no window and restarts it if it crashes. Use `npm run restart` after changing `.env` or the code, and `scripts\uninstall-task.ps1` to remove the task.

---

## Desktop app

NewsMap is designed to be used as a desktop app. The `desktop/` folder contains a small [Tauri 2](https://v2.tauri.app) shell that wraps the local server in a native window:

- Frameless window that you drag by the feed toolbar, with size and position remembered between launches
- Tray icon with *Show/Hide*, *Reload*, *Always on top*, *Start at login* and *Quit*
- Native Windows notifications for watch-list alerts
- Single instance: launching it again focuses the existing window
- A friendly "server not running" screen that reconnects automatically

```bash
npm run desktop    # build, install, and relaunch the desktop app
```

Building it requires Rust (MSVC) and the Visual Studio C++ build tools. See [`desktop/README.md`](desktop/README.md) for details.

The site is also an installable PWA, with a mobile layout that uses a swipeable bottom sheet.

---

## Anime tracker

Click the logo at the top of the panel, or open `/#anime`, to swap the news map for a week of anime:

- **Airing calendar:** one column per day, with cover art, episode number, local air time and a countdown, all from AniList's public API.
- **AniList sync:** connect your account to see your list's status on every show. You can filter to *my shows*, step through progress and change status, and every change saves back to AniList.
- **Automatic watch detection:** inspired by [Taiga](https://github.com/erengy/taiga). NewsMap reads window titles from common browsers and media players (mpv, VLC, MPC). It parses titles such as `Frieren - Episode 5` or `[SubsPlease] Sousou no Frieren - 05.mkv`, matches them to your list across English, romaji and native titles, and updates your progress after you've watched for a while. Unlike Taiga, it needs no list of supported sites.

<details>
<summary><b>Setting up AniList</b></summary>

Create a client at [anilist.co/settings/developer](https://anilist.co/settings/developer) with the redirect URL `<PUBLIC_URL>/auth/callback`, then set `ANILIST_CLIENT_ID` and `ANILIST_CLIENT_SECRET` in `.env`. One account is shared by the whole app, and its token is stored locally in `data/anilist.json`.

</details>

---

## Map layers

<details>
<summary><b>Traffic: flights, military aircraft, ships</b></summary>

| Layer | Source | Key | Refresh |
|---|---|---|---|
| Flights | [OpenSky Network](https://opensky-network.org) | Optional (raises the quota) | 15 min anonymous, 90 s with an account |
| Military | [adsb.lol](https://adsb.lol) | None | 60 s |
| Ships | [aisstream.io](https://aisstream.io) | Free `AISSTREAM_API_KEY` | Live stream |

Between updates, aircraft and ships are dead-reckoned along their heading so motion stays smooth. Ships are colored by class (cargo, tanker, passenger, military, fishing). Aircraft that turn sharply at altitude get a highlight ring, which flags diversions, holding and avoidance. Hover or click anything to see its recent track. None of this uses Claude tokens.

</details>

<details>
<summary><b>Elections</b></summary>

Elections from 14 days ago to 60 days ahead, pulled from Wikidata (keyless, CC0). Markers are colored by status: upcoming, voting today, counting, or results in. Clicking a marker shows the election alongside related headlines already on the map.

</details>

<details>
<summary><b>Happenings and nightlife</b></summary>

What's on today and tonight, from [Ticketmaster Discovery](https://developer.ticketmaster.com) (free key), [Resident Advisor](https://ra.co) and Wikidata. When zoomed out, each city is a bubble sized by how much is going on. From zoom 9, it becomes one pin per venue with times, genres, prices and ticket links.

</details>

<details>
<summary><b>Context layers</b></summary>

Wildfires, storm tracks, volcanoes, rocket launches, shipping chokepoints, GPS interference, submarine cables, military sites and public cameras. All of them are keyless and none use Claude, and each one can be switched off individually in `.env`.

</details>

---

## Cost control

The news desk is built to be cheap without losing judgment:

- **Two-stage cascade.** Claude Haiku screens every headline in under 100 tokens. Only the shortlist reaches Claude Sonnet.
- **Trust lanes.** Wires, major outlets and official channels go to Sonnet. Low-trust wide-net items go to Haiku.
- **Local first.** Near-duplicate headlines are merged locally, and a story that's already on the map is attached as a corroborating source without another model call.
- **Multilingual pre-filter.** Wide-net items must pass a keyword filter covering about 30 languages before any API call.
- **Hard caps.** Hourly limits on wide-net and desk items put a ceiling on the bill.
- **Usage ledger.** `/admin` shows tokens, calls and estimated cost per stage for today, yesterday and the last 7 days, plus a monthly projection.

With the full source list, the pipeline runs at a few million tokens, about **$1–2 a day**.

---

## Sources

| Type | Count | Notes |
|---|---|---|
| Discovered RSS feeds | ~2,400 | Found by crawling OPML collections and about 6,000 news domains |
| Public Telegram channels | ~800 | Kept only if they have recent text posts |
| RSS directory | ~500 | Curated public directory |
| Regional feeds | ~280 | National outlets by country |
| Official and state sources | ~200 | Governments, militaries and state media, labeled as claims |
| Google News editions | ~70 countries | Top stories, event searches and country watches |
| USGS and GDACS | Live | Earthquakes and disaster alerts |

Grow the list yourself:

```bash
node scripts/discover-feeds.mjs      # crawl for new RSS feeds
node scripts/discover-telegram.mjs   # find active public Telegram news channels
node scripts/build-officials.mjs     # validate the official and state source list
```

Add your own feeds in `data/extra_sources.json`:

```json
[
  { "id": "my-feed", "name": "My Feed", "type": "rss", "url": "https://example.com/rss", "tier": 2, "trust": 2, "country": "US" },
  { "type": "telegram", "handle": "somepublicchannel", "name": "Some Channel (TG)", "tier": 1, "trust": 1 }
]
```

---

## Security

Admin pages, account connections and personal data are behind sign-in:

- Password stored as a salted scrypt hash, or Google/GitHub OAuth
- Single-use image CAPTCHA and per-IP and aggregate rate limits on sign-in
- HttpOnly, SameSite cookies; session revocation on password change
- Strict CSP, CSRF protection, Host header validation and no stack traces in responses

Generate a password hash with `node scripts/hash-password.mjs`. Never expose the server publicly without setting `PUBLIC_URL` and, behind a proxy, `TRUST_PROXY`.

---

## Development

```bash
npm run dev       # start the server with auto-reload
npm test          # unit tests
npm run lint      # ESLint (correctness, not style)
npm run smoke     # end-to-end smoke test against the running server
git config core.hooksPath .githooks   # pre-commit hook: lint and tests
```

<details>
<summary><b>Project structure</b></summary>

```
NewsMap/
├─ server/
│  ├─ index.js            # Express app, auth, SSE stream
│  ├─ ingest/             # tiered feed scheduler
│  ├─ triage.js           # Claude screening and desk pipeline
│  ├─ store.js            # events, clustering, archive
│  ├─ traffic.js          # flights, military, AIS
│  ├─ anime.js            # AniList calendar, sync, watch detection
│  └─ routes/             # API routes per feature
├─ public/                # front end (Leaflet, no build step)
├─ desktop/               # Tauri 2 desktop shell
├─ data/                  # source lists (runtime state is git-ignored)
├─ scripts/               # source discovery, Windows task helpers
└─ test/                  # unit and smoke tests
```

</details>

<details>
<summary><b>Persistence and the API</b></summary>

- The last 72 hours of events persist in `data/state.json`, so a restart doesn't re-flood the map. Older events move to a searchable daily archive.
- Every event has a permanent link at `/e/<id>`, with preview tags for sharing.
- `/api/health` returns 200 while feeds are polling and triage keeps up, and 503 otherwise, which suits an uptime probe.
- Daily logs are written to `data/logs/`.

</details>

---

## Configuration

All settings live in `.env`. See [`.env.example`](.env.example) for the full annotated list. The most useful ones:

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Enables Claude triage (required for good results) |
| `TRIAGE_MODEL` / `STAGE1_MODEL` | Models for the desk and the screening stage |
| `MIN_SCORE` | Newsworthiness threshold for the map (0–100) |
| `AISSTREAM_API_KEY` | Enables live ship tracking |
| `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` | Faster flight updates |
| `TICKETMASTER_API_KEY` | Enables Happenings |
| `ANILIST_CLIENT_ID` / `ANILIST_CLIENT_SECRET` | AniList sync |
| `TRAFFIC`, `ELECTIONS`, `HAPPENINGS`, `CONTEXT`, `ANIME` | Turn whole features on or off |

---

## License

[MIT](LICENSE)

<div align="center">
<sub>Built with Claude, Leaflet, Express and Tauri.</sub>
</div>
