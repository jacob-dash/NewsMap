# NewsMap

A dark-mode, live world-news map. Think Liveuamap, but global and automatic: ~220 feeds (RSS, public Telegram channels, USGS earthquakes, GDACS disaster alerts) are polled continuously, every new headline is triaged by Claude (newsworthy or not, category, severity, where it happened, is it an update to something already on the map), and the result streams to the browser in real time.

## Run

```bash
npm install
npm start
```

Copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY`, then open http://localhost:3000. All configuration lives in `.env`; restart after changing it. To keep the server running on Windows without a terminal open, `powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1` registers a Scheduled Task "NewsMap" that starts it at logon with no window and relaunches it ten seconds after any crash (output in `data/server.log`, the previous run in `data/server.prev.log`). After editing `.env` or the code run `scripts\restart-task.ps1`; `scripts\uninstall-task.ps1` removes the task and stops the server. The app's `.claude/launch.json` "newsmap" preview attaches to this server; "newsmap-dev" starts one by hand when the task is not installed. Without a key the app still runs, but triage falls back to keyword heuristics and a small gazetteer, which is noticeably worse, and the Ask console is disabled.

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
- **Phones.** Under 900 px wide the feed becomes a bottom sheet: tap the handle to cycle peek / full / minimal, or swipe it. The Layers panel starts collapsed, popups and the console fit the screen, and the page is installable (manifest + icons + a small service worker that serves the shell offline). Add it to the home screen from the browser menu and it opens full-screen like an app.
- **Admin and login.** The **Ask** console (every question spends tokens) and the `/admin` page (pipeline counters, model usage, traffic / election / happenings feed health, the source list with enable switches and retry) sit behind a login. Three options, all in `.env`: `ADMIN_PASSWORD`; `ADMIN_PASSWORD_HASH`, the same password stored as an scrypt hash made with `node scripts/hash-password.mjs`; or **OAuth2** with Google and/or GitHub (`OAUTH_GOOGLE_CLIENT_ID` / `OAUTH_GITHUB_CLIENT_ID` and secrets, redirect URI `<PUBLIC_URL>/auth/<provider>/callback`) plus `ADMIN_USERS`, the e-mail addresses or GitHub logins allowed in. Sessions are signed, expiring HttpOnly cookies (`SESSION_DAYS`, default 30, `Secure` when `PUBLIC_URL` is https); the signing key is `SESSION_SECRET` or derived from the credentials, so changing them signs everyone out. Password attempts are limited to ten per address per ten minutes. With nothing configured, Ask and `/admin` are disabled and say so.
- **Ask the desk.** The `Ask` button (or `/`) opens a console. Questions go to Claude together with every event in the selected time window, so answers are grounded in what is on the map and nothing else. Answers stream in; conversation history is kept for the session. The event window is sent as a cached system block, so follow-up questions within a few minutes cost about a tenth of the first one; each answer ends with a footer showing the model, tokens (and how much was cached), the estimated cost and a copy button.

## Cost

Triage is a two-stage cascade. Stage 1 (`STAGE1_MODEL`, default `claude-haiku-5-5`, thinking off, title only, a four-field schema) screens every headline at under 100 tokens per item. Items it keeps with a score of 65 or more are first matched against active events (a close headline match of the same category is attached as a corroborating source with no further model call); the rest go to stage 2, the desk, which makes the final call, writes the headline, geocodes and clusters against the 120 most recently updated events of the last 12 hours. Duplicates that still slip through (two outlets wording one incident differently, parallel batches) are caught afterwards: near-identical pairs are merged locally, and loosely similar pairs of the last 12 hours go to `STAGE1_MODEL` every two minutes as a yes/no "same incident?" check (stage `merge` in the usage ledger; a few dozen pairs a day, well under a cent). The desk has two lanes: items from trusted sources (wires, majors, official channels) go to `TRIAGE_MODEL` (default `claude-sonnet-5-5` with thinking off; `claude-opus-5-5` for the best judgment at ~3x the cost), wide-net items go to `DESK_MODEL_WIDE` (default `claude-haiku-5-5`). The Ask console uses `ASK_MODEL`, default `claude-opus-5-5`. Measured with the full source list the whole pipeline runs at a few million tokens and roughly $1-2 a day. Wide-net items (tier 3/4 low-trust sources) additionally pass a keyword pre-filter before stage 1; the vocabulary covers about thirty languages (`server/heuristic-intl.js`), so a Portuguese, Chinese or Arabic event headline passes as readily as an English one. Besides each Google News edition's front page, the wide net polls an *events* search per edition (the words event headlines use, in that language, up to 100 items) and a *country watch* search for some eighty countries that have no edition (Ecuador, Cameroon, Myanmar, Iraq, Kazakhstan and so on), through a regional edition in the right language. Events the desk could not place get a locate pass every two minutes: the gazetteer on the English headline and summary first, then `STAGE1_MODEL` for the rest (stage `locate`); wide-net items over the hourly cap are dropped rather than placed by keywords. Two hourly caps bound the bill: `WIDE_NET_CLAUDE_PER_HOUR` on wide-net items admitted to stage 1, and `DESK_ITEMS_PER_HOUR` on shortlist items sent to the main model (overflow gets the full triage on the cheap model). `/admin` shows calls, items and tokens per model for the running process, and a **Token usage** card from a ledger (`data/usage.json`) that survives restarts: today, yesterday and the last seven days per stage (screen, desk trusted, desk wide net, ask) with calls, items, tokens in and out, tokens per item and an estimate at list prices, plus a projected monthly figure; the server also logs an hourly `[usage]` line. Ask-console calls send the event window as one compact line per event (about 130 tokens each: summaries only from severity 3 up, one named outlet plus any official channels), most severe first up to `ASK_MAX_EVENTS` (default 180, about 24k tokens on a full day), cached for follow-ups. `node scripts/ask-context-size.mjs` prints the block's real token count for the current store.

## Official and state sources

`data/officials-candidates.json` lists governments, foreign and defence ministries, armed forces, state news agencies and state broadcasters by country (China, Russia, Iran, North Korea, the Gulf, Turkey, the whole of Europe and the Americas, most of Africa and Asia), each with candidate feed URLs, a Google News fallback query and official Telegram handles where they exist. `node scripts/build-officials.mjs` validates every entry and writes `data/officials.json`, which the server loads on tier 1/2. Each item carries `kind` (government, military, state-media) and the source country into both triage stages and the Ask console, so the desk treats an official claim as an event with explicit attribution ("Russian MoD claims…") and never as confirmed fact. The feed shows an `official` or `state media` badge on such events.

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

Clicking a marker shows the status and dates, the headlines currently on the map that cover that election (same country, election wording, last 10 days), and an "Ask the desk" button that asks the console for the latest including any results. There is no free worldwide feed of live counts, so the numbers come through the news pipeline rather than a results API. `GET /api/elections` returns the list with derived status; `ELECTIONS=false` turns the layer off.

## Happenings

The Layers panel has a **Happenings** toggle: what is on today and tonight, so you can see that a city is busy and find out why. Zoomed out, each city is a bubble sized by how much is going on (click it for the breakdown by kind, the first few things with times and venues, "Show all", and an "Ask the desk" shortcut that asks whether anything on the map could affect going out there). Zoomed out, the bubbles are thinned to one per patch of screen (the busiest city wins) so a continent stays readable; they all come back as you zoom in. From zoom 9 the bubbles become one pin per venue with the time, genre, price and a ticket link. Both feeds sometimes carry placeholder venue coordinates (0,0 or whole degrees, which put a Seoul club 50 km north of Seoul); such venues are snapped to their city centre with a small spread and the popup says "approx. location". The kinds (music, sports, arts & theatre, film, festivals, fairs & expos, conferences, attractions such as museums and tours) can be toggled individually. **Bars & clubs** has its own row under Happenings: only venues with something on tonight (club nights from Resident Advisor, plus anything Ticketmaster lists at a venue named like a bar, pub or club), shown at every zoom, with the four busiest cities right now as shortcuts.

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

## Configuration

See `.env.example`. Add your own feeds in `data/extra_sources.json`:

```json
[
  { "id": "my-feed", "name": "My Feed", "type": "rss", "url": "https://example.com/rss", "tier": 2, "trust": 2, "country": "US" },
  { "type": "telegram", "handle": "somepublicchannel", "name": "Some Channel (TG)", "tier": 1, "trust": 1 }
]
```

State (events of the last 72 h, seen ids) persists in `data/state.json` so restarts don't re-flood the map.
