//! NewsMap desktop shell.
//!
//! A single WebView2 window that loads the running NewsMap server
//! (http://localhost:3000/ by default, override with the NEWSMAP_URL env var).
//! If the server is not reachable the window shows a small bundled page and
//! keeps probing the port until the server comes up, then navigates to it.

use std::{
    io::{Read, Write},
    net::{TcpStream, ToSocketAddrs},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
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
        // A second launch just focuses the existing window.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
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
        .invoke_handler(tauri::generate_handler![check_server, shell_info, open_external])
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
                // Links that ask for a new tab or window go to the default browser instead of being dropped.
                .on_new_window(|url, _features| {
                    let _ = open_external(url.to_string());
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;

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
