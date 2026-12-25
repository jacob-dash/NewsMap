# NewsMap desktop shell

A small [Tauri 2](https://v2.tauri.app) window around the NewsMap server. It bundles **no
front end**: the window simply loads `http://localhost:3000/` from the server that the
`NewsMap` scheduled task keeps running, so the page in `../public/` is always the one being
served, and the app never needs rebuilding when the site changes.

What the shell adds on top of a browser tab:

- Window titled **NewsMap** with the app icon generated from `../public/favicon.svg`.
- No native title bar and nothing drawn over the page. The feed's toolbar and "Live feed"
  rows carry `data-tauri-drag-region` in `public/index.html`, so dragging their empty parts
  moves the window and double-clicking them maximises or restores it; the window edges still
  resize. Close it with *Quit NewsMap* in the tray menu, or Alt+F4 (which hides it to the
  tray); the tray's *Show / Hide* brings it back.
- Size, position and maximised state remembered between launches
  (`tauri-plugin-window-state`). Minimum size is 400 × 300 px.
- Tray icon with **Show / Hide**, **Reload**, **Always on top** (toggle), **Start at login**
  (toggle) and **Quit NewsMap**. Left-clicking the tray icon toggles the window. The window's
  close button hides it to the tray; use *Quit NewsMap* to exit.
- Starts at login by default (`tauri-plugin-autostart`, a `NewsMap` value under
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`). **To turn it off**, untick
  *Start at login* in the tray menu; the choice sticks across launches and updates. It can also
  be switched off under *Settings → Apps → Startup* in Windows.
- Desktop notifications: `tauri-plugin-notification` replaces `window.Notification` in the
  page with native Windows toasts, so the watch-list alerts in `public/app.js` work unchanged.
- If nothing is listening on port 3000 at startup the window shows a built-in
  "NewsMap server is not running" page (`src/index.html`) and probes the port every 3 seconds,
  then switches to the site as soon as it answers. *Reload* in the tray repeats that check.
- A second launch focuses the existing window instead of opening another one. With `--swap` it
  switches that window between the map and the anime calendar instead, without taking the keyboard.
- Ctrl + / Ctrl − / Ctrl 0 zoom the page.

Set `NEWSMAP_URL` (e.g. `http://127.0.0.1:3000/`) before starting the exe to point it at a
different server. The capability file only grants the notification, event and drag-region
APIs to `localhost:3000` and `127.0.0.1:3000`, so a server on another host would need
`src-tauri/capabilities/default.json` extended too.

## Layout

```
desktop/
├─ package.json              # @tauri-apps/cli (prebuilt binary; no global install needed)
├─ src/index.html            # fallback page shown while the server is down
└─ src-tauri/
   ├─ tauri.conf.json        # product name, identifier, bundle (NSIS installer)
   ├─ capabilities/default.json
   ├─ icons/                 # generated: npm run icons
   └─ src/lib.rs             # window, tray, server probe, autostart, commands
```

## Prerequisites (Windows)

| Tool | Where it came from |
|------|--------------------|
| Rust stable, MSVC target | `rustup` → `%USERPROFILE%\.cargo\bin` (`rustc`, `cargo`, `rustup`) |
| Visual Studio 2022 Build Tools with the C++ workload and a Windows 10/11 SDK | `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools` |
| WebView2 runtime | ships with Windows 11; the installer downloads the bootstrapper if it is missing |
| Node.js ≥ 18 | already required by the server |

`rustup` was installed with `rustup-init.exe -y --default-toolchain stable --profile minimal`.
If `cargo` is not on `PATH` in a fresh shell, open a new terminal or add
`%USERPROFILE%\.cargo\bin` to `PATH`.

The Tauri CLI is the `@tauri-apps/cli` npm package pinned in `package.json`; `npm install`
fetches the prebuilt binary (the first `npm run build` also downloads NSIS into
`%LOCALAPPDATA%\tauri`). `cargo install tauri-cli --locked` works too if you prefer
`cargo tauri …`.

## Build and run

```bash
cd desktop
npm install
```

Run against the live server with a debug build (opens the window, logs to the console):

```bash
npm run dev
```

Build the release exe and the installer:

```bash
npm run build
```

Outputs:

- `src-tauri/target/release/NewsMap.exe` – standalone exe, runs without installing.
- `src-tauri/target/release/bundle/nsis/NewsMap_<version>_x64-setup.exe` – per-user installer
  (no admin prompt). It installs to `%LOCALAPPDATA%\NewsMap`, adds a **NewsMap** entry to the
  Start menu and a **NewsMap** shortcut on the Desktop, and registers an uninstaller under
  *Settings → Apps*. `NewsMap_<version>_x64-setup.exe /S` installs silently.

The release exe is built with `windows_subsystem = "windows"`, so it opens no console window.
Only `npm run dev` / debug builds show one.

Regenerate the icons after changing `../public/favicon.svg`:

```bash
npm run icons
```

## Notes

- The server must already be running; the shell never starts `node`. Without it you get the
  fallback page, which connects by itself once the server is up.
- Window state and the autostart first-run marker live in `%APPDATA%\app.newsmap.desktop\`.
- `src-tauri/target/` and `src-tauri/gen/schemas/` are build output and are git-ignored.
