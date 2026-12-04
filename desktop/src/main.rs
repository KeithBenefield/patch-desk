//! Thin WebView2 host for Patch Desk.
//! Intentionally only depends on tao/wry so fleet Cargo patches cannot brick this shell.
//! All scan logic stays in the Node agent + Svelte UI.
//!
//! Double-click this .exe (including a copy on the Desktop): if the agent is not
//! already on :8787, the shell finds the repo, starts it, then opens the UI.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

const APP_NAME: &str = "Patch Desk";
const DEFAULT_URL: &str = "http://127.0.0.1:8787/";
const DEFAULT_PORT: u16 = 8787;

/// Hide console windows for helper processes (curl used to flash otherwise).
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

enum UserEvent {
    TitleChanged(String),
    Navigate(String),
}

fn start_url() -> String {
    std::env::var("SECURITY_DESK_URL").unwrap_or_else(|_| DEFAULT_URL.to_string())
}

fn app_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("APPDATA").map(PathBuf::from))
        .unwrap_or_else(std::env::temp_dir)
        .join("SecurityDesk");
    let _ = fs::create_dir_all(&base);
    base
}

fn user_data_dir() -> PathBuf {
    let dir = app_dir().join("WebView2");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn persisted_root_path() -> PathBuf {
    app_dir().join("repo-root.txt")
}

fn shell_log(msg: &str) {
    let path = app_dir().join("shell.log");
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{}", msg);
    }
}

fn load_persisted_root() -> Option<PathBuf> {
    let raw = fs::read_to_string(persisted_root_path()).ok()?;
    let p = PathBuf::from(raw.trim());
    looks_like_repo(&p).then_some(p)
}

fn save_repo_root(root: &Path) {
    let _ = fs::write(persisted_root_path(), root.to_string_lossy().as_bytes());
}

fn sidecar_root_next_to_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    for name in ["security-desk-root.txt", "repo-root.txt"] {
        if let Ok(raw) = fs::read_to_string(dir.join(name)) {
            let p = PathBuf::from(raw.trim());
            if looks_like_repo(&p) {
                return Some(p);
            }
        }
    }
    None
}

fn well_known_repos() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        out.push(PathBuf::from(home).join("dev").join("patch-desk"));
    }
    out
}

/// Resolve security-desk repo root (contains package.json + agent/ + ui/dist).
fn find_repo_root() -> Option<PathBuf> {
    if let Ok(root) = std::env::var("SECURITY_DESK_ROOT") {
        let p = PathBuf::from(root);
        if looks_like_repo(&p) {
            return Some(p);
        }
    }

    // Normal layout: .../desktop/target/release/security-desk-desktop.exe
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(8) {
            if looks_like_repo(ancestor) {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(6) {
            if looks_like_repo(ancestor) {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    if let Some(p) = sidecar_root_next_to_exe() {
        return Some(p);
    }
    if let Some(p) = load_persisted_root() {
        return Some(p);
    }
    well_known_repos().into_iter().find(|p| looks_like_repo(p))
}

fn looks_like_repo(p: &Path) -> bool {
    p.join("package.json").is_file()
        && p.join("agent").is_dir()
        && p.join("ui").is_dir()
        && p.join("ui").join("dist").join("index.html").is_file()
}

/// Silent HTTP health check — pure TcpStream, never spawns curl/powershell.
fn health_ok(base_url: &str) -> bool {
    let health = if base_url.ends_with('/') {
        format!("{base_url}api/health")
    } else {
        format!("{base_url}/api/health")
    };
    http_get_ok(&health)
}

fn http_get_ok(url: &str) -> bool {
    let Some(url) = url.strip_prefix("http://") else {
        return false;
    };
    let (host_port, path) = url
        .split_once('/')
        .map(|(h, p)| (h, format!("/{p}")))
        .unwrap_or((url, "/".into()));
    let (host, port) = if let Some((h, p)) = host_port.split_once(':') {
        (h, p.parse().unwrap_or(80u16))
    } else {
        (host_port, 80u16)
    };

    let Ok(mut stream) = TcpStream::connect((host, port)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
    let req = format!("GET {path} HTTP/1.0\r\nHost: {host_port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.contains("200") || buf.contains("\"ok\":true") || buf.contains("\"ok\": true")
}

fn wait_for_agent(base_url: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if health_ok(base_url) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

fn command_no_window(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

/// Start Node agent in the background (no console window). Returns child so we can stop it.
fn start_agent(repo_root: &Path) -> Result<Child, String> {
    let log_path = app_dir().join("agent.log");
    let log = File::create(&log_path)
        .map_err(|e| format!("failed to create {}: {e}", log_path.display()))?;
    let log_err = log
        .try_clone()
        .map_err(|e| format!("failed to clone agent log handle: {e}"))?;

    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd.exe");
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.args(["/c", "npm", "run", "start", "-w", "agent"])
            .current_dir(repo_root)
            .env("SECURITY_DESK_PORT", DEFAULT_PORT.to_string())
            .env("SECURITY_DESK_ROOT", repo_root.as_os_str())
            .stdin(Stdio::null())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err));
        return cmd
            .spawn()
            .map_err(|e| format!("failed to start agent (npm): {e}"));
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new("npm");
        cmd.args(["run", "start", "-w", "agent"])
            .current_dir(repo_root)
            .env("SECURITY_DESK_PORT", DEFAULT_PORT.to_string())
            .env("SECURITY_DESK_ROOT", repo_root.as_os_str())
            .stdin(Stdio::null())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err));
        cmd.spawn()
            .map_err(|e| format!("failed to start agent (npm): {e}"))
    }
}

fn kill_child_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        // Do not wait — `taskkill /T` / `.status()` can stall for many seconds on this
        // machine and freezes the window on close.
        let _ = command_no_window("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .spawn();
        let _ = child.kill();
        return;
    }
    #[cfg(not(windows))]
    {
        let _ = child.kill();
    }
}

fn card_html(title: &str, message: &str) -> String {
    let escaped = message
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"data:text/html;charset=utf-8,
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Patch Desk</title>
<style>
  body {{ font-family: system-ui, sans-serif; background:#0f1419; color:#e7ecf3;
    display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }}
  .card {{ max-width:36rem; padding:2rem; border-radius:1rem; background:#1a2332;
    border:1px solid #2a3548; line-height:1.5; }}
  h1 {{ margin:0 0 .75rem; font-size:1.25rem; }}
  code {{ background:#0f1419; padding:.1rem .35rem; border-radius:.25rem; }}
  p {{ margin:.5rem 0; color:#a8b3c4; }}
</style></head>
<body><div class="card">
  <h1>{title}</h1>
  <p>{escaped}</p>
</div></body></html>"#
    )
}

fn loading_html() -> String {
    card_html(
        "Patch Desk — starting…",
        "Starting the local agent on port 8787. The dashboard will appear in a few seconds.",
    )
}

fn offline_html(message: &str) -> String {
    let log = app_dir().join("agent.log");
    card_html(
        "Patch Desk — agent not running",
        &format!(
            "{message}\n\nNeed Node.js on PATH and a built UI (ui/dist). Agent log: {}",
            log.display()
        ),
    )
}

fn main() {
    let url = start_url();
    let mut agent_child: Option<Child> = None;
    let we_started_agent;
    let mut boot_error: Option<String> = None;

    if health_ok(&url) {
        we_started_agent = false;
        shell_log(&format!("{APP_NAME}: agent already running at {url}"));
    } else if let Some(root) = find_repo_root() {
        save_repo_root(&root);
        shell_log(&format!("{APP_NAME}: starting agent from {}", root.display()));
        match start_agent(&root) {
            Ok(child) => {
                agent_child = Some(child);
                we_started_agent = true;
            }
            Err(e) => {
                we_started_agent = false;
                shell_log(&format!("{APP_NAME}: {e}"));
                boot_error = Some(e);
            }
        }
    } else {
        we_started_agent = false;
        let msg = "Could not find the Patch Desk project folder (package.json + ui/dist). \
             A copy of this .exe on the Desktop needs a one-time pointer: set \
             SECURITY_DESK_ROOT to the project folder, or keep it at %USERPROFILE%\\dev\\patch-desk.";
        shell_log(&format!("{APP_NAME}: {msg}"));
        boot_error = Some(msg.to_string());
    }

    let already_ready = health_ok(&url);
    let load_url = if already_ready {
        url.clone()
    } else if let Some(err) = boot_error.as_deref() {
        offline_html(err)
    } else {
        loading_html()
    };

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    if !already_ready && boot_error.is_none() {
        let wait_proxy = proxy.clone();
        let wait_url = url.clone();
        std::thread::spawn(move || {
            if wait_for_agent(&wait_url, Duration::from_secs(90)) {
                shell_log(&format!("{APP_NAME}: agent ready, loading dashboard"));
                let _ = wait_proxy.send_event(UserEvent::Navigate(wait_url));
            } else {
                shell_log(&format!("{APP_NAME}: agent failed to become ready"));
                let _ = wait_proxy.send_event(UserEvent::Navigate(offline_html(
                    "Started the Node agent but it did not answer on port 8787 within 90s. \
                     Check that Node/npm are on PATH.",
                )));
            }
        });
    }

    let window = WindowBuilder::new()
        .with_title(APP_NAME)
        .with_inner_size(LogicalSize::new(1280.0, 860.0))
        .with_min_inner_size(LogicalSize::new(800.0, 560.0))
        .build(&event_loop)
        .expect("Failed to create window");

    let data_dir = user_data_dir();
    let mut web_context = WebContext::new(Some(data_dir.clone()));

    let title_proxy = proxy.clone();
    let nav_proxy = proxy.clone();

    let builder = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_url(&load_url)
        .with_clipboard(true)
        .with_hotkeys_zoom(true)
        .with_focused(true)
        .with_document_title_changed_handler(move |title| {
            let _ = title_proxy.send_event(UserEvent::TitleChanged(title));
        })
        .with_new_window_req_handler(move |nav_url, _features| {
            let _ = nav_proxy.send_event(UserEvent::Navigate(nav_url));
            NewWindowResponse::Deny
        })
        .with_navigation_handler(|href: String| {
            href.starts_with("http://127.0.0.1")
                || href.starts_with("http://localhost")
                || href.starts_with("https://rustsec.org")
                || href.starts_with("about:")
                || href.starts_with("data:")
        })
        .with_devtools(cfg!(debug_assertions));

    let webview = builder.build(&window).expect("Failed to build WebView2");

    shell_log(&format!(
        "{APP_NAME} ready={} we_started_agent={} profile={} url={}",
        already_ready,
        we_started_agent,
        data_dir.display(),
        url
    ));

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        let _ = (&webview, &web_context);

        match event {
            Event::UserEvent(UserEvent::TitleChanged(title)) => {
                if title.is_empty() {
                    window.set_title(APP_NAME);
                } else if title.contains("Patch Desk") {
                    window.set_title(&title);
                } else {
                    window.set_title(&format!("{title} — {APP_NAME}"));
                }
            }
            Event::UserEvent(UserEvent::Navigate(nav_url)) => {
                if nav_url.starts_with("https://rustsec.org")
                    || (nav_url.starts_with("https://")
                        || (nav_url.starts_with("http://")
                            && !nav_url.contains("127.0.0.1")
                            && !nav_url.contains("localhost")))
                {
                    let _ = open_in_system_browser(&nav_url);
                } else if let Err(err) = webview.load_url(&nav_url) {
                    shell_log(&format!("navigation failed ({nav_url}): {err}"));
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if we_started_agent {
                    if let Some(mut c) = agent_child.take() {
                        kill_child_tree(&mut c);
                    }
                }
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    });
}

fn open_in_system_browser(url: &str) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        command_no_window("cmd.exe")
            .args(["/C", "start", "", url])
            .spawn()?;
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        Command::new("xdg-open").arg(url).spawn()?;
        Ok(())
    }
}
