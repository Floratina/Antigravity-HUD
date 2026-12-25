//! Native Loopback HTTP Server for the Antigravity Aux Pane ("重启并启用 HUD")
//!
//! Speaks Antigravity's Sidecar Web UI contract (`ANTIGRAVITY_SIDECAR_WEB_PORT` +
//! `ANTIGRAVITY_SIDECAR_UI_TOKEN`) directly in Rust with zero Node.js dependency.
//! Serves a native-themed status & one-click relaunch panel that works even when
//! Antigravity was launched without `--remote-debugging-port=0`.

use crate::cdp::DaemonEvent;
use crate::config::{BASE_VERSION, detect_system_language};
use crate::launcher::{self, LauncherStatus};
use serde::Serialize;
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const MAX_REQ_BYTES: usize = 64 * 1024;
const RELEASES_URL: &str = "https://github.com/Floratina/Antigravity-HUD/releases";

fn open_releases_page() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", RELEASES_URL])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .is_ok()
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(RELEASES_URL)
            .spawn()
            .is_ok()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(RELEASES_URL)
            .spawn()
            .is_ok()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HudLiveStatus {
    pub version: String,
    pub patch_version: String,
    pub enabled: bool,
    pub language: String,
    pub language_preference: String,
    pub app_language: String,
    pub cdp_connected: bool,
    pub attached_targets: usize,
    pub active_channel: String,
    pub i18n_enabled: bool,
    pub metrics_enabled: bool,
    pub hud_i18n: BTreeMap<String, String>,
    pub launcher: LauncherStatus,
    #[serde(skip_serializing)]
    pub port_files: Vec<PathBuf>,
}

impl Default for HudLiveStatus {
    fn default() -> Self {
        let language = detect_system_language();
        Self {
            version: BASE_VERSION.to_string(),
            patch_version: BASE_VERSION.to_string(),
            enabled: true,
            language: language.to_string(),
            language_preference: "auto".to_string(),
            app_language: "off".to_string(),
            cdp_connected: false,
            attached_targets: 0,
            active_channel: "auto".to_string(),
            i18n_enabled: false,
            metrics_enabled: true,
            hud_i18n: BTreeMap::new(),
            launcher: LauncherStatus {
                platform: launcher::platform_name().to_string(),
                ..LauncherStatus::default()
            },
            port_files: Vec::new(),
        }
    }
}

pub type SharedHudState = Arc<Mutex<HudLiveStatus>>;

fn push_script_json(html: &mut String, json: &str) {
    let mut start = 0;
    for (i, ch) in json.char_indices() {
        let escaped = match ch {
            '<' => r"\u003c",
            '>' => r"\u003e",
            '&' => r"\u0026",
            '\u{2028}' => r"\u2028",
            '\u{2029}' => r"\u2029",
            _ => continue,
        };
        html.push_str(&json[start..i]);
        html.push_str(escaped);
        start = i + ch.len_utf8();
    }
    html.push_str(&json[start..]);
}

fn render_aux_pane_html(status: &HudLiveStatus) -> String {
    const OPEN_SCRIPT: &str = "<script>window.__AG_AUX_INIT_STATUS__=";
    const CLOSE_SCRIPT: &str = ";</script>\n";
    let (head, rest) = AUX_PANE_HTML.split_once("</head>").expect("aux pane has a head");
    let json = serde_json::to_string(status).expect("HUD status is JSON-serializable");
    let mut html = String::with_capacity(
        AUX_PANE_HTML.len() + OPEN_SCRIPT.len() + CLOSE_SCRIPT.len() + json.len(),
    );
    html.push_str(head);
    html.push_str(OPEN_SCRIPT);
    push_script_json(&mut html, &json);
    html.push_str(CLOSE_SCRIPT);
    html.push_str("</head>");
    html.push_str(rest);
    html
}

fn default_not_connected_message(language: &str) -> &'static str {
    match language {
        "zh-CN" => "主窗口尚未连接，请先重启并启用 HUD",
        "zh-HK" => "主視窗尚未連線，請先重啟並啟用 HUD",
        "ja" => "メインウィンドウが未接続です。先に再起動して HUD を有効化してください",
        _ => "Main window not connected yet. Relaunch first to enable HUD.",
    }
}

struct HttpRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
}

fn decode_query_component(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_http_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(2500)));

    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];
    let header_end;
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => return None,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = pos;
                    break;
                }
                if buf.len() > MAX_REQ_BYTES {
                    return None;
                }
            }
            Err(_) => return None,
        }
    }

    let head_str = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head_str.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_ascii_uppercase();
    let target = parts.next()?;

    let (raw_path, raw_query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    };

    let mut query = HashMap::new();
    if !raw_query.is_empty() {
        for pair in raw_query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => (pair, ""),
            };
            query.insert(
                decode_query_component(k).to_ascii_lowercase(),
                decode_query_component(v),
            );
        }
    }

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    // Drain any small request body cleanly so keep-alive/close never resets TCP
    if let Some(cl_str) = headers.get("content-length") {
        if let Ok(cl) = cl_str.parse::<usize>() {
            let body_have = buf.len().saturating_sub(header_end + 4);
            let mut need = cl.min(MAX_REQ_BYTES).saturating_sub(body_have);
            while need > 0 {
                let to_read = need.min(tmp.len());
                match stream.read(&mut tmp[..to_read]) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => need -= n,
                }
            }
        }
    }

    Some(HttpRequest {
        method,
        path: raw_path.to_string(),
        query,
        headers,
    })
}

fn is_allowed_loopback_request(req: &HttpRequest) -> bool {
    if let Some(host) = req.headers.get("host") {
        let lower = host.to_ascii_lowercase();
        let host_ok = lower == "127.0.0.1"
            || lower.starts_with("127.0.0.1:")
            || lower == "localhost"
            || lower.starts_with("localhost:")
            || lower == "[::1]"
            || lower.starts_with("[::1]:");
        if !host_ok {
            return false;
        }
    }
    if let Some(origin) = req.headers.get("origin") {
        let lower = origin.to_ascii_lowercase();
        if !lower.is_empty() && lower != "null" {
            let origin_ok = lower.starts_with("http://127.0.0.1")
                || lower.starts_with("https://127.0.0.1")
                || lower.starts_with("http://localhost")
                || lower.starts_with("https://localhost")
                || lower.starts_with("http://[::1]")
                || lower.starts_with("https://[::1]")
                || lower.starts_with("plugin://")
                || lower.starts_with("vscode-file://");
            if !origin_ok {
                return false;
            }
        }
    }
    true
}

fn validate_sidecar_token(req: &HttpRequest, expected_token: Option<&str>) -> bool {
    let Some(expected) = expected_token.filter(|t| !t.is_empty()) else {
        return true;
    };
    if let Some(hdr) = req.headers.get("x-sidecar-token") {
        if hdr == expected {
            return true;
        }
    }
    if let Some(q) = req.query.get("token") {
        if q == expected {
            return true;
        }
    }
    false
}

fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store, no-cache, must-revalidate\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        status,
        reason,
        content_type,
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn handle_connection(
    mut stream: TcpStream,
    state: &SharedHudState,
    event_tx: &Sender<DaemonEvent>,
    ui_token: Option<&str>,
) {
    let Some(req) = parse_http_request(&mut stream) else {
        return;
    };

    if !is_allowed_loopback_request(&req) {
        write_http_response(
            &mut stream,
            403,
            "Forbidden",
            "application/json; charset=utf-8",
            br#"{"ok":false,"error":"forbidden host or origin"}"#,
        );
        return;
    }

    if req.method != "GET" && req.method != "HEAD" && !validate_sidecar_token(&req, ui_token) {
        write_http_response(
            &mut stream,
            401,
            "Unauthorized",
            "application/json; charset=utf-8",
            br#"{"ok":false,"error":"unauthorized"}"#,
        );
        return;
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/") | ("GET", "/index.html") => {
            let html = state
                .lock()
                .map(|snap| render_aux_pane_html(&snap))
                .unwrap_or_else(|_| render_aux_pane_html(&HudLiveStatus::default()));
            write_http_response(
                &mut stream,
                200,
                "OK",
                "text/html; charset=utf-8",
                html.as_bytes(),
            );
        }
        ("GET", "/preload.js") => {
            write_http_response(
                &mut stream,
                200,
                "OK",
                "application/javascript; charset=utf-8",
                PRELOAD_BRIDGE_JS.as_bytes(),
            );
        }
        ("GET", "/api/status") => {
            let snap = state.lock().map(|g| g.clone()).unwrap_or_default();
            let body = serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec());
            write_http_response(
                &mut stream,
                200,
                "OK",
                "application/json; charset=utf-8",
                &body,
            );
        }
        ("POST", "/api/provision") => {
            let l_status = launcher::ensure_launch_entries_configured();
            if let Ok(mut g) = state.lock() {
                g.launcher = l_status.clone();
            }
            let body = serde_json::to_vec(&json!({
                "ok": l_status.last_error.is_none(),
                "launcher": l_status,
            }))
            .unwrap_or_else(|_| b"{}".to_vec());
            write_http_response(
                &mut stream,
                200,
                "OK",
                "application/json; charset=utf-8",
                &body,
            );
        }
        ("POST", "/api/relaunch") => {
            // Re-run provisioning first so shortcuts & read-only paths are up to date
            let l_status = launcher::ensure_launch_entries_configured();
            let port_files = if let Ok(mut g) = state.lock() {
                g.launcher = l_status.clone();
                g.port_files.clone()
            } else {
                Vec::new()
            };
            let res = launcher::trigger_host_relaunch(&port_files, &l_status.read_only_paths);
            let status_code = if res.ok { 200 } else { 500 };
            let reason = if res.ok { "OK" } else { "Internal Server Error" };
            let body = serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec());
            write_http_response(
                &mut stream,
                status_code,
                reason,
                "application/json; charset=utf-8",
                &body,
            );
        }
        ("POST", "/api/open-settings") => {
            let not_conn_msg = state
                .lock()
                .map(|g| {
                    (!g.cdp_connected).then(|| {
                        g.hud_i18n
                            .get("aux.err_not_connected")
                            .map(String::as_str)
                            .unwrap_or_else(|| default_not_connected_message(&g.language))
                            .to_owned()
                    })
                })
                .unwrap_or_else(|_| {
                    Some(default_not_connected_message(detect_system_language()).to_owned())
                });
            if let Some(not_conn_msg) = not_conn_msg {
                let body = serde_json::to_vec(&json!({
                    "ok": false,
                    "error": not_conn_msg,
                }))
                .unwrap_or_else(|_| br#"{"ok":false}"#.to_vec());
                write_http_response(
                    &mut stream,
                    200,
                    "OK",
                    "application/json; charset=utf-8",
                    &body,
                );
            } else {
                let _ = event_tx.send(DaemonEvent::OpenSettings);
                write_http_response(
                    &mut stream,
                    200,
                    "OK",
                    "application/json; charset=utf-8",
                    br#"{"ok":true}"#,
                );
            }
        }
        ("POST", "/api/open-releases") => {
            let ok = open_releases_page();
            let body = if ok {
                br#"{"ok":true}"#.as_slice()
            } else {
                br#"{"ok":false}"#.as_slice()
            };
            write_http_response(
                &mut stream,
                200,
                "OK",
                "application/json; charset=utf-8",
                body,
            );
        }
        _ => {
            write_http_response(
                &mut stream,
                404,
                "Not Found",
                "text/plain; charset=utf-8",
                b"Not found",
            );
        }
    }
}

pub fn start_if_configured(state: SharedHudState, event_tx: Sender<DaemonEvent>) -> Option<u16> {
    let port_str = env::var("ANTIGRAVITY_SIDECAR_WEB_PORT").ok()?;
    let port: u16 = port_str.trim().parse().ok()?;
    if port == 0 {
        return None;
    }
    let ui_token = env::var("ANTIGRAVITY_SIDECAR_UI_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(err) => {
            eprintln!("[Sidecar WebUI] Failed to bind 127.0.0.1:{}: {}", port, err);
            return None;
        }
    };

    println!("[sidecar] listening on 127.0.0.1:{}", port);

    thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else {
                continue;
            };
            let st = Arc::clone(&state);
            let tx = event_tx.clone();
            let tok = ui_token.clone();
            thread::spawn(move || {
                handle_connection(stream, &st, &tx, tok.as_deref());
            });
        }
    });

    Some(port)
}

const PRELOAD_BRIDGE_JS: &str = r#"(function () {
  var params = new URLSearchParams(window.location.search);
  var token = params.get('token') || '';

  function parseColorRgb(raw) {
    if (!raw || typeof raw !== 'string') return null;
    var s = raw.trim();
    var hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      var h = hex[1];
      if (h.length === 3) {
        return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
      }
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    var rgb = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    return null;
  }

  function syncThemeMode(bgVal) {
    var rgb = parseColorRgb(bgVal);
    if (!rgb) return;
    var lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    document.documentElement.setAttribute('data-theme', lum < 0.48 ? 'dark' : 'light');
  }

  window.addEventListener('message', function (event) {
    if (event.data && event.data.type === 'theme-change') {
      var vars = (event.data.payload && event.data.payload.cssVariables) || {};
      var keys = Object.keys(vars);
      for (var i = 0; i < keys.length; i++) {
        document.documentElement.style.setProperty(keys[i], vars[keys[i]]);
      }
      if (vars['--background']) syncThemeMode(vars['--background']);
    }
  });

  if (window.parent && window.parent !== window) {
    var pureMods = { Control: 1, Meta: 1, Alt: 1, Shift: 1, AltGraph: 1 };
    window.addEventListener('keydown', function (e) {
      if (e.defaultPrevented || e.isComposing || pureMods[e.key]) return;
      if (!e.ctrlKey && !e.metaKey && !e.altKey) return;
      var k = String(e.key || '').toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (k === 'c' || k === 'x' || k === 'v')) return;
      window.parent.postMessage({
        type: 'sidecar-key-event',
        payload: {
          eventType: 'keydown',
          key: e.key,
          code: e.code || '',
          ctrlKey: Boolean(e.ctrlKey),
          metaKey: Boolean(e.metaKey),
          altKey: Boolean(e.altKey),
          shiftKey: Boolean(e.shiftKey),
          repeat: Boolean(e.repeat)
        }
      }, '*');
    });
  }

  window.__agSidecarFetch = function (url, opts) {
    var options = Object.assign({}, opts || {});
    var headers = new Headers(options.headers || {});
    if (options.method && options.method !== 'GET') {
      headers.set('Content-Type', 'application/json');
    }
    if (token) headers.set('X-Sidecar-Token', token);
    options.headers = headers;
    return fetch(url, options);
  };
})();
"#;

const AUX_PANE_HTML: &str = r#"<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Antigravity HUD</title>
<script src="/preload.js"></script>
<style>
  :root {
    color-scheme: light;
    --bg: var(--background, #f7f7f8);
    --fg: var(--foreground, #14171a);
    --fg-2: var(--secondary-foreground, #454c54);
    --fg-3: var(--muted-foreground, #6b7280);
    --line: var(--border, rgba(15, 23, 42, 0.09));
    --surface: color-mix(in srgb, var(--fg) 4.2%, transparent);
    --surface-hover: color-mix(in srgb, var(--fg) 7.5%, transparent);
    --toast-info-bg: color-mix(in srgb, var(--fg) 7.5%, var(--bg));
    --primary-bg: var(--primary, #2b7fff);
    --primary-fg: var(--primary-foreground, #ffffff);
    --ok-fg: #0f8a5f;
    --ok-soft: rgba(16, 185, 129, 0.11);
    --ok-toast-bg: color-mix(in srgb, #10b981 14%, var(--bg));
    --warn-fg: #a16207;
    --warn-soft: rgba(245, 158, 11, 0.13);
    --err-fg: var(--error, #c83333);
    --err-toast-bg: color-mix(in srgb, #dc2626 13%, var(--bg));
    --font: var(--font-family, "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    --mono: var(--editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  }

  :root[data-theme="dark"] {
    color-scheme: dark;
    --bg: var(--background, #0d1219);
    --fg: var(--foreground, #eaf2f2);
    --fg-2: var(--secondary-foreground, #b8c4ce);
    --fg-3: var(--muted-foreground, #8593a1);
    --line: var(--border, rgba(255, 255, 255, 0.09));
    --surface: color-mix(in srgb, var(--fg) 5.5%, transparent);
    --surface-hover: color-mix(in srgb, var(--fg) 9.5%, transparent);
    --toast-info-bg: color-mix(in srgb, var(--fg) 8.5%, var(--bg));
    --ok-fg: #34d399;
    --ok-soft: rgba(52, 211, 153, 0.14);
    --ok-toast-bg: color-mix(in srgb, #34d399 15%, var(--bg));
    --warn-fg: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.14);
    --err-fg: #f87171;
    --err-toast-bg: color-mix(in srgb, #f87171 16%, var(--bg));
  }

  * {
    box-sizing: border-box;
  }

  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-synthesis-weight: none;
    font-size: 13px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }

  button {
    font: inherit;
    color: inherit;
  }

  .wrap {
    max-width: 440px;
    margin: 0 auto;
    padding: 20px 18px 68px;
  }

  .head {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .title-group {
    display: inline-flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
  }

  .title {
    font-size: 15px;
    font-weight: 500;
    letter-spacing: -0.01em;
    color: var(--fg);
  }

  .ver {
    font-size: 11.5px;
    color: var(--fg-3);
    font-variant-numeric: tabular-nums;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1.3;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background-color 0.2s ease, color 0.2s ease;
  }

  .badge[data-tone="warn"] {
    background: var(--warn-soft);
    color: var(--warn-fg);
  }

  .badge[data-tone="ok"] {
    background: var(--ok-soft);
    color: var(--ok-fg);
  }

  .badge[data-tone="neutral"] {
    background: var(--surface);
    color: var(--fg-2);
  }

  .badge svg {
    width: 13px;
    height: 13px;
    flex: none;
  }

  .desc {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.55;
    color: var(--fg-2);
  }

  .actions {
    display: flex;
    flex-direction: column;
    margin-top: 14px;
  }

  .action-links {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px 16px;
    margin-top: 10px;
  }

  .settings-link {
    appearance: none;
    border: none;
    background: transparent;
    padding: 2px 0;
    margin: 0;
    font-size: 12.5px;
    line-height: 1.4;
    color: var(--primary-bg);
    cursor: pointer;
    text-align: left;
    text-decoration: none;
    transition: opacity 0.14s ease;
  }

  .settings-link.ext-link {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    white-space: nowrap;
  }

  .settings-link.ext-link svg {
    width: 12px;
    height: 12px;
    flex: none;
  }

  .settings-link:hover:not(:disabled) {
    text-decoration: underline;
    text-underline-offset: 2.5px;
  }

  .settings-link:disabled {
    opacity: 0.48;
    cursor: default;
  }

  .btn-main {
    appearance: none;
    border: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    width: 100%;
    height: 36px;
    padding: 0 14px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    will-change: transform;
    transform-origin: center center;
    transition:
      transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1),
      background-color 160ms ease,
      color 160ms ease,
      opacity 160ms ease;
  }

  .btn-main[data-variant="primary"] {
    background: var(--primary-bg);
    color: var(--primary-fg);
  }

  .btn-main[data-variant="primary"]:hover:not(:disabled) {
    background: color-mix(in srgb, var(--primary-bg) 88%, var(--fg));
  }

  .btn-main[data-variant="secondary"] {
    background: var(--surface);
    color: var(--fg);
  }

  .btn-main[data-variant="secondary"]:hover:not(:disabled) {
    background: var(--surface-hover);
  }

  .btn-main:active:not(:disabled) {
    transform: scale(0.97);
  }

  .btn-main:disabled {
    opacity: 0.62;
    cursor: default;
  }

  .btn-main svg {
    width: 15px;
    height: 15px;
    flex: none;
  }

  .spin {
    animation: hud-spin 0.9s linear infinite;
  }

  @keyframes hud-spin {
    to { transform: rotate(360deg); }
  }

  .divider {
    height: 1px;
    margin: 12px 0 8px;
    background: var(--line);
  }

  .rows {
    display: flex;
    flex-direction: column;
  }

  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 0;
  }

  .row + .row {
    border-top: 1px solid color-mix(in srgb, var(--line) 72%, transparent);
  }

  .row-k {
    font-size: 12.5px;
    color: var(--fg-2);
    white-space: nowrap;
  }

  .row-v {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    color: var(--fg);
    text-align: right;
    min-width: 0;
  }

  .row-v[data-tone="ok"] {
    color: var(--ok-fg);
  }

  .row-v[data-tone="warn"] {
    color: var(--warn-fg);
  }

  .row-v[data-tone="muted"] {
    color: var(--fg-3);
  }

  .link-btn {
    appearance: none;
    border: none;
    background: transparent;
    padding: 2px 4px;
    border-radius: 4px;
    font-size: 12px;
    color: var(--primary-bg);
    cursor: pointer;
    transition: opacity 0.15s ease;
  }

  .link-btn:hover:not(:disabled) {
    opacity: 0.78;
  }

  .link-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .disclosure {
    margin-top: 6px;
  }

  .disc-trigger {
    appearance: none;
    border: none;
    background: transparent;
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 8px 0;
    font-size: 12px;
    color: var(--fg-3);
    cursor: pointer;
    transition: color 0.15s ease;
  }

  .disc-trigger:hover {
    color: var(--fg-2);
  }

  .disc-trigger svg {
    width: 14px;
    height: 14px;
    transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
  }

  .disclosure[data-open="1"] .disc-trigger svg {
    transform: rotate(180deg);
  }

  .disc-body {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    transition: grid-template-rows 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
  }

  .disclosure[data-open="1"] .disc-body {
    grid-template-rows: 1fr;
    opacity: 1;
  }

  .disc-inner {
    overflow: hidden;
    min-height: 0;
  }

  .path-list {
    margin: 4px 0 0;
    padding: 10px 11px;
    border-radius: 7px;
    background: var(--surface);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .path-group-label {
    font-size: 11px;
    color: var(--fg-3);
  }

  .path-item {
    font-family: var(--mono);
    font-size: 11px;
    line-height: 1.45;
    color: var(--fg-2);
    word-break: break-all;
  }

  .path-item.is-ro {
    color: var(--warn-fg);
  }

  .path-empty {
    font-size: 11.5px;
    color: var(--fg-3);
  }

  .toast-wrap {
    position: fixed;
    left: 16px;
    right: 16px;
    bottom: 18px;
    display: flex;
    justify-content: center;
    pointer-events: none;
    z-index: 20;
  }

  .toast {
    max-width: 100%;
    padding: 8px 14px;
    border-radius: 8px;
    border: none;
    box-shadow: none;
    font-size: 12px;
    line-height: 1.45;
    text-align: center;
    opacity: 0;
    transition: opacity 0.28s ease;
  }

  .toast[data-show="1"] {
    opacity: 1;
  }

  .toast[data-tone="info"] {
    background: var(--toast-info-bg);
    color: var(--fg-2);
  }

  .toast[data-tone="ok"] {
    background: var(--ok-toast-bg);
    color: var(--ok-fg);
  }

  .toast[data-tone="err"] {
    background: var(--err-toast-bg);
    color: var(--err-fg);
  }
</style>
</head>
<body>
  <main class="wrap">
    <section class="head">
      <div class="title-row">
        <div class="title-group">
          <div class="title">Antigravity HUD</div>
          <span class="ver" id="hud-ver">v2.0.4</span>
        </div>
        <span class="badge" id="hud-badge" data-tone="neutral">
          <svg id="hud-badge-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="8" cy="8" r="5.5"></circle>
            <path d="M8 5.2v3.1l2 1.2"></path>
          </svg>
          <span id="hud-badge-text">正在检查</span>
        </span>
      </div>
      <p class="desc" id="hud-desc">正在检查插件状态…</p>
    </section>

    <div class="actions">
      <button type="button" class="btn-main" id="btn-relaunch" data-variant="primary">
        <svg id="btn-relaunch-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
          <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6"></path>
          <path d="M13.5 2.75v2.9h-2.9"></path>
        </svg>
        <span id="btn-relaunch-text">重启并启用</span>
      </button>
    </div>

    <div class="action-links">
      <button type="button" class="settings-link" id="btn-open-settings">转到设置页面</button>
      <a class="settings-link ext-link" id="link-releases" href="https://github.com/Floratina/Antigravity-HUD/releases" target="_blank" rel="noopener noreferrer">
        <span id="lbl-link-releases">查看更新</span>
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3.5 8.5L8.5 3.5M4.5 3.5H8.5V7.5"></path>
        </svg>
      </a>
    </div>

    <div class="divider"></div>

    <section class="rows" id="rows-sec" aria-label="运行状态">
      <div class="row">
        <span class="row-k" id="lbl-row-engine">后台服务</span>
        <span class="row-v" id="row-engine">正在运行</span>
      </div>
      <div class="row">
        <span class="row-k" id="lbl-row-launcher">启动参数</span>
        <span class="row-v" id="row-launcher">
          <span id="row-launcher-text">正在检查…</span>
          <button type="button" class="link-btn" id="btn-recheck">重新检测</button>
        </span>
      </div>
      <div class="row">
        <span class="row-k" id="lbl-row-cdp">主窗口</span>
        <span class="row-v" id="row-cdp">未连接</span>
      </div>
    </section>

    <section class="disclosure" id="disc-paths" data-open="0">
      <button type="button" class="disc-trigger" id="btn-disc">
        <span id="lbl-disc-paths">查看启动项</span>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4.2 6.2 8 10l3.8-3.8"></path>
        </svg>
      </button>
      <div class="disc-body">
        <div class="disc-inner">
          <div class="path-list" id="path-list">
            <div class="path-empty">暂无启动项</div>
          </div>
        </div>
      </div>
    </section>
  </main>

  <div class="toast-wrap" aria-live="polite" aria-atomic="true">
    <div class="toast" id="hud-toast" data-show="0" data-tone="info"></div>
  </div>

<script>
(function () {
  var elVer = document.getElementById('hud-ver');
  var elBadge = document.getElementById('hud-badge');
  var elBadgeIcon = document.getElementById('hud-badge-icon');
  var elBadgeText = document.getElementById('hud-badge-text');
  var elDesc = document.getElementById('hud-desc');
  var btnRelaunch = document.getElementById('btn-relaunch');
  var btnRelaunchIcon = document.getElementById('btn-relaunch-icon');
  var btnRelaunchText = document.getElementById('btn-relaunch-text');
  var btnOpenSettings = document.getElementById('btn-open-settings');
  var linkReleases = document.getElementById('link-releases');
  var lblLinkReleases = document.getElementById('lbl-link-releases');
  var elToast = document.getElementById('hud-toast');
  var elRowsSec = document.getElementById('rows-sec');
  var elLblEngine = document.getElementById('lbl-row-engine');
  var elRowEngine = document.getElementById('row-engine');
  var elLblLauncher = document.getElementById('lbl-row-launcher');
  var elLauncherText = document.getElementById('row-launcher-text');
  var elLauncherRow = document.getElementById('row-launcher');
  var elLblCdp = document.getElementById('lbl-row-cdp');
  var elCdp = document.getElementById('row-cdp');
  var btnRecheck = document.getElementById('btn-recheck');
  var disc = document.getElementById('disc-paths');
  var btnDisc = document.getElementById('btn-disc');
  var elLblDiscPaths = document.getElementById('lbl-disc-paths');
  var elPathList = document.getElementById('path-list');

  var ICON_CHECK = '<circle cx="8" cy="8" r="5.5"></circle><path d="m5.5 8.1 1.7 1.7 3.3-3.5"></path>';
  var ICON_WAIT = '<circle cx="8" cy="8" r="5.5"></circle><path d="M8 5.1v3.2l2 1.2"></path>';

  var AUX_FALLBACK = {
    'aux.page_title': '重启并启用 HUD',
    'aux.badge_checking': '正在检查',
    'aux.badge_enabled': '已启用',
    'aux.badge_disabled': '未启用',
    'aux.desc_checking': '正在检查插件状态…',
    'aux.desc_enabled_ro': '插件已就绪。部分公共快捷方式需要管理员权限，可点击下方按钮完成授权并重启。',
    'aux.desc_enabled_ok': '插件已就绪。插件会在通过快捷方式启用 Antigravity 时自动加载。',
    'aux.desc_disabled_darwin': '受系统应用签名限制，请点击下方按钮重启 Antigravity 以启用插件。',
    'aux.desc_disabled_ro': '部分公共快捷方式需要管理员权限。点击下方按钮完成授权并重启 Antigravity。',
    'aux.desc_disabled_configured': '启动参数已配置完成。重启 Antigravity 后即可生效。',
    'aux.desc_disabled_default': '点击下方按钮重启 Antigravity，即可启用插件。',
    'aux.btn_relaunch_enable': '重启并启用',
    'aux.btn_relaunch_auth': '授权并重启',
    'aux.btn_relaunch_plain': '重启 Antigravity',
    'aux.btn_relaunching': '正在重启…',
    'aux.btn_open_settings': '转到设置页面',
    'aux.link_releases': '查看更新',
    'aux.rows_aria': '运行状态',
    'aux.row_engine': '后台服务',
    'aux.val_running': '正在运行',
    'aux.row_launcher': '启动参数',
    'aux.val_checking': '正在检查…',
    'aux.val_darwin_relaunch': '重启时附带',
    'aux.val_need_admin': '需要管理员权限',
    'aux.val_configured_n': '已配置（{0} 项）',
    'aux.val_no_shortcuts': '未检测到快捷方式',
    'aux.btn_recheck': '重新检测',
    'aux.btn_rechecking': '正在检测…',
    'aux.row_window': '主窗口',
    'aux.val_unconnected': '未连接',
    'aux.val_connected_n': '已连接（{0} 个窗口）',
    'aux.disc_view_paths': '查看启动项',
    'aux.path_empty_init': '暂无启动项',
    'aux.path_empty_darwin': '系统应用受签名保护，将在重启时自动附带启动参数。',
    'aux.path_empty_other': '未检测到快捷方式，点击上方按钮重启即可启用。',
    'aux.path_group_cfg': '已配置（{0}）',
    'aux.path_group_ro': '需要管理员权限（{0}）',
    'aux.toast_preparing': '正在准备重启 Antigravity…',
    'aux.toast_relaunching': '正在关闭并重新打开 Antigravity…',
    'aux.toast_relaunch_fail': '重启失败，请完全退出 Antigravity 后手动打开。',
    'aux.toast_updated_n': '已更新 {0} 项启动参数。',
    'aux.toast_ro_warn': '部分公共快捷方式需要管理员权限。',
    'aux.toast_all_configured': '所有启动项均已配置完成。',
    'aux.toast_no_shortcuts': '未检测到快捷方式。',
    'aux.toast_check_fail': '检测失败，请稍后重试。',
    'aux.toast_open_settings_first': '请先点击上方按钮重启并启用 HUD。',
    'aux.toast_open_settings_fail': '未能打开设置页面，请手动前往 插件 > 已安装。'
  };

  var curHudI18n = {};
  var curLang = 'zh-CN';
  var relaunching = false;
  var rechecking = false;
  var latestStatus = null;
  var toastTimer = 0;

  function auxT(key, vars) {
    var tpl = (curHudI18n && typeof curHudI18n[key] === 'string' && curHudI18n[key]) || AUX_FALLBACK[key] || key;
    if (!vars) return tpl;
    var list = Array.isArray(vars) ? vars : [vars];
    return tpl.replace(/\{(\d+)\}/g, function (m, idx) {
      var i = Number(idx);
      return i >= 0 && i < list.length && list[i] !== undefined ? String(list[i]) : m;
    });
  }

  function applyStaticAuxLabels() {
    document.documentElement.setAttribute('lang', curLang || 'zh-CN');
    document.title = auxT('aux.page_title');
    if (btnOpenSettings) btnOpenSettings.textContent = auxT('aux.btn_open_settings');
    if (lblLinkReleases) lblLinkReleases.textContent = auxT('aux.link_releases');
    if (elRowsSec) elRowsSec.setAttribute('aria-label', auxT('aux.rows_aria'));
    if (elLblEngine) elLblEngine.textContent = auxT('aux.row_engine');
    if (elRowEngine) elRowEngine.textContent = auxT('aux.val_running');
    if (elLblLauncher) elLblLauncher.textContent = auxT('aux.row_launcher');
    if (elLblCdp) elLblCdp.textContent = auxT('aux.row_window');
    if (elLblDiscPaths) elLblDiscPaths.textContent = auxT('aux.disc_view_paths');
    if (!rechecking && btnRecheck) btnRecheck.textContent = auxT('aux.btn_recheck');
  }

  function showToast(text, tone, durationMs) {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = 0;
    }
    if (!text) {
      elToast.setAttribute('data-show', '0');
      return;
    }
    elToast.setAttribute('data-tone', tone || 'info');
    elToast.textContent = text;
    elToast.setAttribute('data-show', '1');
    toastTimer = setTimeout(function () {
      toastTimer = 0;
      elToast.setAttribute('data-show', '0');
    }, typeof durationMs === 'number' ? durationMs : 5000);
  }

  function renderPaths(launcher) {
    elPathList.innerHTML = '';
    var cfg = Array.isArray(launcher.configuredPaths) ? launcher.configuredPaths : [];
    var ro = Array.isArray(launcher.readOnlyPaths) ? launcher.readOnlyPaths : [];
    if (cfg.length === 0 && ro.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'path-empty';
      empty.textContent = launcher.platform === 'darwin'
        ? auxT('aux.path_empty_darwin')
        : auxT('aux.path_empty_other');
      elPathList.appendChild(empty);
      return;
    }
    if (cfg.length > 0) {
      var lbl = document.createElement('div');
      lbl.className = 'path-group-label';
      lbl.textContent = auxT('aux.path_group_cfg', [cfg.length]);
      elPathList.appendChild(lbl);
      for (var i = 0; i < cfg.length; i++) {
        var d = document.createElement('div');
        d.className = 'path-item';
        d.textContent = cfg[i];
        elPathList.appendChild(d);
      }
    }
    if (ro.length > 0) {
      var lblRo = document.createElement('div');
      lblRo.className = 'path-group-label';
      lblRo.textContent = auxT('aux.path_group_ro', [ro.length]);
      elPathList.appendChild(lblRo);
      for (var j = 0; j < ro.length; j++) {
        var r = document.createElement('div');
        r.className = 'path-item is-ro';
        r.textContent = ro[j];
        elPathList.appendChild(r);
      }
    }
  }

  function render(st) {
    if (!st) return;
    latestStatus = st;
    if (typeof st.language === 'string' && st.language) {
      curLang = st.language;
    }
    if (st.hudI18n && typeof st.hudI18n === 'object') {
      curHudI18n = st.hudI18n;
    }
    applyStaticAuxLabels();

    var launcher = st.launcher || {};
    var connected = Boolean(st.cdpConnected);
    var hasRo = Boolean(launcher.hasReadOnlyShortcuts);
    var cfgCount = Array.isArray(launcher.configuredPaths) ? launcher.configuredPaths.length : 0;

    elVer.textContent = 'v' + (st.version || '2.0.4');

    if (connected) {
      elBadge.setAttribute('data-tone', 'ok');
      elBadgeIcon.innerHTML = ICON_CHECK;
      elBadgeText.textContent = auxT('aux.badge_enabled');
      if (hasRo) {
        elDesc.textContent = auxT('aux.desc_enabled_ro');
      } else {
        elDesc.textContent = auxT('aux.desc_enabled_ok');
      }
      elCdp.textContent = auxT('aux.val_connected_n', [st.attachedTargets || 1]);
      elCdp.setAttribute('data-tone', 'ok');
    } else {
      elBadge.setAttribute('data-tone', 'warn');
      elBadgeIcon.innerHTML = ICON_WAIT;
      elBadgeText.textContent = auxT('aux.badge_disabled');
      if (launcher.platform === 'darwin') {
        elDesc.textContent = auxT('aux.desc_disabled_darwin');
      } else if (hasRo) {
        elDesc.textContent = auxT('aux.desc_disabled_ro');
      } else if (launcher.configured) {
        elDesc.textContent = auxT('aux.desc_disabled_configured');
      } else {
        elDesc.textContent = auxT('aux.desc_disabled_default');
      }
      elCdp.textContent = auxT('aux.val_unconnected');
      elCdp.setAttribute('data-tone', 'warn');
    }

    if (!launcher.checked) {
      elLauncherText.textContent = auxT('aux.val_checking');
      elLauncherRow.setAttribute('data-tone', 'muted');
    } else if (launcher.platform === 'darwin') {
      elLauncherText.textContent = auxT('aux.val_darwin_relaunch');
      elLauncherRow.setAttribute('data-tone', 'muted');
    } else if (hasRo) {
      elLauncherText.textContent = auxT('aux.val_need_admin');
      elLauncherRow.setAttribute('data-tone', 'warn');
    } else if (launcher.configured) {
      elLauncherText.textContent = auxT('aux.val_configured_n', [cfgCount]);
      elLauncherRow.setAttribute('data-tone', 'ok');
    } else {
      elLauncherText.textContent = auxT('aux.val_no_shortcuts');
      elLauncherRow.setAttribute('data-tone', 'muted');
    }

    if (!relaunching) {
      btnRelaunch.disabled = false;
      btnRelaunchIcon.classList.remove('spin');
      if (connected) {
        btnRelaunch.setAttribute('data-variant', hasRo ? 'primary' : 'secondary');
        btnRelaunchText.textContent = hasRo ? auxT('aux.btn_relaunch_auth') : auxT('aux.btn_relaunch_plain');
      } else {
        btnRelaunch.setAttribute('data-variant', 'primary');
        btnRelaunchText.textContent = hasRo ? auxT('aux.btn_relaunch_auth') : auxT('aux.btn_relaunch_enable');
      }
    } else {
      btnRelaunchText.textContent = auxT('aux.btn_relaunching');
    }

    renderPaths(launcher);
  }

  async function refreshStatus() {
    try {
      var res = await window.__agSidecarFetch('/api/status', { method: 'GET' });
      if (!res.ok) return;
      var data = await res.json();
      render(data);
    } catch (e) {}
  }

  btnRelaunch.addEventListener('click', async function () {
    if (relaunching) return;
    relaunching = true;
    btnRelaunch.disabled = true;
    btnRelaunchIcon.classList.add('spin');
    btnRelaunchText.textContent = auxT('aux.btn_relaunching');
    showToast(auxT('aux.toast_preparing'), 'info', 5000);
    try {
      var res = await window.__agSidecarFetch('/api/relaunch', { method: 'POST', body: '{}' });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'relaunch failed');
      }
      showToast(auxT('aux.toast_relaunching'), 'ok', 5000);
    } catch (err) {
      relaunching = false;
      btnRelaunch.disabled = false;
      btnRelaunchIcon.classList.remove('spin');
      showToast(auxT('aux.toast_relaunch_fail'), 'err', 5000);
      if (latestStatus) render(latestStatus);
    }
  });

  btnRecheck.addEventListener('click', async function () {
    if (rechecking) return;
    rechecking = true;
    btnRecheck.disabled = true;
    btnRecheck.textContent = auxT('aux.btn_rechecking');
    try {
      var res = await window.__agSidecarFetch('/api/provision', { method: 'POST', body: '{}' });
      var data = await res.json().catch(function () { return {}; });
      if (data && data.launcher) {
        var updatedCount = Array.isArray(data.launcher.updatedPaths) ? data.launcher.updatedPaths.length : 0;
        if (updatedCount > 0) {
          showToast(auxT('aux.toast_updated_n', [updatedCount]), 'ok', 5000);
        } else if (data.launcher.hasReadOnlyShortcuts) {
          showToast(auxT('aux.toast_ro_warn'), 'info', 5000);
        } else if (data.launcher.configured) {
          showToast(auxT('aux.toast_all_configured'), 'info', 5000);
        } else {
          showToast(auxT('aux.toast_no_shortcuts'), 'info', 5000);
        }
      }
      await refreshStatus();
    } catch (e) {
      showToast(auxT('aux.toast_check_fail'), 'err', 5000);
    } finally {
      rechecking = false;
      btnRecheck.disabled = false;
      btnRecheck.textContent = auxT('aux.btn_recheck');
    }
  });

  btnDisc.addEventListener('click', function () {
    var open = disc.getAttribute('data-open') === '1';
    disc.setAttribute('data-open', open ? '0' : '1');
  });

  if (btnOpenSettings) {
    btnOpenSettings.addEventListener('click', async function () {
      try {
        var res = await window.__agSidecarFetch('/api/open-settings', { method: 'POST', body: '{}' });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) {
          showToast((data && data.error) || auxT('aux.toast_open_settings_first'), 'info', 4000);
        }
      } catch (e) {
        showToast(auxT('aux.toast_open_settings_fail'), 'err', 4000);
      }
    });
  }

  if (linkReleases) {
    linkReleases.addEventListener('click', async function (e) {
      e.preventDefault();
      var url = linkReleases.href;
      try {
        var res = await window.__agSidecarFetch('/api/open-releases', { method: 'POST', body: '{}' });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      } catch (err) {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    });
  }

  if (window.__AG_AUX_INIT_STATUS__ && typeof window.__AG_AUX_INIT_STATUS__ === 'object') {
    render(window.__AG_AUX_INIT_STATUS__);
  }

  refreshStatus();
  setInterval(function () {
    if (!document.hidden && !relaunching) {
      refreshStatus();
    }
  }, 2200);
})();
</script>
</body>
</html>
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn request(state: &SharedHudState, method: &str, path: &str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mut client = TcpStream::connect(addr).unwrap();
        client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        write!(client, "{method} {path} HTTP/1.1\r\nHost: {addr}\r\n\r\n").unwrap();
        let (event_tx, _event_rx) = std::sync::mpsc::channel();
        thread::scope(|scope| {
            scope.spawn(|| {
                let (stream, _) = listener.accept().unwrap();
                handle_connection(stream, state, &event_tx, None);
            });
            let mut response = String::new();
            client.read_to_string(&mut response).unwrap();
            assert!(response.starts_with("HTTP/1.1 200 OK\r\n"));
            response.split_once("\r\n\r\n").unwrap().1.to_owned()
        })
    }

    #[test]
    fn test_aux_page_routes_include_current_status() {
        let state = Arc::new(Mutex::new(HudLiveStatus::default()));
        {
            let guard = state.lock().unwrap();
            assert_eq!(guard.language_preference, "auto");
            assert_eq!(guard.app_language, "off");
            assert!(!guard.i18n_enabled);
        }
        for (path, language) in [("/", "ja"), ("/index.html", "zh-HK")] {
            state.lock().unwrap().language = language.to_owned();
            let body = request(&state, "GET", path);
            let (_, init) = body.split_once("window.__AG_AUX_INIT_STATUS__=").unwrap();
            let payload: serde_json::Value = serde_json::from_str(init.split_once(";</script>").unwrap().0).unwrap();
            assert_eq!(payload["language"], language);
            assert_eq!(payload["languagePreference"], "auto");
            assert_eq!(payload["appLanguage"], "off");
            assert_eq!(payload["i18nEnabled"], false);
        }
        // Polling interval must not replay stale __AG_AUX_INIT_STATUS__
        let (_, interval_part) = AUX_PANE_HTML.split_once("setInterval(").unwrap();
        assert!(!interval_part.contains("__AG_AUX_INIT_STATUS__"));
    }

    #[test]
    fn test_open_settings_not_connected_prefers_dictionary_then_language() {
        let state = Arc::new(Mutex::new(HudLiveStatus::default()));
        let error = || {
            let body = request(&state, "POST", "/api/open-settings");
            let reply: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert_eq!(reply["ok"], false);
            reply["error"].as_str().unwrap().to_owned()
        };
        for (language, expected) in [
            ("en", "Main window not connected yet. Relaunch first to enable HUD."),
            ("zh-CN", "主窗口尚未连接，请先重启并启用 HUD"),
            ("zh-HK", "主視窗尚未連線，請先重啟並啟用 HUD"),
            ("ja", "メインウィンドウが未接続です。先に再起動して HUD を有効化してください"),
        ] {
            state.lock().unwrap().language = language.to_owned();
            assert_eq!(error(), expected);
        }
        state.lock().unwrap().hud_i18n.insert(
            "aux.err_not_connected".to_owned(),
            "Dictionary override".to_owned(),
        );
        assert_eq!(error(), "Dictionary override");
    }

    #[test]
    fn test_render_aux_pane_html_injects_status_before_head_close() {
        let status = HudLiveStatus {
            language: "ja".to_owned(),
            hud_i18n: BTreeMap::from([("aux.title".to_owned(), "再起動</head>".to_owned())]),
            port_files: vec![PathBuf::from("not-for-the-page")],
            ..HudLiveStatus::default()
        };
        let html = render_aux_pane_html(&status);
        let (head, rest) = html.split_once("</head>").unwrap();
        let (template, script) = head.rsplit_once("<script>window.__AG_AUX_INIT_STATUS__=").unwrap();
        assert_eq!((template, rest), AUX_PANE_HTML.split_once("</head>").unwrap());
        let packed = script.strip_suffix(";</script>\n").unwrap();
        let payload: serde_json::Value = serde_json::from_str(packed).unwrap();
        assert_eq!(payload["language"], "ja");
        assert_eq!(payload["hudI18n"]["aux.title"], "再起動</head>");
        assert!(payload.get("portFiles").is_none());
    }

    #[test]
    fn test_script_json_escapes_html_and_line_separators_without_changing_data() {
        let text = "日本語</ScRiPt><script>&\u{2028}\u{2029} \\\"終わり";
        let json = serde_json::to_string(text).unwrap();
        let mut escaped = String::new();
        push_script_json(&mut escaped, &json);
        assert_eq!(escaped, r#""日本語\u003c/ScRiPt\u003e\u003cscript\u003e\u0026\u2028\u2029 \\\"終わり""#);
        assert_eq!(serde_json::from_str::<String>(&escaped).unwrap(), text);
    }

    #[test]
    fn test_decode_query_component() {
        assert_eq!(decode_query_component("abc%20123+xyz"), "abc 123 xyz");
        assert_eq!(decode_query_component("token%3D1"), "token=1");
    }

    #[test]
    fn test_loopback_and_token_validation() {
        let mut headers = HashMap::new();
        headers.insert("host".to_string(), "127.0.0.1:41234".to_string());
        headers.insert("origin".to_string(), "plugin://agy-hud--daemon-41234".to_string());
        headers.insert("x-sidecar-token".to_string(), "secret123".to_string());
        let req = HttpRequest {
            method: "POST".to_string(),
            path: "/api/relaunch".to_string(),
            query: HashMap::new(),
            headers,
        };
        assert!(is_allowed_loopback_request(&req));
        assert!(validate_sidecar_token(&req, Some("secret123")));
        assert!(!validate_sidecar_token(&req, Some("wrong")));

        let mut evil_headers = HashMap::new();
        evil_headers.insert("host".to_string(), "127.0.0.1:41234".to_string());
        evil_headers.insert("origin".to_string(), "https://evil.example.com".to_string());
        let evil_req = HttpRequest {
            method: "POST".to_string(),
            path: "/api/relaunch".to_string(),
            query: HashMap::new(),
            headers: evil_headers,
        };
        assert!(!is_allowed_loopback_request(&evil_req));
    }
}
