# NewsMap

A dark-mode, live world-news map. Think Liveuamap, but global and automatic: ~220 feeds (RSS, public Telegram channels, USGS earthquakes, GDACS disaster alerts) are polled continuously, every new headline is triaged by Claude (newsworthy or not, category, severity, where it happened, is it an update to something already on the map), and the result streams to the browser in real time.

## Run

```bash
npm install
npm start
```

Copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY`, then open http://localhost:3000. All configuration lives in `.env`; restart after changing it. To keep the server running on Windows without a terminal open, `powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1` registers a Scheduled Task "NewsMap" that starts it at logon with no window and relaunches it ten seconds after any crash (output in `data/server.log`, the previous run in `data/server.prev.log`). After editing `.env` or the code run `scripts\restart-task.ps1`; `scripts\uninstall-task.ps1` removes the task and stops the server. The app's `.claude/launch.json` "newsmap" preview attaches to this server; "newsmap-dev" starts one by hand when the task is not installed. Without a key the app still runs, but triage falls back to keyword heuristics and a small gazetteer, which is noticeably worse.

## How it works

```
sources.js  ──►  ingest/scheduler.js  ──►  store.queue  ──►  triage.js  ──►  store.events  ──►  SSE  ──►  public/app.js
(220 feeds)      poll by tier, dedupe        (new items)       Claude batch       clustered            live map + feed
                                                               (or heuristic)     events
```

- **Tiers.** Tier 1 (wires, breaking, conflict trackers, Telegram) polls every 60 s, tier 2 (major world desks) every 3 min, tier 3 (the public RSS directory wide net) every 10 min. A failed fetch is retried once a moment later (resolver hiccups under load are the usual cause), bot shields get a second try through curl with a browser user agent, and sources that keep failing back off, doubling up to an hour. `/admin` shows each source as ok, retrying (one miss after working), failing (two or more in a row) or dead (never worked; parked and re-checked once a day), with a retry button.
- **Triage.** Items are batched (up to 30) and sent to Claude with the list of currently active events. The model returns a structured verdict per item: `newsworthy`, `score` 0-100, `category`, `severity` 1-5, rewritten English headline + summary, location with lat/lon and a precision level, and an `event_id` if the item belongs to an existing event. Items under `MIN_SCORE` are dropped. Everything shown is in English: the desk writes headlines and summaries in English, and the raw outlet titles in the source list, keyword-mode headlines and happenings names are translated by `STAGE1_MODEL` in batches (the original stays in the link's hover text), cached in `data/translations.json` so each string is paid for once (stage `translate` in the ledger, a few cents a day). An event's time (feed order, "just now", the hours window) is that of its last development, meaning a new headline from the desk; a further outlet repeating the story is attached as a source without moving the event. Near-identical headlines are merged locally before they ever reach the API. Items are batched for cost (a stage runs when it has `STAGE1_MIN_BATCH` / `DESK_MIN_BATCH` items or its oldest item has waited `STAGE1_MAX_WAIT_SECONDS` / `DESK_MAX_WAIT_SECONDS`), so a fresh article reaches the map within about a minute at busy times and up to four minutes when little is happening.
- **Direct sources.** USGS quakes M5+ and GDACS orange/red alerts come with coordinates and go straight onto the map without an API call.
- **Geocoding.** Claude supplies coordinates; they are sanity-checked against country centroids and, for city/region precision, refined with Nominatim (1 req/s, cached in `data/geocache.json`).
- **Events.** One pin per incident. More outlets reporting the same incident raise `sourceCount` and move the status from `new` → `developing` → `confirmed` (3 sources, or 2 with a wire/public broadcaster). Updates are kept as a timeline in the popup.
- **Front-end.** Leaflet with a keyless Esri dark basemap, no build step. Pins carry a glyph chosen from the event's wording (earthquake, drone, ship, protest, election...) with the category as fallback; the same glyph appears in the feed, legend and toasts. Live feed that holds new items while you are scrolled down, toasts for severity 3+, unread count in the tab title, category legend (shift-click to solo), severity slider, time window, search. The map never zooms out past one world: the minimum zoom is whatever keeps a single world copy as tall as the view.
- **Firefox and LibreWolf.** Gecko browsers composite shadowed markers and full-size canvases more slowly than Chromium, and fingerprinting protection coarsens timers, so the page switches to a lite mode there (no marker shadows or rings, lower traffic caps, slower dead-reckoning redraws, no drag inertia when timers are coarse). Force it anywhere with `localStorage.setItem('nm.lite','on')`. Open `/?perf=1` in a browser that feels slow and the server logs a `[perf]` line with pin redraw, traffic draw and pan frame timings, also written to `data/perf-last.json`.
- **Feed width.** On a desktop the feed is 34% of the window, between 320 and 480 px, so it scales with browser zoom and narrow windows. Drag its left edge to set your own width (remembered per browser); double-click the edge to go back to the default. When the panel is narrow the toolbar wraps onto two rows.
- **Phones.** Under 900 px wide the feed becomes a bottom sheet: tap the handle to cycle peek / full / minimal, or swipe it. The Layers panel starts collapsed, popups fit the screen, and the page is installable (manifest + icons + a small service worker that serves the shell offline). Add it to the home screen from the browser menu and it opens full-screen like an app.
- **Admin and login.** Admin data, the connected AniList list, watcher details and all account changes require login. Use `ADMIN_PASSWORD_HASH` generated with `node scripts/hash-password.mjs`, or Google/GitHub OAuth with `ADMIN_USERS`. Legacy `ADMIN_PASSWORD` is migrated to a salted scrypt hash and removed from `.env` at startup. Change the password in Admin > Security (current password required; new passwords require at least 14 characters); this revokes old sessions, including when `SESSION_SECRET` is set. Password sign-in uses a single-use five-minute image CAPTCHA and per-address/aggregate throttles. Cookies are HttpOnly, SameSite=Lax, and Secure on HTTPS. Set `PUBLIC_URL` to the exact browser origin; cross-site writes and unrecognized Host headers are rejected. Behind a reverse proxy, configure only its trusted networks in `TRUST_PROXY` (for example `loopback` for a local proxy). Never trust client-supplied forwarding headers directly.

## Cost

Triage is a two-stage cascade. Stage 1 (`STAGE1_MODEL`, default `claude-haiku-5-5`, thinking off, title only, a four-field schema) screens every headline at under 100 tokens per item. Items it keeps with a score of 65 or more are first matched against active events (a close headline match of the same category is attached as a corroborating source with no further model call); the rest go to stage 2, the desk, which makes the final call, writes the headline, geocodes and clusters against the 120 most recently updated events of the last 12 hours. Duplicates that still slip through (two outlets wording one incident differently, parallel batches) are caught afterwards: near-identical pairs are merged locally, and loosely similar pairs of the last 12 hours go to `STAGE1_MODEL` every two minutes as a yes/no "same incident?" check (stage `merge` in the usage ledger; a few dozen pairs a day, well under a cent). The desk has two lanes: items from trusted sources (wires, majors, official channels) go to `TRIAGE_MODEL` (default `claude-sonnet-5-5` with thinking off; `claude-opus-5-5` for the best judgment at ~3x the cost), wide-net items go to `DESK_MODEL_WIDE` (default `claude-haiku-5-5`). Measured with the full source list the whole pipeline runs at a few million tokens and roughly $1-2 a day. Wide-net items (tier 3/4 low-trust sources) additionally pass a keyword pre-filter before stage 1; the vocabulary covers about thirty languages (`server/heuristic-intl.js`), so a Portuguese, Chinese or Arabic event headline passes as readily as an English one. Besides each Google News edition's front page, the wide net polls an *events* search per edition (the words event headlines use, in that language, up to 100 items) and a *country watch* search for some eighty countries that have no edition (Ecuador, Cameroon, Myanmar, Iraq, Kazakhstan and so on), through a regional edition in the right language. Events the desk could not place get a locate pass every two minutes: the gazetteer on the English headline and summary first, then `STAGE1_MODEL` for the rest (stage `locate`); wide-net items over the hourly cap are dropped rather than placed by keywords. Two hourly caps bound the bill: `WIDE_NET_CLAUDE_PER_HOUR` on wide-net items admitted to stage 1, and `DESK_ITEMS_PER_HOUR` on shortlist items sent to the main model (overflow gets the full triage on the cheap model). `/admin` shows calls, items and tokens per model for the running process, and a **Token usage** card from a ledger (`data/usage.json`) that survives restarts: today, yesterday and the last seven days per stage (screen, desk trusted, desk wide net) with calls, items, tokens in and out, tokens per item and an estimate at list prices, plus a projected monthly figure; the server also logs an hourly `[usage]` line.

## Official and state sources

`data/officials-candidates.json` lists governments, foreign and defence ministries, armed forces, state news agencies and state broadcasters by country (China, Russia, Iran, North Korea, the Gulf, Turkey, the whole of Europe and the Americas, most of Africa and Asia), each with candidate feed URLs, a Google News fallback query and official Telegram handles where they exist. `node scripts/build-officials.mjs` validates every entry and writes `data/officials.json`, which the server loads on tier 1/2. Each item carries `kind` (government, military, state-media) and the source country into both triage stages, so the desk treats an official claim as an event with explicit attribution ("Russian MoD claims…") and never as confirmed fact. The feed shows an `official` or `state media` badge on such events.

## Expanding the source list

Two scripts build the "wide net" (tier 4, polled every 30 minutes, keyword pre-filtered before anything reaches Claude):

```bash
node scripts/discover-feeds.mjs
```

```bash
node scripts/discover-telegram.mjs
```

The first pulls feed URLs from the awesome-rss-feeds OPML collections and the rss-news-list directory, discovers feeds on ~6,000 bare news domains (ercexpo/us-news-domains, the Hugging Face world-outlets dataset) via `<link rel="alternate">` and common paths, and keeps only feeds that parse and have published in the last three weeks. The second scrapes news categories on telegramrankings.com, telemetr.io and the regional tgstat sites, then keeps only public channels with text posts in the last three days. Both cache their checks for a week, so re-runs are quick. Results land in `data/discovered_sources.json` and `data/discovered_telegram.json`; restart the server to load them. Google News top-stories editions for ~70 countries are built in as tier 2.

## Elections

The Layers panel has an **Elections** toggle. Markers (square ballot-box pins, blue upcoming, yellow voting today, orange counting, green results) come from a Wikidata SPARQL query in `server/elections.js`: every item typed as an election with a date from 14 days ago to 60 days ahead, with country, jurisdiction, coordinates and the English Wikipedia link. It is keyless and CC0, refreshed every `ELECTIONS_REFRESH_HOURS` (6) and cached in `data/elections.json`. National races always show; local and state races appear from zoom 5. The legend lists what is voting or counting today, or the next three national votes, and clicking one flies to it.

Clicking a marker shows the status and dates, the headlines currently on the map that cover that election (same country, election wording, last 10 days). There is no free worldwide feed of live counts, so the numbers come through the news pipeline rather than a results API. `GET /api/elections` returns the list with derived status; `ELECTIONS=false` turns the layer off.

## Happenings

The Layers panel has a **Happenings** toggle: what is on today and tonight, so you can see that a city is busy and find out why. Zoomed out, each city is a bubble sized by how much is going on (click it for the breakdown by kind, the first few things with times and venues, and "Show all"). Zoomed out, the bubbles are thinned to one per patch of screen (the busiest city wins) so a continent stays readable; they all come back as you zoom in. From zoom 9 the bubbles become one pin per venue with the time, genre, price and a ticket link. Both feeds sometimes carry placeholder venue coordinates (0,0 or whole degrees, which put a Seoul club 50 km north of Seoul); such venues are snapped to their city centre with a small spread and the popup says "approx. location". The kinds (music, sports, arts & theatre, film, festivals, fairs & expos, conferences, attractions such as museums and tours) can be toggled individually. **Bars & clubs** has its own row under Happenings: only venues with something on tonight (club nights from Resident Advisor, plus anything Ticketmaster lists at a venue named like a bar, pub or club), shown at every zoom, with the four busiest cities right now as shortcuts.

| Source | Covers | Key |
|---|---|---|
| [Ticketmaster Discovery](https://developer.ticketmaster.com) | concerts, club nights, sports, theatre, comedy, film by venue in ~60 markets | free `TICKETMASTER_API_KEY` (5,000 calls/day; a refresh is about two calls per market, every `HAPPENINGS_REFRESH_HOURS`) |
| [Resident Advisor](https://ra.co) | club nights, with line-ups, venue coordinates and "going" counts, for the cities in `RA_CITIES` (default: Tbilisi, Armenia, Moscow, Cairo, Istanbul, Beijing, Shanghai and ~30 more that Ticketmaster does not reach) | none, but unofficial: it is the GraphQL endpoint RA's own site uses, so it can break or be blocked without notice; `RA=false` turns it off |
| Wikidata | festivals, fairs, conventions and award ceremonies that are running now | none |

Events are kept in memory (`server/happenings.js`, cached in `data/happenings.json`) and served per viewport by `GET /api/happenings?bbox=&zoom=&kinds=`; `GET /api/happenings/city?key=` lists one city. Nothing here goes through Claude. There is no free worldwide feed of listings, so coverage follows Ticketmaster's markets plus whatever cities you put in `RA_CITIES`; `HAPPENINGS_COUNTRIES` narrows or extends the Ticketmaster list.

## Traffic overlays

The legend has three toggles under **Traffic**, drawn on a canvas above the basemap so you can see how an event affects what is moving around it. Hover a glyph for callsign, altitude and speed; click for a small card. Event popups show how many flights, military aircraft and ships are within 150 km right now. None of this uses Claude tokens.

| Layer | Source | Key | Refresh |
|---|---|---|---|
| Flights | [OpenSky Network](https://opensky-network.org) global state vectors | none needed; a free account raises the quota | every 15 min anonymous, every 90 s with `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` |
| Military | [adsb.lol](https://adsb.lol) military-flagged aircraft | none | every 60 s (`MIL_SECONDS`) |
| Ships | [aisstream.io](https://aisstream.io) AIS position reports (global websocket) | free `AISSTREAM_API_KEY` required | live stream |

Ships are coloured by AIS class (cargo, tanker, passenger, military, fishing, other); warships get a larger outlined hull. Classes arrive in separate AIS static messages, so a ship can show as "other" for its first few minutes; the mapping is persisted in `data/ship-static.json`. Between polls the client dead-reckons every glyph along its heading at its reported speed, so motion is continuous. Aircraft above 3,000 m whose heading changed 60° or more within 20 minutes get a white ring (diversions, holding, avoidance); hovering or clicking anything shows its recent track. With anonymous OpenSky the civil track has one fix per 15 minutes, so turn detection is coarse until you add an account.

Positions are kept in memory on the server (`server/traffic.js`) and served per viewport by `GET /api/traffic?bbox=west,south,east,north&kinds=air,mil,sea&limit=5000`, thinned to one item per grid cell when a view holds more than the limit. `GET /api/traffic/near?lat=&lon=&km=150` returns the counts used in popups. Set `TRAFFIC=false` to turn the whole thing off.

## Anime calendar

Click the map mark at the top of the panel (or open `/#anime`) and the news map gives way to a week of anime: one column per day starting today, each episode with its cover, number, local air time and a countdown, aired ones dimmed. Click an episode for the card (banner, genres, studio, score, description, related seasons, AniList and MAL links). Esc, the mark or the × returns to the map, and the mode is remembered per browser. The schedule comes from AniList's public API (keyless, about ten requests per `ANIME_REFRESH_HOURS`, cached in `data/anime-schedule.json`); `ANIME_ADULT=true` includes adult titles (enabled by default); the top-right 18+ button toggles and persists this preference after admin sign-in; `ANIME=false` removes the whole thing. Nothing here goes near Claude.

Connect an AniList account and the calendar turns personal: shows on your list are marked with their status, **my shows** filters to them, the card gets a status menu, a progress stepper and a *Watched ep N* button, and the **My list** tab shows your Watching / Planning / Completed / Paused / Dropped lists with progress bars and steppers; every change is saved to AniList. Create a client at anilist.co/settings/developer with redirect URL `<PUBLIC_URL>/auth/callback` and put its ID and secret in `.env` (`ANILIST_CLIENT_ID`, `ANILIST_CLIENT_SECRET`; `ANILIST_REDIRECT_URI` if you registered a different one). It is one account for the app: the token lives in `data/anilist.json` and the list is visible from every browser that opens the map, so keep the map private or leave the account disconnected. AniList tokens last a year; the list tab offers to reconnect when one expires. Shift-click the mark for `/admin`.

**Watch detection** (the idea behind [Taiga](https://github.com/erengy/taiga)): with the account connected, the server reads the window titles of LibreWolf, Firefox, Chrome, Edge, Brave, mpv, VLC and MPC on the machine it runs on (`ANIME_WATCH_APPS`), one PowerShell reader every five seconds. Any tab title of the form *Watch Frieren Episode 5 English Sub on Site*, *Frieren - Episode 5 | Site*, or a file name like *[SubsPlease] Sousou no Frieren - 05 (1080p).mkv* is parsed into a show and an episode, matched against your list (English, romaji, native and synonym titles, seasons understood), and after `ANIME_WATCH_DELAY_SECONDS` (default 90) the progress is saved, moving a Planning or Paused show to Watching and completing it on the last episode. For LibreWolf and Firefox the browser's own session store (`sessionstore-backups/recovery.jsonlz4`, rewritten every 15 s) is read as well, which gives the selected tab's URL: sites whose tab title says nothing (0neko shows only "[Window Video] oneko") are recognised from the URL, and 0neko's URLs carry the AniList id itself, so those match exactly. Unlike Taiga this needs no list of sites, only a title or URL with the episode number in it, so it works on whatever site you use. The calendar shows a *now watching* bar with the countdown, a skip link, and for a show that is not on your list an *Add & track* button (`ANIME_TRACK_NEW=true` adds such shows automatically). `ANIME_WATCH=false` turns it off; nothing is read when no account is connected.

## Nova

With `NOVA_DIR` set to the folder of Nova, the AI companion (the one holding her `run.bat`), NewsMap starts her when it starts: `python -m app.server` from her own environment, with no console window. If she is already running (her port answers), no second copy is started. Her output goes to `data/logs/nova-<day>.log`. She stops when NewsMap stops (Ctrl+C, a closed console, the scheduled task ending, `scripts/uninstall-task.ps1`), so `scripts/restart-task.ps1` restarts her too. `scripts/stop-nova.ps1` stops her alone, and a running NewsMap starts her again within 15 seconds, which is how to restart her after editing her `config.json`. `NOVA_AUTOSTART=false` switches all of it off, and `NOVA_SHOW=false` starts her without opening her page. A copy started by hand with `run.bat` is used as it is and never stopped by NewsMap.

## Desktop panel

With `DESKTOP_DIR` set to a folder of desktop helpers, a monitor button appears in the top bar for a signed-in user. The folder describes its helpers in `desktop-tools.json` (id, name, a script or exe inside the folder, how to recognise it in the process list, how to stop it). The panel has three tabs:

- **Stream Wall**: the wall's own control page, served under `/streamwall` behind the NewsMap login (only the control page, its two files and its API are passed through).
- **Markets**: the Market Wall's control page, served the same way under `/marketwall` (search symbols, add, remove, reorder, pick the chart range).
- **Window tools**: each helper with a running dot and a Start/Stop button, plus one-shot actions such as restoring the window layout. Only what the file lists can be started, and only from inside that folder; the helpers get a small environment with none of NewsMap's keys.

When the wall has an open slot and live candidates for it, the server asks the small model (`STREAMWALL_MODEL`, default the screening model) which stream is the most meaningful replacement: one short call per round, booked in the usage ledger as `streamwall`. If NewsMap is not running, or `STREAMWALL_AI=false`, the wall falls back to the most-watched stream that names the topic.

## Development

- `npm test` runs the unit tests. `npm run lint` checks for mistakes (syntax, undefined names, dead code), not style.
- `npm run smoke` drives the installed Edge against the running site: the map loads, the anime view opens, outbound links are http(s), and nothing trips the content policy. It is read-only and needs the server up.
- `npm run restart` restarts the server task and waits for it to report healthy. `npm run desktop` builds the desktop shell, installs it over the copy the shortcuts point at, and relaunches it.
- `git config core.hooksPath .githooks` turns on the pre-commit hook (lint and unit tests).
- Routes live in `server/index.js` (core, auth, stream) and `server/routes/` (anime, map layers). A new image or API host has to be added to the content policy in `server/security.js`.

## Configuration

See `.env.example`. Add your own feeds in `data/extra_sources.json`:

```json
[
  { "id": "my-feed", "name": "My Feed", "type": "rss", "url": "https://example.com/rss", "tier": 2, "trust": 2, "country": "US" },
  { "type": "telegram", "handle": "somepublicchannel", "name": "Some Channel (TG)", "tier": 1, "trust": 1 }
]
```

State (events of the last 72 h, seen ids) persists in `data/state.json` so restarts don't re-flood the map. Events that age out move to `data/archive/<day>.jsonl` (kept `ARCHIVE_DAYS`, default 60): the **older** entry in the time-window menu searches them with the search box, and every event has a permanent link (`/e/<id>`, the "link" button in a pin's popup; it works after the event has been archived and carries title tags for link previews).

Hygiene around the model calls: siren and drone-tracking chatter (air-raid alerts, "drones heading toward", all-clears, in Ukrainian, Russian, English and Hebrew) is dropped at ingest, before it can attach itself to an event as a source; a headline seen in the last six hours is not screened again; wide-net items are screened best first by keyword score, so when the hourly cap binds it is the features that wait; a desk answer with one malformed item keeps the other items and only the missing ones are retried (twice, then dropped), and while the API is paused the queues wait rather than being judged by keywords; and weak verdicts (severity 1-2, or "other") whose headline reads like sport, a product launch or show business are discarded. A tier 3/4 feed whose last 300+ items never reached the map is marked **quiet** on the admin page, polled every few hours instead of every half hour and ranked lower in the queue until one does. `/api/health` answers 200 while feeds are being polled and triage keeps up, 503 otherwise (for an uptime probe). The server writes daily logs to `data/logs/` (kept `LOG_DAYS`, default 7). `npm test` runs the unit tests (prefilter, merge scoring, the two event clocks, the archive).
