//! Local CDP Target Discovery, Per-Target WebSocket Actor, 1s Heartbeat & Bidirectional Bindings

use crate::config::{ActiveConfig, BundleController, ChannelEndpoint};
use crate::ls_log::get_ls_log_sig;
use crate::quota::QuotaPayload;
use crate::sqlite_metrics::{
    MetricsParseOutcome, MetricsReader, get_db_signature, is_valid_uuid, now_epoch_ms,
};
use crate::ssh_remote::SshRemoteController;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::protocol::WebSocket;
use tungstenite::{Message, client as ws_client};

const TARGET_DISCOVERY_INTERVAL_MS: u128 = 12_500;

#[derive(Debug)]
pub enum DaemonEvent {
    RequestMetrics {
        target_id: String,
        cascade_ids: Vec<String>,
    },
    RequestQuotaRefresh,
    QuotaUpdated(QuotaPayload),
    SyncHostThemeMode {
        target_id: String,
        channel: String,
        mode: String,
    },
    UpdateConfig {
        raw_patch: String,
    },
    OpenSettings,
    FrameNavigated {
        target_id: String,
    },
    TargetDisconnected {
        target_id: String,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawCdpTarget {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "type", default)]
    pub target_type: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub web_socket_debugger_url: String,
    #[serde(default)]
    pub parent_id: Option<String>,
}

enum ActorCmd {
    Call {
        method: String,
        params: Value,
        reply_tx: Option<Sender<Option<Value>>>,
    },
    Shutdown,
}

struct TargetSessionState {
    hash: String,
    pending_active: bool,
}

struct AttachedTarget {
    cmd_tx: Sender<ActorCmd>,
    endpoint: ChannelEndpoint,
    is_swarm_iframe: bool,
    parent_id: Option<String>,
    eval_script_id: Option<String>,
    active_cascade_ids: Vec<String>,
    pushed_sessions: HashMap<String, TargetSessionState>,
    last_nav_at: Option<Instant>,
}

impl AttachedTarget {
    fn call_sync(&self, method: &str, params: Value, timeout_ms: u64) -> Option<Value> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.cmd_tx
            .send(ActorCmd::Call {
                method: method.to_string(),
                params,
                reply_tx: Some(reply_tx),
            })
            .ok()?;
        reply_rx.recv_timeout(Duration::from_millis(timeout_ms)).ok().flatten()
    }

    fn call_fire_and_forget(&self, method: &str, params: Value) {
        let _ = self.cmd_tx.send(ActorCmd::Call {
            method: method.to_string(),
            params,
            reply_tx: None,
        });
    }

    fn close(&self) {
        let _ = self.cmd_tx.send(ActorCmd::Shutdown);
    }
}

pub fn read_port_from_file(port_file: &Path) -> Option<u16> {
    let raw = fs::read_to_string(port_file).ok()?;
    let first = raw.lines().next()?.trim();
    let p: u16 = first.parse().ok()?;
    (p > 0).then_some(p)
}

fn decode_http_chunked(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut pos = 0usize;
    while pos < raw.len() {
        let Some(line_end_rel) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = std::str::from_utf8(&raw[pos..pos + line_end_rel])
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let Ok(chunk_len) = usize::from_str_radix(size_line, 16) else {
            break;
        };
        pos += line_end_rel + 2;
        if chunk_len == 0 || pos + chunk_len > raw.len() {
            break;
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len;
        if pos + 2 <= raw.len() && &raw[pos..pos + 2] == b"\r\n" {
            pos += 2;
        }
    }
    out
}

pub fn fetch_targets_from_port(port: u16, timeout_ms: u64) -> Vec<RawCdpTarget> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return Vec::new();
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = format!(
        "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return Vec::new();
    }

    let mut raw_resp = Vec::with_capacity(8192);
    let _ = stream.read_to_end(&mut raw_resp);
    let Some(hdr_end) = raw_resp.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Vec::new();
    };
    let headers_str = String::from_utf8_lossy(&raw_resp[..hdr_end]).to_ascii_lowercase();
    let raw_body = &raw_resp[hdr_end + 4..];
    if headers_str.contains("transfer-encoding: chunked") {
        let decoded = decode_http_chunked(raw_body);
        serde_json::from_slice::<Vec<RawCdpTarget>>(&decoded).unwrap_or_default()
    } else {
        serde_json::from_slice::<Vec<RawCdpTarget>>(raw_body).unwrap_or_default()
    }
}

fn is_allowed_origin(url_str: &str, allowed_origins: &[String]) -> bool {
    !url_str.is_empty() && allowed_origins.iter().any(|prefix| url_str.starts_with(prefix))
}

fn get_target_origin_key(url_str: &str) -> String {
    if let Some(scheme_end) = url_str.find("://") {
        let rest = &url_str[scheme_end + 3..];
        let host_end = rest.find('/').unwrap_or(rest.len());
        return format!("{}://{}", &url_str[..scheme_end], &rest[..host_end]);
    }
    url_str.chars().take(64).collect()
}

pub fn parse_cascade_id_list(raw: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut push_id = |s: &str| {
        let trimmed = s.trim();
        if is_valid_uuid(trimmed) && !out.iter().any(|x| x == trimmed) && out.len() < 6 {
            out.push(trimmed.to_string());
        }
    };

    match raw {
        Value::Array(arr) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    push_id(s);
                }
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.starts_with('[') {
                if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
                    for item in arr {
                        if let Some(v) = item.as_str() {
                            push_id(v);
                        }
                    }
                    return out;
                }
            }
            for part in trimmed.split(|c: char| c == ',' || c.is_whitespace()) {
                push_id(part);
            }
        }
        _ => {}
    }
    out
}

fn spawn_ws_actor(
    target_id: String,
    channel: String,
    ws_url: String,
    event_tx: Sender<DaemonEvent>,
) -> Option<Sender<ActorCmd>> {
    // Parse `ws://127.0.0.1:<port>/...` and connect TCP with explicit short timeout
    let without_scheme = ws_url
        .strip_prefix("ws://")
        .or_else(|| ws_url.strip_prefix("wss://"))?;
    let host_port_end = without_scheme.find('/').unwrap_or(without_scheme.len());
    let host_port = &without_scheme[..host_port_end];
    let sock_addr: SocketAddr = host_port
        .parse()
        .ok()
        .or_else(|| {
            let port_str = host_port.strip_prefix("localhost:")?;
            let port: u16 = port_str.parse().ok()?;
            Some(SocketAddr::from(([127, 0, 0, 1], port)))
        })?;

    let tcp = TcpStream::connect_timeout(&sock_addr, Duration::from_millis(2000)).ok()?;
    let _ = tcp.set_nodelay(true);
    let _ = tcp.set_read_timeout(Some(Duration::from_millis(2000)));
    let _ = tcp.set_write_timeout(Some(Duration::from_millis(2000)));

    let (mut ws, _resp): (WebSocket<TcpStream>, _) = ws_client(ws_url.as_str(), tcp).ok()?;
    let _ = ws.get_mut().set_read_timeout(Some(Duration::from_millis(20)));

    let (cmd_tx, cmd_rx): (Sender<ActorCmd>, Receiver<ActorCmd>) = mpsc::channel();

    thread::spawn(move || {
        let mut next_id: u64 = 1;
        let mut pending: HashMap<u64, (Instant, Sender<Option<Value>>)> = HashMap::new();

        loop {
            // 1. Drain outbound commands
            loop {
                match cmd_rx.try_recv() {
                    Ok(ActorCmd::Shutdown) => {
                        let _ = ws.close(None);
                        return;
                    }
                    Ok(ActorCmd::Call {
                        method,
                        params,
                        reply_tx,
                    }) => {
                        let id = next_id;
                        next_id += 1;
                        if let Some(tx) = reply_tx {
                            pending.insert(id, (Instant::now(), tx));
                        }
                        let msg_str = serde_json::to_string(&json!({
                            "id": id,
                            "method": method,
                            "params": params,
                        }))
                        .unwrap_or_default();
                        if ws.send(Message::Text(msg_str.into())).is_err() {
                            for (_, (_, tx)) in pending.drain() {
                                let _ = tx.send(None);
                            }
                            let _ = event_tx.send(DaemonEvent::TargetDisconnected {
                                target_id: target_id.clone(),
                            });
                            return;
                        }
                    }
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        let _ = ws.close(None);
                        return;
                    }
                }
            }

            // 2. Expire stale pending replies (> 3s)
            if !pending.is_empty() {
                let now = Instant::now();
                pending.retain(|_, (started, tx)| {
                    if now.duration_since(*started).as_millis() > 3000 {
                        let _ = tx.send(None);
                        false
                    } else {
                        true
                    }
                });
            }

            // 3. Read incoming WebSocket messages (20ms read timeout keeps loop responsive & near-0% CPU)
            match ws.read() {
                Ok(Message::Text(txt)) => {
                    let Ok(val) = serde_json::from_str::<Value>(txt.as_str()) else {
                        continue;
                    };
                    if let Some(id) = val.get("id").and_then(|v| v.as_u64()) {
                        if let Some((_, tx)) = pending.remove(&id) {
                            let _ = tx.send(Some(val));
                        }
                        continue;
                    }
                    let Some(method) = val.get("method").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    if method == "Runtime.bindingCalled" {
                        let name = val
                            .pointer("/params/name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let payload_str = val
                            .pointer("/params/payload")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        match name {
                            "__agRequestMetrics" => {
                                let cids = parse_cascade_id_list(&Value::String(payload_str.to_string()));
                                let _ = event_tx.send(DaemonEvent::RequestMetrics {
                                    target_id: target_id.clone(),
                                    cascade_ids: cids,
                                });
                            }
                            "__agSyncHostThemeMode" => {
                                let mode = payload_str.trim().to_string();
                                if mode == "dark" || mode == "light" {
                                    let _ = event_tx.send(DaemonEvent::SyncHostThemeMode {
                                        target_id: target_id.clone(),
                                        channel: channel.clone(),
                                        mode,
                                    });
                                }
                            }
                            "__agHudUpdateConfig" => {
                                if !payload_str.trim().is_empty() {
                                    let _ = event_tx.send(DaemonEvent::UpdateConfig {
                                        raw_patch: payload_str.to_string(),
                                    });
                                }
                            }
                            "__agRequestQuotaRefresh" => {
                                let _ = event_tx.send(DaemonEvent::RequestQuotaRefresh);
                            }
                            _ => {}
                        }
                    } else if method == "Page.frameNavigated"
                        || method == "Page.loadEventFired"
                        || method == "Page.domContentEventFired"
                    {
                        let is_subframe = val
                            .pointer("/params/frame/parentId")
                            .and_then(|v| v.as_str())
                            .map_or(false, |s| !s.is_empty());
                        if !is_subframe {
                            let _ = event_tx.send(DaemonEvent::FrameNavigated {
                                target_id: target_id.clone(),
                            });
                        }
                    }
                }
                Ok(Message::Close(_)) => {
                    for (_, (_, tx)) in pending.drain() {
                        let _ = tx.send(None);
                    }
                    let _ = event_tx.send(DaemonEvent::TargetDisconnected {
                        target_id: target_id.clone(),
                    });
                    return;
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(ref io_err))
                    if io_err.kind() == ErrorKind::WouldBlock
                        || io_err.kind() == ErrorKind::TimedOut => {}
                Err(_) => {
                    for (_, (_, tx)) in pending.drain() {
                        let _ = tx.send(None);
                    }
                    let _ = event_tx.send(DaemonEvent::TargetDisconnected {
                        target_id: target_id.clone(),
                    });
                    return;
                }
            }
        }
    });

    Some(cmd_tx)
}

#[derive(Clone)]
struct TargetMeta {
    parent_id: Option<String>,
    channel: String,
}

pub struct CdpManager {
    event_tx: Sender<DaemonEvent>,
    attached: HashMap<String, AttachedTarget>,
    skipped_non_host: HashMap<String, String>,
    fallback_backoff_until: HashMap<u16, Instant>,
    target_meta_map: HashMap<String, TargetMeta>,
    target_theme_modes: HashMap<String, String>,
    latest_quota_json: Option<String>,
    ssh_remote: SshRemoteController,
    last_discovery_at: Option<Instant>,
    run_once: bool,
}

impl CdpManager {
    pub fn new(event_tx: Sender<DaemonEvent>, run_once: bool) -> Self {
        Self {
            event_tx,
            attached: HashMap::new(),
            skipped_non_host: HashMap::new(),
            fallback_backoff_until: HashMap::new(),
            target_meta_map: HashMap::new(),
            target_theme_modes: HashMap::new(),
            latest_quota_json: None,
            ssh_remote: SshRemoteController::new(),
            last_discovery_at: None,
            run_once,
        }
    }

    pub fn close_all(&mut self) {
        for (_, entry) in self.attached.drain() {
            entry.close();
        }
        self.target_theme_modes.clear();
    }

    pub fn status_snapshot(&self) -> (usize, Option<String>) {
        let mut main_count = 0usize;
        let mut channel: Option<String> = None;
        for entry in self.attached.values() {
            if !entry.is_swarm_iframe {
                main_count += 1;
                if channel.is_none() {
                    channel = Some(entry.endpoint.channel.clone());
                }
            }
        }
        (main_count, channel)
    }

    pub fn on_target_disconnected(&mut self, target_id: &str) {
        if let Some(entry) = self.attached.remove(target_id) {
            entry.close();
        }
        self.target_theme_modes.remove(target_id);
    }

    pub fn on_request_metrics(
        &mut self,
        target_id: &str,
        cascade_ids: Vec<String>,
        bundle: &BundleController,
        metrics_reader: &mut MetricsReader,
    ) {
        if let Some(entry) = self.attached.get_mut(target_id) {
            entry.active_cascade_ids = cascade_ids;
            entry
                .pushed_sessions
                .retain(|cid, _| entry.active_cascade_ids.contains(cid));
            for cid in &entry.active_cascade_ids {
                if let Some(st) = entry.pushed_sessions.get_mut(cid) {
                    st.hash.clear();
                }
            }
        }
        self.sync_metrics_for_target(target_id, true, bundle, metrics_reader);
    }

    pub fn on_sync_host_theme_mode(
        &mut self,
        target_id: &str,
        channel: &str,
        mode: String,
        bundle: &BundleController,
    ) {
        let prev = self.target_theme_modes.insert(target_id.to_string(), mode.clone());
        if prev.as_deref() != Some(mode.as_str()) {
            self.relay_theme_mode_to_swarm_iframes(target_id, channel, &mode, bundle);
        }
    }

    pub fn on_frame_navigated(
        &mut self,
        target_id: &str,
        bundle: &BundleController,
        metrics_reader: &mut MetricsReader,
    ) {
        let should_run = if let Some(entry) = self.attached.get_mut(target_id) {
            let now = Instant::now();
            if entry
                .last_nav_at
                .map_or(true, |prev| now.duration_since(prev).as_millis() >= 90)
            {
                entry.last_nav_at = Some(now);
                true
            } else {
                false
            }
        } else {
            false
        };
        if should_run {
            self.heartbeat_and_ensure_injected(target_id, bundle, metrics_reader);
        }
    }

    fn push_quota_to_target(&self, target_id: &str, bundle: &BundleController) {
        if !bundle.active_config.enabled || !bundle.active_config.modules.quota {
            return;
        }
        let Some(ref quota_json) = self.latest_quota_json else {
            return;
        };
        let Some(entry) = self.attached.get(target_id) else {
            return;
        };
        if entry.is_swarm_iframe {
            return;
        }
        let expr = format!(
            "(typeof window.__ag_render_quota === 'function' && window.__ag_render_quota({}))",
            quota_json
        );
        entry.call_fire_and_forget(
            "Runtime.evaluate",
            json!({ "expression": expr, "returnByValue": false }),
        );
    }

    pub fn on_quota_updated(&mut self, payload: QuotaPayload, bundle: &BundleController) {
        let Ok(serialized) = serde_json::to_string(&payload) else {
            return;
        };
        self.latest_quota_json = Some(serialized);
        if !bundle.active_config.enabled || !bundle.active_config.modules.quota {
            return;
        }
        let ids: Vec<String> = self.attached.keys().cloned().collect();
        for id in ids {
            self.push_quota_to_target(&id, bundle);
        }
    }

    pub fn open_hud_settings(&mut self) {
        let ids: Vec<String> = self
            .attached
            .iter()
            .filter(|(_, e)| !e.is_swarm_iframe)
            .map(|(id, _)| id.clone())
            .collect();
        let expr = "window.__ag_open_hud_settings && window.__ag_open_hud_settings();";
        for id in ids {
            if let Some(entry) = self.attached.get(&id) {
                entry.call_fire_and_forget(
                    "Runtime.evaluate",
                    json!({ "expression": expr, "returnByValue": false }),
                );
            }
        }
    }

    fn build_live_apply_config_payload(
        prev_cfg: &ActiveConfig,
        bundle: &BundleController,
        applied_seq: u64,
    ) -> Option<Value> {
        let next_cfg = &bundle.active_config;
        let can_live_apply = prev_cfg.enabled
            && next_cfg.enabled
            && prev_cfg.modules.custom_css == next_cfg.modules.custom_css
            && prev_cfg.modules.custom_js == next_cfg.modules.custom_js;
        if !can_live_apply {
            return None;
        }

        let hud_lang_changed = prev_cfg.language != next_cfg.language;
        let app_lang_changed = prev_cfg.app_language != next_cfg.app_language;
        let i18n_turned_on = !prev_cfg.modules.i18n && next_cfg.modules.i18n;
        let metrics_turned_on = !prev_cfg.modules.metrics && next_cfg.modules.metrics;

        let mut payload = json!({
            "version": bundle.cached_patch_version,
            "enabled": next_cfg.enabled,
            "language": next_cfg.language,
            "languagePreference": next_cfg.language_preference,
            "appLanguage": next_cfg.app_language,
            "appliedSeq": applied_seq,
            "telemetryCacheMode": next_cfg.telemetry_cache_mode,
            "telemetryPosition": next_cfg.telemetry_position,
            "modules": next_cfg.modules,
            "typography": next_cfg.typography,
            "quota": next_cfg.quota,
        });
        if metrics_turned_on {
            payload["cssText"] = Value::String(bundle.cached_base_css.clone());
        }
        if hud_lang_changed {
            if let Ok(hud_val) = serde_json::from_str::<Value>(&bundle.cached_hud_i18n_json) {
                payload["hudI18n"] = hud_val;
            }
        }
        if next_cfg.modules.i18n && (app_lang_changed || i18n_turned_on) {
            if let Ok(dict_val) = serde_json::from_str::<Value>(&bundle.cached_i18n_dict_json) {
                payload["i18nDict"] = dict_val;
            }
            if let Ok(skip_val) = serde_json::from_str::<Value>(&bundle.cached_i18n_skip_json) {
                payload["i18nSkip"] = skip_val;
            }
        }
        Some(payload)
    }

    pub fn on_config_updated(
        &mut self,
        bundle: &mut BundleController,
        metrics_reader: &mut MetricsReader,
        applied_seq: u64,
    ) {
        let prev_cfg = bundle.active_config.clone();
        bundle.rebuild_if_needed();
        let next_cfg = &bundle.active_config;

        // Live-apply compatible config toggles in-place so open popovers and switch transitions
        // stay intact instead of tearing down and re-injecting the entire runtime bundle.
        let metrics_turned_on = !prev_cfg.modules.metrics && next_cfg.modules.metrics;
        let quota_turned_on = !prev_cfg.modules.quota && next_cfg.modules.quota;
        let ssh_changed = prev_cfg.modules.ssh_remote != next_cfg.modules.ssh_remote;

        let live_apply_expr = Self::build_live_apply_config_payload(&prev_cfg, bundle, applied_seq)
            .map(|payload| {
                let payload_json =
                    serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
                format!(
                    "(typeof window.__ag_apply_runtime_config === 'function' ? window.__ag_apply_runtime_config({}) : false)",
                    payload_json
                )
            });

        let ids: Vec<String> = self.attached.keys().cloned().collect();
        for id in ids {
            self.update_new_doc_script(&id, bundle);
            let mut live_applied = false;
            if let Some(ref expr) = live_apply_expr {
                if let Some(entry) = self.attached.get(&id) {
                    live_applied = entry
                        .call_sync(
                            "Runtime.evaluate",
                            json!({ "expression": expr, "returnByValue": true }),
                            2000,
                        )
                        .and_then(|r| r.pointer("/result/result/value").and_then(|v| v.as_bool()))
                        .unwrap_or(false);
                }
            }
            if !live_applied {
                let _ = self.inject_into_target(&id, bundle);
                self.sync_metrics_for_target(&id, true, bundle, metrics_reader);
                self.push_quota_to_target(&id, bundle);
            } else {
                if metrics_turned_on || ssh_changed {
                    self.sync_metrics_for_target(&id, true, bundle, metrics_reader);
                }
                if quota_turned_on || metrics_turned_on {
                    self.push_quota_to_target(&id, bundle);
                }
            }
        }
    }

    fn resolve_parent_theme_mode(&self, target_id: &str, channel: &str) -> Option<String> {
        let mut cur_id = Some(target_id);
        for _ in 0..6 {
            let Some(cid) = cur_id else { break };
            let pid = self
                .target_meta_map
                .get(cid)
                .and_then(|m| m.parent_id.as_deref());
            if let Some(p) = pid {
                if let Some(mode) = self.target_theme_modes.get(p) {
                    return Some(mode.clone());
                }
            }
            cur_id = pid;
        }
        for (id, mode) in &self.target_theme_modes {
            if let Some(meta) = self.target_meta_map.get(id) {
                if channel.is_empty() || meta.channel == channel {
                    return Some(mode.clone());
                }
            }
        }
        None
    }

    fn build_effective_script(&self, target_id: &str, is_swarm_iframe: bool, channel: &str, bundle: &BundleController) -> String {
        if !is_swarm_iframe {
            return bundle.cached_inject_script.clone();
        }
        if let Some(mode) = self.resolve_parent_theme_mode(target_id, channel) {
            let mode_json = serde_json::to_string(&mode).unwrap_or_else(|_| "\"light\"".to_string());
            format!("window.__ag_host_theme_mode = {};\n{}", mode_json, bundle.cached_inject_script)
        } else {
            bundle.cached_inject_script.clone()
        }
    }

    fn relay_theme_mode_to_swarm_iframes(
        &mut self,
        parent_id: &str,
        channel: &str,
        mode: &str,
        bundle: &BundleController,
    ) {
        let mode_json = serde_json::to_string(mode).unwrap_or_default();
        let expr = format!(
            "window.__ag_host_theme_mode = {0}; if (typeof window.__ag_set_host_theme_mode === 'function') window.__ag_set_host_theme_mode({0});",
            mode_json
        );
        let iframe_ids: Vec<String> = self
            .attached
            .iter()
            .filter(|(_, e)| e.is_swarm_iframe && e.endpoint.channel == channel)
            .map(|(id, _)| id.clone())
            .collect();

        for id in iframe_ids {
            if let Some(entry) = self.attached.get(&id) {
                if let Some(ref pid) = entry.parent_id {
                    if !parent_id.is_empty() && pid != parent_id {
                        if let Some(resolved) = self.resolve_parent_theme_mode(&id, &entry.endpoint.channel) {
                            if resolved != mode {
                                continue;
                            }
                        }
                    }
                }
                entry.call_fire_and_forget(
                    "Runtime.evaluate",
                    json!({ "expression": expr, "returnByValue": false }),
                );
            }
            self.update_new_doc_script(&id, bundle);
        }
    }

    fn update_new_doc_script(&mut self, target_id: &str, bundle: &BundleController) {
        let (is_swarm, channel, old_script_id) = match self.attached.get_mut(target_id) {
            Some(e) => (e.is_swarm_iframe, e.endpoint.channel.clone(), e.eval_script_id.take()),
            None => return,
        };
        if let Some(old_id) = old_script_id {
            if let Some(entry) = self.attached.get(target_id) {
                let _ = entry.call_sync(
                    "Page.removeScriptToEvaluateOnNewDocument",
                    json!({ "identifier": old_id }),
                    1500,
                );
            }
        }
        if bundle.active_config.enabled {
            let source = self.build_effective_script(target_id, is_swarm, &channel, bundle);
            if let Some(entry) = self.attached.get_mut(target_id) {
                if let Some(res) = entry.call_sync(
                    "Page.addScriptToEvaluateOnNewDocument",
                    json!({ "source": source }),
                    2000,
                ) {
                    if let Some(new_id) = res.pointer("/result/identifier").and_then(|v| v.as_str()) {
                        entry.eval_script_id = Some(new_id.to_string());
                    }
                }
            }
        }
    }

    fn inject_into_target(&self, target_id: &str, bundle: &BundleController) -> bool {
        let Some(entry) = self.attached.get(target_id) else {
            return false;
        };
        let source = self.build_effective_script(
            target_id,
            entry.is_swarm_iframe,
            &entry.endpoint.channel,
            bundle,
        );
        let Some(res) = entry.call_sync(
            "Runtime.evaluate",
            json!({ "expression": source, "returnByValue": true }),
            2500,
        ) else {
            return false;
        };
        if res.get("error").is_some() || res.pointer("/result/exceptionDetails").is_some() {
            eprintln!("[Sidecar] Injection error on target {}", target_id);
            return false;
        }
        println!(
            "[Sidecar] Injected ({}) into {}{} [{}]",
            bundle.cached_patch_version,
            if entry.is_swarm_iframe { "swarm iframe " } else { "target " },
            target_id,
            entry.endpoint.channel
        );
        true
    }

    fn heartbeat_and_ensure_injected(
        &mut self,
        target_id: &str,
        bundle: &BundleController,
        metrics_reader: &mut MetricsReader,
    ) {
        let Some(entry) = self.attached.get(target_id) else {
            return;
        };
        let expected_ver = if bundle.active_config.enabled {
            bundle.cached_patch_version.clone()
        } else {
            format!("{}-disabled", bundle.cached_patch_version)
        };
        let ver_json = serde_json::to_string(&expected_ver).unwrap_or_default();
        let expr = if bundle.active_config.enabled {
            format!(
                "(typeof window.__ag_hud_hb === 'function' ? window.__ag_hud_hb({}, {}) : false)",
                now_epoch_ms(),
                ver_json
            )
        } else {
            format!("window.__ag_patch_version === {}", ver_json)
        };

        let ok = entry
            .call_sync(
                "Runtime.evaluate",
                json!({ "expression": expr, "returnByValue": true }),
                1500,
            )
            .and_then(|r| r.pointer("/result/result/value").and_then(|v| v.as_bool()))
            .unwrap_or(false);

        if !ok {
            if self.inject_into_target(target_id, bundle) {
                self.sync_metrics_for_target(target_id, true, bundle, metrics_reader);
                self.push_quota_to_target(target_id, bundle);
            }
        }
    }

    fn sync_metrics_for_target(
        &mut self,
        target_id: &str,
        force: bool,
        bundle: &BundleController,
        metrics_reader: &mut MetricsReader,
    ) {
        if !bundle.active_config.enabled || !bundle.active_config.modules.metrics {
            return;
        }
        let need_detect = match self.attached.get(target_id) {
            Some(e) if !e.is_swarm_iframe => e.active_cascade_ids.is_empty() || force,
            _ => return,
        };

        if need_detect {
            let detect_expr = r#"(function(){
                if (typeof window.__ag_get_watched_cascade_ids === 'function') {
                    const list = window.__ag_get_watched_cascade_ids();
                    if (Array.isArray(list)) return list;
                }
                const out = [];
                const add = (id) => {
                    const s = String(id || '').trim();
                    if (/^[0-9a-f-]{36}$/i.test(s) && !out.includes(s)) out.push(s);
                };
                if (window.__ag_watched_cascade_id) add(window.__ag_watched_cascade_id);
                const m = window.location.pathname.match(/\/c\/([0-9a-f-]{36})/i);
                if (m) {
                    add(m[1]);
                } else if (!document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]')) {
                    const el = document.querySelector('[data-testid=conversation-row-sidebar][data-selected=true]');
                    if (el) add(el.getAttribute('data-cascade-id'));
                }
                document.querySelectorAll('[data-testid="side-question-tab-conversation"][data-cascade-id]').forEach((el) => {
                    if (!el.querySelector('[data-testid="side-question-tab-empty"]')) {
                        add(el.getAttribute('data-cascade-id'));
                    }
                });
                return out;
            })()"#;

            if let Some(entry) = self.attached.get_mut(target_id) {
                if let Some(res) = entry.call_sync(
                    "Runtime.evaluate",
                    json!({ "expression": detect_expr, "returnByValue": true }),
                    1800,
                ) {
                    if let Some(val) = res.pointer("/result/result/value") {
                        let detected = parse_cascade_id_list(val);
                        entry.active_cascade_ids = detected;
                        entry
                            .pushed_sessions
                            .retain(|k, _| entry.active_cascade_ids.contains(k));
                    }
                }
            }
        }

        let (cids, endpoint) = match self.attached.get(target_id) {
            Some(e) if !e.active_cascade_ids.is_empty() => {
                (e.active_cascade_ids.clone(), e.endpoint.clone())
            }
            _ => return,
        };

        let cfg = &bundle.active_config;
        for cid in cids {
            let (prev_hash, prev_pending) = self
                .attached
                .get(target_id)
                .and_then(|e| e.pushed_sessions.get(&cid))
                .map(|s| (s.hash.clone(), s.pending_active))
                .unwrap_or_else(|| (String::new(), false));

            let local_sig = get_db_signature(&cid, &endpoint.conversations_dir);
            let mut remote_snap = None;
            if local_sig.is_none() && cfg.modules.ssh_remote {
                remote_snap = self
                    .ssh_remote
                    .get_remote_snapshot(&cid, &cfg.ssh_hosts, force);
            }

            let is_remote = remote_snap.is_some();
            let raw_sig = local_sig
                .as_deref()
                .or_else(|| remote_snap.as_ref().map(|r| r.sig.as_str()))
                .unwrap_or("empty");
            let ls_sig = if prev_pending && !is_remote {
                get_ls_log_sig(&endpoint.ls_log_file)
            } else {
                String::new()
            };

            let session_key = format!(
                "{}@{}|lim:{}:{}|cm:{}{}",
                cid,
                raw_sig,
                cfg.manual_context_limit,
                cfg.fallback_context_limit,
                cfg.telemetry_cache_mode,
                if ls_sig.is_empty() {
                    String::new()
                } else {
                    format!("|ls:{}", ls_sig)
                }
            );
            if !force && session_key == prev_hash {
                continue;
            }

            let outcome = if let Some(ref r_state) = remote_snap {
                metrics_reader.parse_remote_conversation(&cid, r_state, cfg)
            } else {
                metrics_reader.parse_local_conversation(
                    &cid,
                    &endpoint.conversations_dir,
                    cfg,
                    Some(&endpoint.ls_log_file),
                    &ls_sig,
                )
            };

            let Some(outcome) = outcome else { continue };
            match outcome {
                MetricsParseOutcome::TransientError { cached } => {
                    if force {
                        if let (Some(cached_payload), Some(entry)) = (cached, self.attached.get(target_id)) {
                            let payload_json = serde_json::to_string(&cached_payload).unwrap_or_default();
                            let expr = format!(
                                "(window.__ag_last_daemon_hb = Date.now(), window.__ag_render_metrics && window.__ag_render_metrics({}))",
                                payload_json
                            );
                            entry.call_fire_and_forget(
                                "Runtime.evaluate",
                                json!({ "expression": expr, "returnByValue": false }),
                            );
                        }
                    }
                }
                MetricsParseOutcome::Ready(payload) => {
                    let next_pending = payload
                        .get("stats")
                        .map(|s| {
                            s.get("generatingPending").and_then(|v| v.as_bool()).unwrap_or(false)
                                || s.get("compactingNow").and_then(|v| v.as_bool()).unwrap_or(false)
                                || s.get("pendingRetrying").and_then(|v| v.as_bool()).unwrap_or(false)
                        })
                        .unwrap_or(false);

                    if let Some(entry) = self.attached.get_mut(target_id) {
                        let payload_json = serde_json::to_string(&payload).unwrap_or_default();
                        let expr = format!(
                            "(window.__ag_last_daemon_hb = Date.now(), window.__ag_render_metrics && window.__ag_render_metrics({}))",
                            payload_json
                        );
                        entry.call_fire_and_forget(
                            "Runtime.evaluate",
                            json!({ "expression": expr, "returnByValue": false }),
                        );
                        entry.pushed_sessions.insert(
                            cid,
                            TargetSessionState {
                                hash: session_key,
                                pending_active: next_pending,
                            },
                        );
                    }
                }
            }
        }
    }

    fn try_attach_target(
        &mut self,
        target: &RawCdpTarget,
        endpoint: &ChannelEndpoint,
        bundle: &BundleController,
        metrics_reader: &mut MetricsReader,
    ) {
        if target.web_socket_debugger_url.is_empty() {
            return;
        }
        let is_swarm_iframe =
            target.target_type == "iframe" && target.url.starts_with("plugin://swarm--");

        let Some(cmd_tx) = spawn_ws_actor(
            target.id.clone(),
            endpoint.channel.clone(),
            target.web_socket_debugger_url.clone(),
            self.event_tx.clone(),
        ) else {
            return;
        };

        let entry = AttachedTarget {
            cmd_tx,
            endpoint: endpoint.clone(),
            is_swarm_iframe,
            parent_id: target.parent_id.clone(),
            eval_script_id: None,
            active_cascade_ids: Vec::new(),
            pushed_sessions: HashMap::new(),
            last_nav_at: None,
        };

        let _ = entry.call_sync("Page.enable", json!({}), 1500);
        let _ = entry.call_sync("Runtime.enable", json!({}), 1500);

        if !is_swarm_iframe {
            let verify_expr = r#"(() => {
                const loc = window.location;
                return Boolean(
                    (loc && loc.protocol === 'vscode-file:') ||
                    (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') ||
                    (window.electronNative && (
                        typeof window.electronNative.setTitleBarOverlay === 'function' ||
                        typeof window.electronNative.getZoomLevel === 'function'
                    )) ||
                    (typeof document !== 'undefined' && document.querySelector &&
                        document.querySelector('link[href*="/jetbox.css"], body[data-agy-theme], body[data-newux-theme], [id="antigravity.agentSidePanelInputBox"]'))
                );
            })()"#;
            let is_host = entry
                .call_sync(
                    "Runtime.evaluate",
                    json!({ "expression": verify_expr, "returnByValue": true }),
                    1800,
                )
                .and_then(|r| r.pointer("/result/result/value").and_then(|v| v.as_bool()))
                .unwrap_or(false);

            if !is_host {
                self.skipped_non_host
                    .insert(target.id.clone(), get_target_origin_key(&target.url));
                entry.close();
                return;
            }

            let _ = entry.call_sync("Runtime.addBinding", json!({ "name": "__agRequestMetrics" }), 1200);
            let _ = entry.call_sync("Runtime.addBinding", json!({ "name": "__agSyncHostThemeMode" }), 1200);
            let _ = entry.call_sync("Runtime.addBinding", json!({ "name": "__agHudUpdateConfig" }), 1200);
            let _ = entry.call_sync("Runtime.addBinding", json!({ "name": "__agRequestQuotaRefresh" }), 1200);
        }

        println!(
            "[Sidecar] Attached {}{}: {} [{}]",
            if is_swarm_iframe { "swarm iframe " } else { "target " },
            target.id,
            if target.title.is_empty() { "Untitled" } else { &target.title },
            endpoint.channel
        );

        let tid = target.id.clone();
        self.attached.insert(tid.clone(), entry);
        self.update_new_doc_script(&tid, bundle);
        let _ = self.inject_into_target(&tid, bundle);

        if !is_swarm_iframe {
            if let Some(e) = self.attached.get(&tid) {
                let mode = e
                    .call_sync(
                        "Runtime.evaluate",
                        json!({
                            "expression": "document.documentElement ? (document.documentElement.getAttribute('data-ag-theme-mode') || '') : ''",
                            "returnByValue": true
                        }),
                        1200,
                    )
                    .and_then(|r| r.pointer("/result/result/value").and_then(|v| v.as_str()).map(str::to_string))
                    .unwrap_or_default();
                let trimmed = mode.trim();
                if trimmed == "dark" || trimmed == "light" {
                    self.target_theme_modes.insert(tid.clone(), trimmed.to_string());
                }
            }
        }

        self.sync_metrics_for_target(&tid, true, bundle, metrics_reader);
        self.push_quota_to_target(&tid, bundle);
    }

    pub fn sync_tick(&mut self, bundle: &mut BundleController, metrics_reader: &mut MetricsReader) {
        let bundle_changed = bundle.rebuild_if_needed();
        if !bundle.active_config.enabled {
            self.target_theme_modes.clear();
        }

        let now = Instant::now();
        let should_discover = self.run_once
            || bundle_changed
            || self.attached.is_empty()
            || self
                .last_discovery_at
                .map_or(true, |last| now.duration_since(last).as_millis() >= TARGET_DISCOVERY_INTERVAL_MS);

        if !should_discover {
            let ids: Vec<String> = self.attached.keys().cloned().collect();
            for id in ids {
                self.heartbeat_and_ensure_injected(&id, bundle, metrics_reader);
                self.sync_metrics_for_target(&id, false, bundle, metrics_reader);
            }
            return;
        }

        self.last_discovery_at = Some(now);
        let mut active_target_ids = HashSet::new();
        let mut seen_raw_ids = HashSet::new();
        let mut pending_pages: Vec<(RawCdpTarget, ChannelEndpoint)> = Vec::new();
        let mut pending_iframes: Vec<(RawCdpTarget, ChannelEndpoint)> = Vec::new();
        let mut probed_ports = HashSet::new();

        let endpoints = bundle.active_config.endpoints.clone();
        let allowed_origins = bundle.active_config.allowed_origins.clone();

        for endpoint in endpoints {
            let mut targets = Vec::new();
            if let Some(port) = read_port_from_file(&endpoint.port_file) {
                if probed_ports.insert(port) {
                    targets = fetch_targets_from_port(port, 450);
                }
            }
            if targets.is_empty()
                && endpoint.channel_installed
                && endpoint.fallback_port > 0
                && !probed_ports.contains(&endpoint.fallback_port)
                && (self.run_once
                    || self
                        .fallback_backoff_until
                        .get(&endpoint.fallback_port)
                        .map_or(true, |until| now >= *until))
            {
                probed_ports.insert(endpoint.fallback_port);
                targets = fetch_targets_from_port(endpoint.fallback_port, 450);
                if targets.is_empty() {
                    self.fallback_backoff_until
                        .insert(endpoint.fallback_port, now + Duration::from_secs(10));
                } else {
                    self.fallback_backoff_until.remove(&endpoint.fallback_port);
                }
            }
            if targets.is_empty() {
                continue;
            }

            for t in &targets {
                if t.id.is_empty() {
                    continue;
                }
                seen_raw_ids.insert(t.id.clone());
                self.target_meta_map.insert(
                    t.id.clone(),
                    TargetMeta {
                        parent_id: t.parent_id.clone(),
                        channel: endpoint.channel.clone(),
                    },
                );
                if let Some(prev_origin) = self.skipped_non_host.get(&t.id) {
                    if !is_allowed_origin(&t.url, &allowed_origins)
                        || &get_target_origin_key(&t.url) != prev_origin
                    {
                        self.skipped_non_host.remove(&t.id);
                    }
                }
            }

            for t in targets {
                let valid_type = t.target_type == "page"
                    || (t.target_type == "iframe" && t.url.starts_with("plugin://swarm--"));
                if !valid_type
                    || t.web_socket_debugger_url.is_empty()
                    || t.url.starts_with("devtools://")
                    || !is_allowed_origin(&t.url, &allowed_origins)
                    || t.title.contains("Launchpad")
                {
                    continue;
                }
                if self
                    .skipped_non_host
                    .get(&t.id)
                    .map_or(false, |orig| orig == &get_target_origin_key(&t.url))
                {
                    continue;
                }

                active_target_ids.insert(t.id.clone());
                if t.target_type == "iframe" {
                    pending_iframes.push((t, endpoint.clone()));
                } else {
                    pending_pages.push((t, endpoint.clone()));
                }
            }
        }

        for batch in [pending_pages, pending_iframes] {
            for (page, endpoint) in batch {
                if !self.attached.contains_key(&page.id) {
                    self.try_attach_target(&page, &endpoint, bundle, metrics_reader);
                } else {
                    if let Some(entry) = self.attached.get_mut(&page.id) {
                        entry.endpoint = endpoint;
                        if page.parent_id.is_some() {
                            entry.parent_id = page.parent_id;
                        }
                    }
                    if bundle_changed {
                        self.update_new_doc_script(&page.id, bundle);
                    }
                    self.heartbeat_and_ensure_injected(&page.id, bundle, metrics_reader);
                    self.sync_metrics_for_target(&page.id, bundle_changed, bundle, metrics_reader);
                }
            }
        }

        let stale_ids: Vec<String> = self
            .attached
            .keys()
            .filter(|id| !active_target_ids.contains(*id))
            .cloned()
            .collect();
        for id in stale_ids {
            self.on_target_disconnected(&id);
        }

        if !seen_raw_ids.is_empty() {
            self.skipped_non_host.retain(|id, _| seen_raw_ids.contains(id));
            self.target_meta_map.retain(|id, _| seen_raw_ids.contains(id));
        } else if self.attached.is_empty() {
            self.target_meta_map.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::CliArgs;
    use std::path::PathBuf;

    fn make_bundle(
        language: &str,
        language_preference: &str,
        app_language: &str,
        i18n_enabled: bool,
    ) -> BundleController {
        let mut b = BundleController::new(PathBuf::from("."), CliArgs::default());
        b.cached_patch_version = "2.0.5-stable-test".to_string();
        b.active_config.language = language.to_string();
        b.active_config.language_preference = language_preference.to_string();
        b.active_config.app_language = app_language.to_string();
        b.active_config.modules.i18n = i18n_enabled;
        b.cached_hud_i18n_json = r#"{"status.ready":"Ready"}"#.to_string();
        b.cached_i18n_dict_json = if i18n_enabled {
            r#"{"Settings":"設定"}"#.to_string()
        } else {
            "{}".to_string()
        };
        b.cached_i18n_skip_json = if i18n_enabled {
            r#"["Worktree"]"#.to_string()
        } else {
            "[]".to_string()
        };
        b
    }

    #[test]
    fn test_live_apply_payload_decouples_hud_and_app_dictionaries() {
        // 1. Panel language change only: sends hudI18n, omits i18nDict/i18nSkip
        let prev = make_bundle("zh-CN", "zh-CN", "off", false).active_config;
        let next = make_bundle("en", "en", "off", false);
        let p = CdpManager::build_live_apply_config_payload(&prev, &next, 10).unwrap();
        assert_eq!(p["language"], "en");
        assert_eq!(p["languagePreference"], "en");
        assert_eq!(p["appLanguage"], "off");
        assert!(p.get("hudI18n").is_some());
        assert!(p.get("i18nDict").is_none());
        assert!(p.get("i18nSkip").is_none());

        // 2. Preference auto -> zh-CN with identical resolved language: omits both dicts, sends languagePreference
        let prev = make_bundle("zh-CN", "auto", "off", false).active_config;
        let next = make_bundle("zh-CN", "zh-CN", "off", false);
        let p = CdpManager::build_live_apply_config_payload(&prev, &next, 11).unwrap();
        assert_eq!(p["languagePreference"], "zh-CN");
        assert!(p.get("hudI18n").is_none());
        assert!(p.get("i18nDict").is_none());

        // 3. Host appLanguage off -> zh-HK: sends i18nDict/i18nSkip, omits hudI18n
        let prev = make_bundle("en", "en", "off", false).active_config;
        let next = make_bundle("en", "en", "zh-HK", true);
        let p = CdpManager::build_live_apply_config_payload(&prev, &next, 12).unwrap();
        assert_eq!(p["appLanguage"], "zh-HK");
        assert_eq!(p["modules"]["i18n"], true);
        assert!(p.get("hudI18n").is_none());
        assert_eq!(p["i18nDict"]["Settings"], "設定");
        assert_eq!(p["i18nSkip"][0], "Worktree");

        // 4. Host appLanguage zh-HK -> off: omits i18nDict/i18nSkip and sets modules.i18n=false
        let prev = make_bundle("en", "en", "zh-HK", true).active_config;
        let next = make_bundle("en", "en", "off", false);
        let p = CdpManager::build_live_apply_config_payload(&prev, &next, 13).unwrap();
        assert_eq!(p["appLanguage"], "off");
        assert_eq!(p["modules"]["i18n"], false);
        assert!(p.get("hudI18n").is_none());
        assert!(p.get("i18nDict").is_none());
        assert!(p.get("i18nSkip").is_none());
    }
}
