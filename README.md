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
[![Live demo](https://img.shields.io/badge/Live%20demo-news.spherein.space-d97757)](https://news.spherein.space)

<img src="docs/screenshot.png" alt="NewsMap: live AI-curated world news map with layers panel and live feed" width="100%" />

</div>

> [!NOTE]
> **Live demo: [news.spherein.space](https://news.spherein.space)**. Explore the live map without an API key; it runs on my own server and API usage. Your browser solves a short automatic check before the map opens. The demo shows the public map only: sign-in and the personal add-ons are turned off there. To run your own copy, follow the [Quick start](#quick-start).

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
| **Cheap to run** | A two-stage Claude pipeline with compact prompts and a hard daily budget (default **$2.50 a day**). Past the budget, calls go to free NVIDIA models through [OmniRoute](#routing-through-omniroute-free-models). |

---

## How it works

```mermaid
flowchart LR
    A["4,000+ sources<br/>RSS · Telegram · Google News<br/>USGS · GDACS · officials"] --> B["Scheduler<br/>tiered polling, dedupe"]
    B --> C["Stage 1 · Claude Haiku<br/>fast headline screen"]
    C --> D["Desk · Claude Haiku<br/>score, rewrite, geocode, cluster"]
    D --> E["Event store<br/>one pin per incident"]
    E -- "Server-Sent Events" --> F["Live map and feed"]
    G["Flights · Military · Ships"] --> F
```

1. **Ingest.** Sources are polled in tiers: wire services and breaking-news channels every 60 seconds, major world desks every 3 minutes, and a wide net of thousands of regional outlets every 10–30 minutes. Failing feeds back off automatically.
2. **Screen.** A cheap, fast model (Claude Haiku) reads every headline and drops the noise: sports, product launches, celebrity news.
3. **Desk.** Headlines that pass go to Claude Haiku in batches, along with the stories already on the map. For each item the model returns a structured verdict: newsworthiness score, category, severity from 1 to 5, a rewritten English headline and summary, coordinates, and whether it updates an existing event.
4. **Review.** Claude Sonnet checks the pins and wording of the top stories, and every pin a fallback model placed.
5. **Cluster.** Several outlets reporting the same incident become one event that moves from *new* to *developing* to *confirmed* as independent sources corroborate it. Statements from governments and state media are labeled as claims, never treated as fact.
6. **Stream.** Events are pushed to the browser in real time over Server-Sent Events.

Earthquakes (USGS M5+) and disaster alerts (GDACS) arrive with coordinates and go straight onto the map without a model call.

---

## Quick start

**Requirements:** Node.js 18 or later, and an [Anthropic API key](https://console.anthropic.com).

```bash
git clone https://github.com/jacob-dash/NewsMap.git
cd NewsMap
npm install
cp .env.example .env     # then set OMNIROUTE_API_KEY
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

### Work board

When you're signed in, the anime bar has two buttons next to **Notes**. Each opens a pop-up like the Notes one:

- **Board:** Backlog, To Do, In Progress and Done columns. Drag a card between or within columns. Ctrl+arrow keys move the focused card. Click a card to edit it, move it, set a due date or delete it. Right-click a card (or press Shift+F10 on it) for a short menu: Edit, Send to Claude, Move to another column, Remove due date and Delete. The + at the top adds a card.
- **Calendar:** a month view of the cards that have a due date. To set or change a date, drag a card onto a day. Drag it onto the "No due date" tray to clear the date. Double-click a day to add a card due that day.

The board keeps its own cards, encrypted in a separate record (`board.json`, sealed with the notes key). They are not notes. To put a note on the board, use the board button in the note's toolbar; press it again to take it off. The card starts in Backlog with a copy of the note's title and text. After that the card and the note are edited separately, and taking the card off the board leaves the note alone. A small note icon marks such cards, and the notes list marks the notes that are on the board.

**Send to Claude** hands the card to Nova, who starts a T3 Code thread with its title and text and tells you when it finishes. NewsMap never calls Claude for this itself. The thread runs on Opus 5.5 unless the card's text (or the note it was copied from) says otherwise: a line such as `model: sonnet 5.5`, or a phrase such as "use Fable". A line such as `project: Flights` picks the T3 Code project (otherwise "No project"). Those lines are left out of the message. The menu item shows the model, and it takes two clicks.

The first time the board starts, it takes over any notes that the old note-based board had moved out of Backlog or given a due date. Those notes keep their text.

<details>
<summary><b>Adding, moving, editing, completing and removing tasks from another program (Nova)</b></summary>

These calls take Nova's notes key (`server/notes-key.js`) as `Authorization: Bearer <key>`, or the owner's session. The key works only from this PC. A request through the tunnel, the LAN or the cluster ports is refused. POSTs need a JSON body (`{}` when there is nothing to send).

| Call | Body | Answer |
|---|---|---|
| `GET /api/board` | none | `{ "columns": [{ "id", "name" }], "tasks": [card, ...] }` |
| `POST /api/board/tasks` | `{ "title": "Renew passport", "column": "To Do", "due": "2027-01-10", "body": "optional text" }` or `{ "noteId": "<note id>" }` | `201` and the new card |
| `POST /api/board/tasks/<id>/complete` | `{}` | the card, now in Done |
| `POST /api/board/tasks/<id>/edit` | any of `{ "column": "In Progress", "title": "...", "body": "...", "due": "2027-01-10" }` | the changed card |
| `POST /api/board/tasks/<id>/remove` | `{ "title": "<the card's current title>" }` | the card that was removed |

- `title` is required unless `noteId` is given. `noteId` copies that note onto the board; a note already on it returns its existing card.
- `column` is optional. It defaults to To Do, or to Backlog for a note. It accepts `backlog`, `todo`, `inprogress` and `done`, or names such as "To Do" and "In progress".
- `due` is optional: `YYYY-MM-DD`, or empty for none.
- A card is `{ "id", "title", "body", "column", "due", "rank", "doneAt", "noteId", "createdAt", "updatedAt" }`. `rank` orders the cards within a column, and `noteId` is `null` unless the card came from a note.
- Errors are `400` for a bad field, `404` for an unknown id and `401` without the key or a session. Each comes with `{ "error": "..." }` explaining it.
- `/edit` takes only `column`, `title`, `body` and `due` (empty `due` clears it); other fields are ignored, and a body with none of the four is a `400`. Moving a card into Done stamps `doneAt`; moving it out clears it.
- `/remove` deletes that one card for good and answers with it. The body must carry the card's current `title`; anything else is a `409` and nothing is deleted, so a call made from a stale read cannot remove a card that has since been renamed. A note the card came from is kept.
- The key cannot change the order of cards or use `DELETE`. The signed-in page does that with `PUT` and `DELETE /api/board/tasks/<id>`.

```sh
curl -s http://127.0.0.1:<port>/api/board/tasks -H "Host: localhost:3000" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"title":"Renew passport","column":"todo","due":"2027-01-10"}'
```

`<port>` is the node port (3001 by default), with `Host: localhost:3000`. Nova's NewsMap module (`newsmap.py`) already sends both, the same way it does for notes.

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

- **Two-stage cascade.** Claude Haiku screens every headline as one short line. Only the shortlist reaches the desk.
- **Compact answers.** Items and events are named by short numbers, not 40-character ids, and the screen and desk list only what they keep. Output costs five times input, so most of the saving is there.
- **Daily budget.** Every Claude call is priced at API list rates, also when it runs on the Claude plan through the Claude Code CLI. Today's spend is checked before each call: translation, the merge check, locate and stream-wall picks move to the gateway at `CLAUDE_EXTRA_DAILY_USD` ($2.00), the Sonnet review stops at `CLAUDE_SMART_DAILY_USD` ($2.00), the screen and desk move to the OmniRoute gateway at `CLAUDE_DAILY_USD` ($2.50), and the morning brief keeps Claude up to `CLAUDE_BRIEF_DAILY_USD` ($3.00). The day is the UTC day.
- **Models per job.** Haiku for the screen, desk, merge check, translations and the stream wall; Sonnet for the review; Opus for the morning brief, once a day.
- **Local first.** Near-duplicate headlines are merged locally, and a story that's already on the map is attached as a corroborating source without another model call.
- **Multilingual pre-filter.** Wide-net items must pass a keyword filter covering about 30 languages before any API call.
- **Hard caps.** Hourly limits on wide-net and desk items put a ceiling on the bill.
- **Usage ledger.** `/admin` shows tokens, calls and estimated cost per stage for today, yesterday and the last 7 days, plus a monthly projection.

With the full source list the pipeline stays under the $2.50 budget on most days (see `/admin` for the live figure).

### Routing through OmniRoute (free models)

For a linked local worker instead, set `LLM_PROVIDER=sphere`, `CLAUDE_MODE=off`,
`SPHERE_BASE_URL=https://mcp.spherein.space/v1`, and
`SPHERE_MODEL=newsmap-worker/newsmap-qwen35-9b`. Set `SPHERE_KEY_FILE` to a protected file outside the
repository containing a Sphere API key (a `Bearer ` prefix is accepted). Do not commit that file.
This overrides every inference tier, including pin review and the morning brief, and never falls back to Claude
or another registered model. Requests run one at a time with thinking disabled and an 85-second deadline.
The default 8,192-token context uses smaller batches and fewer active events in the desk prompt; optional
stream-wall decisions use text rather than image frames. Coordinate validation and geocoding remain active.
The same worker reviews its own pins, so this does not establish accuracy equivalent to the former Sonnet review.
An offline worker causes retries/backoff. To restore the previous routing, remove `LLM_PROVIDER=sphere` and
restore the previous `CLAUDE_MODE`, then restart. Verify the real worker separately with
`node scripts/sphere-smoke.mjs` (`SPHERE_KEY_FILE` must be set in the shell); it uses an isolated in-memory store.

NewsMap falls back to a local [OmniRoute](https://github.com/cheaper-inference/OmniRoute) gateway when the day's Claude budget is spent or a Claude call fails, so free providers do the work. It works well on **NVIDIA's free API** ([build.nvidia.com](https://build.nvidia.com)). That API allows about 40 requests a minute and publishes no daily token cap. NewsMap averages about 3 calls a minute, roughly 20M tokens a day.

**Setup (Windows)**

1. Install the gateway with `npm install -g omniroute`. It needs Node 22.22.2 or newer. If your system Node is older, unzip a portable Node 22 into `%LOCALAPPDATA%\omniroute-node`; `scripts/start-omniroute.ps1` finds it there, or uses the path in `OMNIROUTE_NODE`. Your system Node stays as it is.
2. Lock it down in `%USERPROFILE%\.omniroute\.env`:
   ```
   OMNIROUTE_SERVER_HOST=127.0.0.1
   APP_BIND_HOST=127.0.0.1
   REQUIRE_API_KEY=true
   JWT_SECRET=<random>
   API_KEY_SECRET=<random>
   INITIAL_PASSWORD=<random>
   ```
3. Run `scripts/start-omniroute.ps1` and open `http://localhost:20128`. Add your NVIDIA key under **Providers** and create an API key for NewsMap under **API Keys**.
4. Create two combos (fallback chains):
   ```
   omniroute combo create newsmap-screen --strategy priority --models "nvidia/nvidia/nemotron-3-ultra-550b-a55b,nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b"
   omniroute combo create newsmap-desk   --strategy priority --models "nvidia/nvidia/nemotron-3-ultra-550b-a55b,nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b"
   ```
5. In `.env`:
   ```
   OMNIROUTE_API_KEY=<the key from step 3>
   OMNIROUTE_BASE_URL=http://127.0.0.1:20128
   TRIAGE_MODEL=newsmap-desk
   STAGE1_MODEL=newsmap-screen
   DESK_MODEL_WIDE=newsmap-screen
   ```
   These name the gateway models used past the Claude budget. Restart with `npm run restart`. `ANTHROPIC_API_KEY` is used only with `CLAUDE_MODE=api`, so it can stay in `.env` for other tools.

**What changes on the gateway path** (all in `server/llm.js`)

- Calls go to OmniRoute's Anthropic-compatible `/v1/messages` endpoint. The background launcher (`scripts/run-server.ps1`) starts OmniRoute before the server.
- OmniRoute drops Anthropic's structured-output schema when it translates a request for another provider. NewsMap writes the JSON Schema into the system prompt instead and reads the reply leniently: code fences or text around the JSON are fine.
- Nemotron writes its reasoning into the output, which overran the token limits sized for Claude. Reasoning is off for every stage except the main desk (`TRIAGE_MODEL`). OmniRoute lets an `effort` setting override "reasoning off", so `effort` is removed whenever reasoning is off. Token limits are tripled, up to 32k.

**Tested NVIDIA models** (a batch of 80 headlines, December 2026)

| Model | Result |
|---|---|
| `nemotron-3-ultra-550b-a55b` | Valid JSON in about 30 s. The default for both combos. |
| `nemotron-3.5-super-vl-120b-a12b` | Valid, but needs about 9,000 output tokens per 80 items. Used only as the fallback. |
| `nemotron-3.5-lightning-30b-a3b` | Ran out of output tokens while reasoning. |
| `poolside/laguna-xs-2.1` | Fast, but left items out. |
| `openai/gpt-oss-20b`, `google/gemma-4-31b-it`, `meta/muse-glimmer-30b` | Retired by NVIDIA (HTTP 410). |

**Caveats**

- Nemotron judges, geocodes and clusters less well than Sonnet and Haiku.
- NVIDIA describes its free API as being for development and prototyping, so it could throttle you or change the terms.
- When a Claude call fails, Claude is set aside for 2 to 30 minutes and the gateway takes the calls. When the gateway fails too, triage pauses and retries.
- `/admin` prices only Claude models, so gateway calls show tokens but no cost.
- When a provider fails, OmniRoute can answer a call with a model from a different provider.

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

- No sign-in of its own (no password, no OAuth app, no session cookie): admin is this PC itself (localhost and the
  desktop app), or the spherein.space gateway's signed-in owner (its signed `X-Sphere-Auth` header, for the account
  ids in `ADMIN_GITHUB_IDS`)
- Strict CSP, CSRF protection, Host header validation and no stack traces in responses

Never expose the server publicly without setting `PUBLIC_URL` and, behind a proxy, `TRUST_PROXY`.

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

- The last 72 hours of events persist in `data/state.json`, so a restart doesn't re-flood the map. Older events move to a searchable daily archive. Its search lists the events with every word as typed, newest first, then up to 50 of the nearest: most of the words, in any form (PostgreSQL full text, no model). "similar" in an event's popup searches with its headline.
- Every event has a permanent link at `/e/<id>`, with preview tags for sharing.
- `/api/health` returns 200 while feeds are polling and triage keeps up, and 503 otherwise, which suits an uptime probe.
- Daily logs are written to `data/logs/`.

</details>

---

## Configuration

All settings live in `.env`. See [`.env.example`](.env.example) for the full annotated list. The most useful ones:

| Variable | Purpose |
|---|---|
| `CLAUDE_MODE` | `cli` (default: the Claude Code CLI on the Claude plan), `api` (uses `ANTHROPIC_API_KEY`, billed), or `off` |
| `CLAUDE_DAILY_USD` / `CLAUDE_EXTRA_DAILY_USD` / `CLAUDE_BRIEF_DAILY_USD` / `CLAUDE_SMART_DAILY_USD` | Daily Claude budget for the screen and desk, the side jobs (translate, merge, locate, stream wall), the morning brief and the Sonnet review (2.50 / 2.00 / 3.00 / 2.00) |
| `CLAUDE_FAST_MODEL` / `CLAUDE_DESK_MODEL` / `CLAUDE_SMART_MODEL` / `CLAUDE_BRIEF_MODEL` | Claude models per job (Haiku / Haiku / Sonnet / Opus) |
| `OMNIROUTE_API_KEY` / `OMNIROUTE_BASE_URL` | The fallback gateway (see [Routing through OmniRoute](#routing-through-omniroute-free-models)) |
| `TRIAGE_MODEL` / `STAGE1_MODEL` / `DESK_MODEL_WIDE` | Gateway models for the desk, the screen and the wide-net desk lane |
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
