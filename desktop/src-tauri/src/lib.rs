//! NewsMap desktop shell.
//!
//! A single WebView2 window that loads the running NewsMap server
//! (http://localhost:3000/ by default, override with the NEWSMAP_URL env var).
//! If the server is not reachable the window shows a small bundled page and
//! keeps probing the port until the server comes up, then navigates to it.
//! Once the site is loaded, a watchdog reloads it when the page reports that
//! its live feed has been down too long, or stops reporting at all.

use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::PageLoadEvent,
    AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_window_state::StateFlags;

const DEFAULT_URL: &str = "http://localhost:3000/";
const RETRY_EVERY: Duration = Duration::from_secs(3);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(700);
const MAIN: &str = "main";

/// True while a background thread is already waiting for the server.
static POLLING: AtomicBool = AtomicBool::new(false);

/// Live-feed watchdog. The page reports its stream state (`live_state`) when it
/// changes and every 15 s. The page already reconnects, and reloads itself
/// after 45 s down, so the shell only steps in when that has not helped.
const WATCH_EVERY: Duration = Duration::from_secs(10);
/// Stream reported down this long (the page's own reload comes first, at 45 s).
const DOWN_LIMIT: Duration = Duration::from_secs(90);
/// No report at all for this long while the window is on screen: the page is
/// wedged (a frozen renderer, a hung script) and cannot reload itself.
const SILENT_LIMIT: Duration = Duration::from_secs(120);
/// At most one reload per this long, so a server that refuses streams does not
/// turn into a reload loop.
const RELOAD_GAP: Duration = Duration::from_secs(180);

struct Live {
    /// Last report from the current page; None until it reports (the fallback
    /// page, /admin or an older page never do, and are left alone).
    beat: Option<Instant>,
    down_since: Option<Instant>,
    /// When the window was last seen coming on screen: a hidden window's page
    /// is throttled, so silence only counts from then.
    shown_at: Option<Instant>,
    last_reload: Option<Instant>,
}
static LIVE: Mutex<Live> = Mutex::new(Live { beat: None, down_since: None, shown_at: None, last_reload: None });

fn live() -> std::sync::MutexGuard<'static, Live> {
    LIVE.lock().unwrap_or_else(|e| e.into_inner())
}

fn server_url() -> Url {
    std::env::var("NEWSMAP_URL")
        .ok()
        .and_then(|s| Url::parse(&s).ok())
        .unwrap_or_else(|| Url::parse(DEFAULT_URL).expect("default url"))
}

/// Is NewsMap itself answering? An open port is not enough: the gateway in
/// front can be up before the server behind it, and loading the page then
/// leaves the window on an error page. So ask the health endpoint (which the
/// gateway lets through) and look for the server's own reply.
fn server_up(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("localhost");
    let port = url.port_or_known_default().unwrap_or(80);
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    // IPv4 first: "localhost" resolves to ::1 before 127.0.0.1, and the edge
    // listens on 127.0.0.1 only, so trying ::1 first just burns the timeout.
    let mut addrs: Vec<SocketAddr> = addrs.collect();
    addrs.sort_by_key(|a| a.is_ipv6());
    let request = format!(
        "GET /api/health HTTP/1.0\r\nHost: {host}:{port}\r\nUser-Agent: NewsMap-desktop\r\nConnection: close\r\n\r\n"
    );
    for addr in addrs {
        let Ok(mut stream) = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) else {
            continue;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
        if stream.write_all(request.as_bytes()).is_err() {
            continue;
        }
        let mut reply = Vec::new();
        let _ = stream.take(16 * 1024).read_to_end(&mut reply);
        if String::from_utf8_lossy(&reply).contains("\"uptimeSec\"") {
            return true;
        }
    }
    false
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN)
}

fn navigate(app: &AppHandle, url: Url) {
    if let Some(w) = main_window(app) {
        let _ = w.navigate(url);
    }
}

/// Probe the server every few seconds from a background thread; load it as
/// soon as it answers. Safe to call repeatedly: only one poller runs at a time.
fn wait_for_server(app: AppHandle) {
    if POLLING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let url = server_url();
        let mut attempt: u32 = 0;
        loop {
            std::thread::sleep(RETRY_EVERY);
            attempt += 1;
            if server_up(&url) {
                navigate(&app, url);
                break;
            }
            let _ = app.emit("server-check", attempt);
        }
        POLLING.store(false, Ordering::SeqCst);
    });
}

/// Load the server if it is up, otherwise the fallback page (and start polling).
fn load(app: &AppHandle) {
    let url = server_url();
    if server_up(&url) {
        navigate(app, url);
    } else {
        // Origin of the bundled page: http://tauri.localhost on Windows,
        // tauri://localhost elsewhere.
        #[cfg(windows)]
        let fallback = "http://tauri.localhost/index.html";
        #[cfg(not(windows))]
        let fallback = "tauri://localhost/index.html";
        navigate(app, Url::parse(fallback).expect("fallback url"));
        wait_for_server(app.clone());
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// `NewsMap.exe --swap` (the Stream Deck's News key): the map and the anime calendar trade places, by the page's own
/// buttons and without taking the keyboard. A window that is not on screen is only shown.
fn swap_view(app: &AppHandle) {
    let Some(w) = main_window(app) else { return };
    if !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
        return show_main(app);
    }
    let _ = w.eval(
        "(() => { const a = document.getElementById('anime'); \
         document.getElementById(a && !a.classList.contains('hidden') ? 'animeBack' : 'brandBtn')?.click(); })()",
    );
}

fn toggle_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) {
            let _ = w.hide();
        } else {
            show_main(app);
        }
    }
}

/// Start-at-login is on by default. The first launch turns it on and leaves a
/// marker file so a later "off" from the tray menu is respected. Every launch
/// that finds it on re-registers it, so the registry entry always points at the
/// exe that is actually in use (the installed one, not a build-tree copy).
fn init_autostart(app: &AppHandle) -> bool {
    let launcher = app.autolaunch();
    let marker = app
        .path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("autostart-initialized"));
    let first_run = marker.as_ref().map(|m| !m.exists()).unwrap_or(false);
    if first_run {
        if let Some(m) = &marker {
            if let Some(dir) = m.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(m, "1");
        }
        return launcher.enable().is_ok();
    }
    let enabled = launcher.is_enabled().unwrap_or(false);
    if enabled {
        let _ = launcher.enable();
    }
    enabled
}

/// Appends a line to live.log in the app's log folder
/// (%LOCALAPPDATA%\app.newsmap.desktop\logs), so a reload the watchdog made leaves a trace.
fn log_line(app: &AppHandle, msg: &str) {
    let Ok(dir) = app.path().app_log_dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let file = dir.join("live.log");
    // Keep it small: start over past 256 KB.
    if std::fs::metadata(&file).map(|m| m.len() > 256 * 1024).unwrap_or(false) {
        let _ = std::fs::remove_file(&file);
    }
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(file) {
        let _ = writeln!(f, "{secs} {msg}");
    }
}

/// Every WATCH_EVERY, decide whether the site page needs a reload (see LIVE).
fn watch_live(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(WATCH_EVERY);
        let Some(w) = main_window(&app) else { continue };
        let url = server_url();
        let on_site = w.url().map(|u| u.origin() == url.origin()).unwrap_or(false);
        let visible = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false);
        let now = Instant::now();
        let reason = {
            let mut s = live();
            if !visible {
                s.shown_at = None;
            } else if s.shown_at.is_none() {
                s.shown_at = Some(now);
            }
            match s.beat {
                _ if !on_site => None,
                None => None,
                _ if s.last_reload.is_some_and(|t| now - t < RELOAD_GAP) => None,
                Some(_) if s.down_since.is_some_and(|t| now - t >= DOWN_LIMIT) => Some("live feed down"),
                Some(beat) if visible && now - beat.max(s.shown_at.unwrap_or(beat)) >= SILENT_LIMIT => {
                    Some("page stopped reporting")
                }
                _ => None,
            }
        };
        let Some(reason) = reason else { continue };
        {
            let mut s = live();
            s.last_reload = Some(now);
            s.beat = None;
            s.down_since = None;
        }
        if server_up(&url) {
            log_line(&app, &format!("{reason}: reloading the page"));
            navigate(&app, url);
        } else {
            log_line(&app, &format!("{reason}: server not answering, showing the fallback page"));
            load(&app);
        }
    });
}

/// The page's live-feed state, sent when it changes and every 15 s.
#[tauri::command]
fn live_state(up: bool) {
    let now = Instant::now();
    let mut s = live();
    s.beat = Some(now);
    if up {
        s.down_since = None;
    } else if s.down_since.is_none() {
        s.down_since = Some(now);
    }
}

/// Called by the fallback page's "Retry now" button.
#[tauri::command]
fn check_server(app: AppHandle) -> bool {
    let url = server_url();
    if server_up(&url) {
        navigate(&app, url);
        true
    } else {
        false
    }
}

/// Opens a web link in the default browser. The WebView ignores links that ask for a new window, so the page hands
/// them here. Only http(s) URLs are accepted, and the URL is passed as a single argument, never through a shell.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|_| "invalid URL".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("only http(s) links can be opened".into());
    }
    #[cfg(windows)]
    let spawned = std::process::Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", parsed.as_str()])
        .spawn();
    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open").arg(parsed.as_str()).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = std::process::Command::new("xdg-open").arg(parsed.as_str()).spawn();
    spawned.map(|_| ()).map_err(|e| e.to_string())
}

/// Lets the page know it runs inside the desktop shell.
#[tauri::command]
fn shell_info() -> serde_json::Value {
    serde_json::json!({
        "name": "NewsMap desktop",
        "version": env!("CARGO_PKG_VERSION"),
        "serverUrl": server_url().to_string(),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch focuses the existing window, or with --swap changes what it shows.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if args.iter().any(|a| a == "--swap") {
                swap_view(app);
            } else {
                show_main(app);
            }
        }))
        // Remember size, position and maximized state between launches.
        // VISIBLE is excluded on purpose: closing the window hides it to the
        // tray, and we never want the next launch to start hidden.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .build(),
        )
        // Replaces window.Notification in every page with one backed by
        // native Windows toasts, so the site's existing calls work.
        .plugin(tauri_plugin_notification::init())
        // Start at login (Windows: HKCU\...\Run entry); toggled from the tray.
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![check_server, shell_info, open_external, live_state])
        .setup(|app| {
            let handle = app.handle().clone();

            // Pick the start page before the window exists so there is no flash
            // of the fallback page when the server is already running.
            let url = server_url();
            let start = if server_up(&url) {
                WebviewUrl::External(url)
            } else {
                wait_for_server(handle.clone());
                WebviewUrl::App("index.html".into())
            };

            // Frameless: the page's `data-tauri-drag-region` rows move the
            // window (double-click maximises), the edges still resize
            // (Windows keeps resize borders on undecorated windows), and the
            // tray menu or Alt+F4 closes it. No buttons are drawn over the page.
            let window = WebviewWindowBuilder::new(app, MAIN, start)
                .title("NewsMap")
                .inner_size(1280.0, 820.0)
                .min_inner_size(400.0, 300.0)
                .resizable(true)
                .decorations(false)
                // No shadow: on Windows the shadow keeps a 1 px frame (2 px at 200%)
                // inside the window's edges, which shows as a grey seam where NewsMap
                // is tiled against T3 Code and the ticker. Placement comes from the
                // desktop layout lock, so edge resizing is not needed.
                .shadow(false)
                .zoom_hotkeys_enabled(true)
                // A new page starts with a clean slate for the live-feed watchdog.
                .on_page_load(|_w, payload| {
                    if matches!(payload.event(), PageLoadEvent::Started) {
                        let mut s = live();
                        s.beat = None;
                        s.down_since = None;
                    }
                })
                // Links that ask for a new tab or window go to the default browser instead of being dropped.
                .on_new_window(|url, _features| {
                    let _ = open_external(url.to_string());
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;

            watch_live(handle.clone());

            // Close button hides to the tray; Quit lives in the tray menu.
            let win = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = win.hide();
                }
            });

            // Tray icon and menu.
            let show_hide = MenuItem::with_id(app, "toggle", "Show / Hide", true, None::<&str>)?;
            let reload = MenuItem::with_id(app, "reload", "Reload", true, None::<&str>)?;
            let on_top = CheckMenuItem::with_id(app, "ontop", "Always on top", true, false, None::<&str>)?;
            let autostart_on = init_autostart(&handle);
            let autostart = CheckMenuItem::with_id(app, "autostart", "Start at login", true, autostart_on, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit NewsMap", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &show_hide,
                    &reload,
                    &on_top,
                    &autostart,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?;

            let on_top_item = on_top.clone();
            let autostart_item = autostart.clone();
            let icon = app
                .default_window_icon()
                .cloned()
                .expect("bundle icon configured in tauri.conf.json");
            TrayIconBuilder::with_id("newsmap")
                .icon(icon)
                .tooltip("NewsMap")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "toggle" => toggle_main(app),
                    "reload" => {
                        load(app);
                        show_main(app);
                    }
                    "ontop" => {
                        let checked = on_top_item.is_checked().unwrap_or(false);
                        if let Some(w) = main_window(app) {
                            let _ = w.set_always_on_top(checked);
                        }
                    }
                    "autostart" => {
                        let want = autostart_item.is_checked().unwrap_or(false);
                        let launcher = app.autolaunch();
                        let result = if want { launcher.enable() } else { launcher.disable() };
                        if result.is_err() {
                            // Registry write failed: put the checkbox back.
                            let _ = autostart_item.set_checked(!want);
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running NewsMap desktop");
}
