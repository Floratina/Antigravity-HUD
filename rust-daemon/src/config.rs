//! Channel Path Discovery, JSONC Parser, Atomic `user/config.json` Persistence & Dynamic Bundle Builder

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const BASE_VERSION: &str = "2.0.0";

pub const DEFAULT_ALLOWED_ORIGINS: &[&str] = &[
    "http://127.0.0.1",
    "https://127.0.0.1",
    "http://localhost",
    "https://localhost",
    "vscode-file://",
    "plugin://swarm--",
];

#[derive(Clone, Debug, Default)]
pub struct CliArgs {
    pub safe_mode: bool,
    pub run_once: bool,
    pub cli_channel: Option<String>,
    pub port_file: Option<PathBuf>,
    pub conversations_dir: Option<PathBuf>,
    pub root_dir: Option<PathBuf>,
    pub dump_metrics_cid: Option<String>,
}

pub fn parse_cli_args(args: &[String]) -> CliArgs {
    let mut out = CliArgs::default();
    let mut i = 0usize;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--safe-mode" {
            out.safe_mode = true;
        } else if a == "--once" {
            out.run_once = true;
        } else if let Some(v) = a.strip_prefix("--channel=") {
            out.cli_channel = Some(v.to_string());
        } else if a == "--channel" && i + 1 < args.len() {
            i += 1;
            out.cli_channel = Some(args[i].clone());
        } else if let Some(v) = a.strip_prefix("--port-file=") {
            out.port_file = Some(PathBuf::from(v));
        } else if a == "--port-file" && i + 1 < args.len() {
            i += 1;
            out.port_file = Some(PathBuf::from(&args[i]));
        } else if let Some(v) = a.strip_prefix("--conversations-dir=") {
            out.conversations_dir = Some(PathBuf::from(v));
        } else if a == "--conversations-dir" && i + 1 < args.len() {
            i += 1;
            out.conversations_dir = Some(PathBuf::from(&args[i]));
        } else if let Some(v) = a.strip_prefix("--root-dir=") {
            out.root_dir = Some(PathBuf::from(v));
        } else if a == "--root-dir" && i + 1 < args.len() {
            i += 1;
            out.root_dir = Some(PathBuf::from(&args[i]));
        } else if let Some(v) = a.strip_prefix("--dump-metrics=") {
            out.dump_metrics_cid = Some(v.to_string());
        } else if a == "--dump-metrics" && i + 1 < args.len() {
            i += 1;
            out.dump_metrics_cid = Some(args[i].clone());
        }
        i += 1;
    }
    out
}

pub fn resolve_root_dir(cli: &CliArgs) -> PathBuf {
    if let Some(ref explicit) = cli.root_dir {
        return explicit.clone();
    }
    if let Ok(env_root) = env::var("AGY_HUD_ROOT_DIR") {
        if !env_root.trim().is_empty() {
            return PathBuf::from(env_root.trim());
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            // Deployed inside `<plugin_root>/sidecars/daemon/agy-hud-sidecar.exe`
            if let Some(plugin_root) = exe_dir.parent().and_then(|p| p.parent()) {
                if plugin_root.join("core").is_dir() {
                    return plugin_root.to_path_buf();
                }
            }
            // Or inside `<repo>/rust-daemon/target/release/agy-hud-sidecar.exe`
            if let Some(repo_root) = exe_dir
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.parent())
            {
                if repo_root.join("core").is_dir() {
                    return repo_root.to_path_buf();
                }
            }
            if exe_dir.join("core").is_dir() {
                return exe_dir.to_path_buf();
            }
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn strip_utf8_bom(raw: &str) -> &str {
    raw.strip_prefix('\u{feff}').unwrap_or(raw)
}

pub fn home_dir() -> PathBuf {
    if cfg!(windows) {
        if let Ok(up) = env::var("USERPROFILE") {
            if !up.is_empty() {
                return PathBuf::from(up);
            }
        }
    }
    if let Ok(h) = env::var("HOME") {
        if !h.is_empty() {
            return PathBuf::from(h);
        }
    }
    PathBuf::from(".")
}

pub fn get_file_mtime_sig(path: &Path) -> String {
    match fs::metadata(path) {
        Ok(st) if st.is_file() => {
            let ms = st
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            format!("{}:{}", ms, st.len())
        }
        _ => "0:0".to_string(),
    }
}

pub fn list_sorted_files(dir: &Path, ext: &str) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.ends_with(ext))
        .collect();
    names.sort();
    names.into_iter().map(|n| dir.join(n)).collect()
}

fn skip_jsonc_trivia(bytes: &[u8], mut k: usize) -> usize {
    let len = bytes.len();
    while k < len {
        let b = bytes[k];
        if b.is_ascii_whitespace() {
            k += 1;
        } else if b == b'/' && k + 1 < len && bytes[k + 1] == b'/' {
            k += 2;
            while k < len && bytes[k] != b'\n' {
                k += 1;
            }
        } else if b == b'/' && k + 1 < len && bytes[k + 1] == b'*' {
            k += 2;
            while k + 1 < len && !(bytes[k] == b'*' && bytes[k + 1] == b'/') {
                k += 1;
            }
            k = (k + 2).min(len);
        } else {
            break;
        }
    }
    k
}

pub fn extract_jsonc_number_property(raw: &str, target_prop: &str) -> Option<u16> {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut depth: i32 = 0;
    let mut open_brace = false;
    let mut close_brace = false;
    let mut result: Option<u16> = None;

    while i < len {
        let ch = bytes[i];
        let next = if i + 1 < len { bytes[i + 1] } else { 0 };

        if ch == b'/' && next == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if ch == b'/' && next == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        if ch == b'"' {
            i += 1;
            let start = i;
            let mut val = Vec::new();
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    val.push(bytes[i]);
                    val.push(bytes[i + 1]);
                    i += 2;
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                val.push(bytes[i]);
                i += 1;
            }
            let _ = start;
            if depth == 1 && open_brace && !close_brace {
                if std::str::from_utf8(&val).ok() == Some(target_prop) {
                    let k = skip_jsonc_trivia(bytes, i);
                    if k < len && bytes[k] == b':' {
                        let v_start = skip_jsonc_trivia(bytes, k + 1);
                        let mut v_end = v_start;
                        while v_end < len && bytes[v_end].is_ascii_digit() {
                            v_end += 1;
                        }
                        if v_end > v_start {
                            if let Ok(s) = std::str::from_utf8(&bytes[v_start..v_end]) {
                                if let Ok(p) = s.parse::<u16>() {
                                    if p > 0 {
                                        result = Some(p);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            continue;
        }
        if ch == b'{' {
            if depth == 0 && !open_brace {
                open_brace = true;
            }
            depth += 1;
        } else if ch == b'}' {
            depth -= 1;
            if depth == 0 && open_brace && !close_brace {
                close_brace = true;
            }
        }
        i += 1;
    }
    result
}

#[derive(Clone, Debug)]
pub struct ChannelEndpoint {
    pub channel: String,
    pub port_file: PathBuf,
    pub ls_log_file: PathBuf,
    pub fallback_port: u16,
    pub channel_installed: bool,
    pub conversations_dir: PathBuf,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModulesConfig {
    pub theme: bool,
    pub i18n: bool,
    pub metrics: bool,
    pub ssh_remote: bool,
    pub deadlock_healer: bool,
    pub zoom_shortcuts: bool,
    pub cdp_auto_relaunch: bool,
    pub custom_css: bool,
    pub custom_js: bool,
}

impl Default for ModulesConfig {
    fn default() -> Self {
        Self {
            theme: false,
            i18n: true,
            metrics: true,
            ssh_remote: false,
            deadlock_healer: true,
            zoom_shortcuts: true,
            cdp_auto_relaunch: false,
            custom_css: true,
            custom_js: true,
        }
    }
}

pub const DEFAULT_REPLY_FONT_SIZE: f64 = 15.0;
pub const DEFAULT_UI_FONT_SIZE: f64 = 14.0;
pub const MIN_REPLY_FONT_SIZE: f64 = 12.0;
pub const MAX_REPLY_FONT_SIZE: f64 = 20.0;
pub const MIN_UI_FONT_SIZE: f64 = 12.0;
pub const MAX_UI_FONT_SIZE: f64 = 18.0;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypographyConfig {
    pub enabled: bool,
    pub reply_font_size: f64,
    pub ui_font_size: f64,
}

impl Default for TypographyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            reply_font_size: DEFAULT_REPLY_FONT_SIZE,
            ui_font_size: DEFAULT_UI_FONT_SIZE,
        }
    }
}

pub fn sanitize_font_size(raw: f64, min: f64, max: f64, fallback: f64) -> f64 {
    if !raw.is_finite() {
        return fallback;
    }
    let clamped = raw.clamp(min, max);
    (clamped * 2.0).round() / 2.0
}

fn parse_typography_config(val: Option<&Value>) -> TypographyConfig {
    let mut cfg = TypographyConfig::default();
    let Some(obj) = val.and_then(|v| v.as_object()) else {
        return cfg;
    };
    if let Some(b) = obj.get("enabled").and_then(|v| v.as_bool()) {
        cfg.enabled = b;
    }
    if let Some(n) = obj.get("replyFontSize").and_then(|v| v.as_f64()) {
        cfg.reply_font_size =
            sanitize_font_size(n, MIN_REPLY_FONT_SIZE, MAX_REPLY_FONT_SIZE, DEFAULT_REPLY_FONT_SIZE);
    }
    if let Some(n) = obj.get("uiFontSize").and_then(|v| v.as_f64()) {
        cfg.ui_font_size =
            sanitize_font_size(n, MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE, DEFAULT_UI_FONT_SIZE);
    }
    cfg
}

#[derive(Clone, Debug)]
pub struct ActiveConfig {
    pub enabled: bool,
    pub channel: String,
    pub telemetry_cache_mode: String,
    pub telemetry_position: String,
    pub manual_context_limit: u64,
    pub fallback_context_limit: u64,
    pub modules: ModulesConfig,
    pub typography: TypographyConfig,
    pub ssh_hosts: Vec<String>,
    pub allowed_origins: Vec<String>,
    pub endpoints: Vec<ChannelEndpoint>,
}

impl Default for ActiveConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            channel: "auto".to_string(),
            telemetry_cache_mode: "session".to_string(),
            telemetry_position: "bottom".to_string(),
            manual_context_limit: 0,
            fallback_context_limit: 256_000,
            modules: ModulesConfig::default(),
            typography: TypographyConfig::default(),
            ssh_hosts: Vec::new(),
            allowed_origins: DEFAULT_ALLOWED_ORIGINS.iter().map(|s| s.to_string()).collect(),
            endpoints: Vec::new(),
        }
    }
}

pub fn resolve_channel_paths(single_channel: &str, user_cfg: &Value, cli: &CliArgs) -> ChannelEndpoint {
    let home = home_dir();
    let is_insiders = single_channel == "insiders";
    let app_dir_name = if is_insiders {
        "Antigravity - Insiders"
    } else {
        "Antigravity"
    };
    let gemini_sub = if is_insiders {
        ".gemini/antigravity-insiders"
    } else {
        ".gemini/antigravity"
    };

    let default_port_file = if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join(app_dir_name)
            .join("DevToolsActivePort")
    } else if cfg!(windows) {
        let app_data = env::var("APPDATA")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        app_data.join(app_dir_name).join("DevToolsActivePort")
    } else {
        let xdg = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        xdg.join(app_dir_name).join("DevToolsActivePort")
    };

    let default_conv_dir = home.join(gemini_sub).join("conversations");
    let dot_dir = home.join(if is_insiders {
        ".antigravity-insiders"
    } else {
        ".antigravity"
    });
    let argv_path = dot_dir.join("argv.json");
    let mut fallback_port: u16 = if is_insiders { 9223 } else { 9222 };
    if let Ok(raw_argv) = fs::read_to_string(&argv_path) {
        if let Some(p) = extract_jsonc_number_property(&raw_argv, "remote-debugging-port") {
            fallback_port = p;
        }
    }
    if let Some(cfg_fb) = user_cfg.get("fallbackPort").and_then(|v| v.as_u64()) {
        if (1..=65535).contains(&cfg_fb) {
            fallback_port = cfg_fb as u16;
        }
    }

    let port_file = cli
        .port_file
        .clone()
        .or_else(|| {
            user_cfg
                .get("portFile")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| default_port_file.clone());

    let ls_log_file = if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Logs")
            .join(app_dir_name)
            .join("language_server.log")
    } else {
        default_port_file
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("logs")
            .join("language_server.log")
    };

    let channel_installed = port_file.exists()
        || default_port_file.parent().map_or(false, |p| p.exists())
        || dot_dir.exists();

    let conversations_dir = cli
        .conversations_dir
        .clone()
        .or_else(|| {
            user_cfg
                .get("conversationsDir")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or(default_conv_dir);

    ChannelEndpoint {
        channel: single_channel.to_string(),
        port_file,
        ls_log_file,
        fallback_port,
        channel_installed,
        conversations_dir,
    }
}

pub fn resolve_active_endpoints(channel_mode: &str, user_cfg: &Value, cli: &CliArgs) -> Vec<ChannelEndpoint> {
    let has_explicit_port = cli.port_file.is_some()
        || user_cfg
            .get("portFile")
            .and_then(|v| v.as_str())
            .map_or(false, |s| !s.is_empty());
    if has_explicit_port {
        let ch = if channel_mode == "insiders" {
            "insiders"
        } else {
            "stable"
        };
        return vec![resolve_channel_paths(ch, user_cfg, cli)];
    }
    if channel_mode == "stable" || channel_mode == "insiders" {
        return vec![resolve_channel_paths(channel_mode, user_cfg, cli)];
    }
    vec![
        resolve_channel_paths("stable", user_cfg, cli),
        resolve_channel_paths("insiders", user_cfg, cli),
    ]
}

fn read_json_safe(path: &Path) -> Value {
    let Ok(raw) = fs::read_to_string(path) else {
        return Value::Object(Map::new());
    };
    serde_json::from_str(strip_utf8_bom(&raw)).unwrap_or_else(|_| Value::Object(Map::new()))
}

fn read_text_safe(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

fn load_i18n_dictionary_and_skips(
    base_val: &Value,
    override_val: Option<&Value>,
) -> (BTreeMap<String, String>, BTreeSet<String>) {
    let mut dict = BTreeMap::new();
    let mut skips = BTreeSet::new();

    if let Some(obj) = base_val.as_object() {
        for (k, v) in obj {
            if k.starts_with('_') {
                continue;
            }
            if v.is_null() {
                skips.insert(k.clone());
            } else if let Some(s) = v.as_str() {
                if s == k {
                    skips.insert(k.clone());
                } else {
                    dict.insert(k.clone(), s.to_string());
                }
            }
        }
    }

    if let Some(ov_raw) = override_val {
        if let Some(obj) = ov_raw.as_object() {
            let source = obj
                .get("exact")
                .and_then(|v| v.as_object())
                .unwrap_or(obj);
            for (k, v) in source {
                if k.starts_with('_') {
                    continue;
                }
                if v.is_null() {
                    dict.remove(k);
                    skips.insert(k.clone());
                } else if let Some(s) = v.as_str() {
                    if s == k {
                        dict.remove(k);
                        skips.insert(k.clone());
                    } else {
                        skips.remove(k);
                        dict.insert(k.clone(), s.to_string());
                    }
                }
            }
        }
    }

    (dict, skips)
}

pub struct BundleController {
    root_dir: PathBuf,
    core_dir: PathBuf,
    styles_dir: PathBuf,
    runtime_dir: PathBuf,
    user_dir: PathBuf,
    cli: CliArgs,
    cached_sig: String,
    pub cached_inject_script: String,
    pub cached_patch_version: String,
    pub cached_base_css: String,
    pub cached_i18n_dict_json: String,
    pub cached_i18n_skip_json: String,
    pub active_config: ActiveConfig,
}

impl BundleController {
    pub fn new(root_dir: PathBuf, cli: CliArgs) -> Self {
        let core_dir = root_dir.join("core");
        let styles_dir = core_dir.join("styles");
        let runtime_dir = core_dir.join("runtime");
        let user_dir = root_dir.join("user");
        Self {
            root_dir,
            core_dir,
            styles_dir,
            runtime_dir,
            user_dir,
            cli,
            cached_sig: String::new(),
            cached_inject_script: String::new(),
            cached_patch_version: String::new(),
            cached_base_css: String::new(),
            cached_i18n_dict_json: "{}".to_string(),
            cached_i18n_skip_json: "[]".to_string(),
            active_config: ActiveConfig::default(),
        }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub fn apply_user_config_patch(&mut self, raw_patch: &str) -> Result<(), String> {
        let patch_val: Value =
            serde_json::from_str(raw_patch).map_err(|e| format!("invalid config patch JSON: {}", e))?;
        let Some(patch_obj) = patch_val.as_object() else {
            return Err("config patch must be a JSON object".to_string());
        };

        let _ = fs::create_dir_all(&self.user_dir);
        let cfg_path = self.user_dir.join("config.json");
        let mut cur_val = read_json_safe(&cfg_path);
        if !cur_val.is_object() {
            cur_val = Value::Object(Map::new());
        }
        let cur_obj = cur_val.as_object_mut().unwrap();

        cur_obj.remove("telemetryLayout");
        if let Some(cache_mode) = patch_obj.get("telemetryCacheMode").and_then(|v| v.as_str()) {
            let clean = if cache_mode == "step" { "step" } else { "session" };
            cur_obj.insert("telemetryCacheMode".to_string(), Value::String(clean.to_string()));
        }
        if let Some(pos) = patch_obj.get("telemetryPosition").and_then(|v| v.as_str()) {
            let clean = if pos == "top-right" { "top-right" } else { "bottom" };
            cur_obj.insert("telemetryPosition".to_string(), Value::String(clean.to_string()));
        }
        if let Some(enabled) = patch_obj.get("enabled").and_then(|v| v.as_bool()) {
            cur_obj.insert("enabled".to_string(), Value::Bool(enabled));
        }
        if let Some(mods_patch) = patch_obj.get("modules").and_then(|v| v.as_object()) {
            let entry = cur_obj
                .entry("modules".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if !entry.is_object() {
                *entry = Value::Object(Map::new());
            }
            let mods_obj = entry.as_object_mut().unwrap();
            let allowed = [
                "i18n",
                "metrics",
                "sshRemote",
                "deadlockHealer",
                "zoomShortcuts",
                "customCss",
                "customJs",
            ];
            for k in allowed {
                if let Some(b) = mods_patch.get(k).and_then(|v| v.as_bool()) {
                    mods_obj.insert(k.to_string(), Value::Bool(b));
                }
            }
            // Enforce dropped legacy modules off
            mods_obj.insert("theme".to_string(), Value::Bool(false));
            mods_obj.insert("cdpAutoRelaunch".to_string(), Value::Bool(false));
        }
        if let Some(typo_patch) = patch_obj.get("typography").and_then(|v| v.as_object()) {
            let mut merged = parse_typography_config(cur_obj.get("typography"));
            if let Some(b) = typo_patch.get("enabled").and_then(|v| v.as_bool()) {
                merged.enabled = b;
            }
            if let Some(n) = typo_patch.get("replyFontSize").and_then(|v| v.as_f64()) {
                merged.reply_font_size = sanitize_font_size(
                    n,
                    MIN_REPLY_FONT_SIZE,
                    MAX_REPLY_FONT_SIZE,
                    merged.reply_font_size,
                );
            }
            if let Some(n) = typo_patch.get("uiFontSize").and_then(|v| v.as_f64()) {
                merged.ui_font_size = sanitize_font_size(
                    n,
                    MIN_UI_FONT_SIZE,
                    MAX_UI_FONT_SIZE,
                    merged.ui_font_size,
                );
            }
            cur_obj.insert(
                "typography".to_string(),
                json!({
                    "enabled": merged.enabled,
                    "replyFontSize": merged.reply_font_size,
                    "uiFontSize": merged.ui_font_size,
                }),
            );
        }

        let serialized = serde_json::to_string_pretty(&cur_val)
            .map_err(|e| format!("serialize config error: {}", e))?
            + "\n";
        let tmp_path = self.user_dir.join("config.json.tmp");
        fs::write(&tmp_path, serialized.as_bytes())
            .map_err(|e| format!("write temp config error: {}", e))?;
        fs::rename(&tmp_path, &cfg_path)
            .or_else(|_| fs::write(&cfg_path, serialized.as_bytes()))
            .map_err(|e| format!("commit config error: {}", e))?;
        let _ = fs::remove_file(&tmp_path);
        // Always invalidate cached file signature so same-tick / same-size updates
        // immediately rebuild `cached_inject_script` and `Page.addScriptToEvaluateOnNewDocument`.
        self.cached_sig.clear();
        Ok(())
    }

    pub fn rebuild_if_needed(&mut self) -> bool {
        let style_files = list_sorted_files(&self.styles_dir, ".css");
        let runtime_files = list_sorted_files(&self.runtime_dir, ".js");
        let mut core_files = Vec::new();
        core_files.extend(style_files.iter().cloned());
        core_files.push(self.core_dir.join("i18n.json"));
        core_files.extend(runtime_files.iter().cloned());

        let user_files = if self.cli.safe_mode {
            Vec::new()
        } else {
            vec![
                self.user_dir.join("config.json"),
                self.user_dir.join("custom.css"),
                self.user_dir.join("i18n.override.json"),
                self.user_dir.join("custom.js"),
            ]
        };

        let core_sig: Vec<String> = core_files.iter().map(|p| get_file_mtime_sig(p)).collect();
        let user_sig: Vec<String> = user_files.iter().map(|p| get_file_mtime_sig(p)).collect();
        let sig = format!(
            "{}|{}|safe:{}|cli:{}",
            core_sig.join("|"),
            user_sig.join("|"),
            self.cli.safe_mode,
            self.cli.cli_channel.as_deref().unwrap_or("")
        );

        if sig == self.cached_sig && !self.cached_inject_script.is_empty() {
            return false;
        }

        let user_cfg = if self.cli.safe_mode {
            Value::Object(Map::new())
        } else {
            read_json_safe(&self.user_dir.join("config.json"))
        };

        let enabled = if self.cli.safe_mode {
            true
        } else {
            user_cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true)
        };
        let channel = self
            .cli
            .cli_channel
            .clone()
            .or_else(|| {
                user_cfg
                    .get("channel")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "auto".to_string());

        let telemetry_cache_mode = match user_cfg.get("telemetryCacheMode").and_then(|v| v.as_str()) {
            Some("step") => "step".to_string(),
            _ => "session".to_string(),
        };
        let telemetry_position = match user_cfg.get("telemetryPosition").and_then(|v| v.as_str()) {
            Some("top-right") => "top-right".to_string(),
            _ => "bottom".to_string(),
        };

        let manual_context_limit = match user_cfg.get("contextLimit") {
            Some(Value::Number(n)) => n.as_u64().unwrap_or(0),
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() || t.eq_ignore_ascii_case("auto") {
                    0
                } else {
                    t.parse::<u64>().unwrap_or(0)
                }
            }
            _ => 0,
        };
        let fallback_context_limit = user_cfg
            .get("fallbackContextLimit")
            .and_then(|v| v.as_u64())
            .filter(|&v| v > 0)
            .unwrap_or(256_000);

        let raw_mods = user_cfg.get("modules").and_then(|v| v.as_object());
        let bool_mod = |k: &str, def: bool| -> bool {
            raw_mods
                .and_then(|m| m.get(k))
                .and_then(|v| v.as_bool())
                .unwrap_or(def)
        };

        let has_i18n_files = self.core_dir.join("i18n.json").is_file()
            && self.runtime_dir.join("60-i18n-engine.js").is_file();
        let has_metrics_files = self.runtime_dir.join("50-telemetry-ui.js").is_file();
        let has_guards_file = self.runtime_dir.join("10-guards.js").is_file();

        let modules = ModulesConfig {
            // Codex skinning & auto host-killing are intentionally dropped in Rust Sidecar
            theme: false,
            i18n: has_i18n_files && bool_mod("i18n", true),
            metrics: has_metrics_files && bool_mod("metrics", true),
            ssh_remote: has_metrics_files && bool_mod("sshRemote", false),
            deadlock_healer: has_guards_file && bool_mod("deadlockHealer", true),
            zoom_shortcuts: has_guards_file && bool_mod("zoomShortcuts", true),
            cdp_auto_relaunch: false,
            custom_css: bool_mod("customCss", true),
            custom_js: bool_mod("customJs", true),
        };

        let typography = if self.cli.safe_mode {
            TypographyConfig::default()
        } else {
            parse_typography_config(user_cfg.get("typography"))
        };

        let ssh_hosts: Vec<String> = user_cfg
            .get("sshHosts")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let theme_vars = if !self.cli.safe_mode {
            user_cfg
                .get("themeVars")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default()
        } else {
            Map::new()
        };

        let mut selectors = user_cfg
            .get("selectors")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if let Some(bp) = selectors.get("branchPillInBox").and_then(|v| v.as_str()) {
            if !bp.contains("project-branch-picker") {
                selectors.remove("branchPillInBox");
            }
        }
        if let Some(hg) = selectors.get("homeGreeting").and_then(|v| v.as_str()) {
            if !hg.contains("home-splash-content") {
                selectors.remove("homeGreeting");
            }
        }
        if let Some(ex) = selectors.get("excludeI18n").and_then(|v| v.as_str()) {
            if !ex.trim().is_empty() && !ex.contains(".monaco-editor") {
                let appended = format!(
                    "{}, .monaco-editor, .monaco-diff-editor, .xterm, [data-markdown-root], [data-testid=\"user-message-content\"], .agy-user-bubble, [class*=\"onyx-key\"]",
                    ex
                );
                selectors.insert("excludeI18n".to_string(), Value::String(appended));
            }
        }

        let allowed_origins = user_cfg
            .get("allowedOrigins")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_ALLOWED_ORIGINS.iter().map(|s| s.to_string()).collect());

        let endpoints = resolve_active_endpoints(&channel, &user_cfg, &self.cli);

        // Only load non-Codex-skin styles (`30-telemetry.css` + `40-hud-settings.css`)
        let active_style_texts: Vec<String> = style_files
            .iter()
            .filter(|p| {
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name == "30-telemetry.css" {
                    modules.metrics
                } else {
                    name == "40-hud-settings.css"
                }
            })
            .map(|p| read_text_safe(p))
            .collect();
        let base_css = active_style_texts.join("\n\n");

        let custom_css = if !self.cli.safe_mode && modules.custom_css {
            read_text_safe(&self.user_dir.join("custom.css"))
        } else {
            String::new()
        };

        let (merged_dict, skipped_keys) = if modules.i18n {
            let base_val = read_json_safe(&self.core_dir.join("i18n.json"));
            let ov_val = if !self.cli.safe_mode {
                Some(read_json_safe(&self.user_dir.join("i18n.override.json")))
            } else {
                None
            };
            load_i18n_dictionary_and_skips(&base_val, ov_val.as_ref())
        } else {
            (BTreeMap::new(), BTreeSet::new())
        };
        let skip_vec: Vec<String> = skipped_keys.into_iter().collect();

        let custom_js = if !self.cli.safe_mode && modules.custom_js {
            read_text_safe(&self.user_dir.join("custom.js"))
        } else {
            String::new()
        };

        let runtime_template = runtime_files
            .iter()
            .map(|p| read_text_safe(p))
            .collect::<Vec<_>>()
            .join("\n");

        let dict_json = serde_json::to_string(&merged_dict).unwrap_or_else(|_| "{}".to_string());
        let skip_json = serde_json::to_string(&skip_vec).unwrap_or_else(|_| "[]".to_string());
        let meta_json = serde_json::to_string(&json!({
            "telemetryCacheMode": telemetry_cache_mode,
            "telemetryPosition": telemetry_position,
            "modules": modules,
            "typography": typography,
            "themeVars": theme_vars,
            "selectors": selectors,
        }))
        .unwrap_or_default();

        let mut hasher = Sha256::new();
        hasher.update(enabled.to_string().as_bytes());
        hasher.update(runtime_template.as_bytes());
        hasher.update(base_css.as_bytes());
        hasher.update(custom_css.as_bytes());
        hasher.update(dict_json.as_bytes());
        hasher.update(skip_json.as_bytes());
        hasher.update(custom_js.as_bytes());
        hasher.update(meta_json.as_bytes());
        let digest = hasher.finalize();
        let short_hash = format!(
            "{:02x}{:02x}{:02x}{:02x}",
            digest[0], digest[1], digest[2], digest[3]
        );

        let channel_tag = if channel == "insiders" {
            "insiders"
        } else {
            "stable"
        };
        let patch_version = format!("{}-{}-{}", BASE_VERSION, channel_tag, short_hash);
        let platform_str = if cfg!(windows) {
            "win32"
        } else if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        };

        let context_limit_val = if manual_context_limit > 0 {
            json!(manual_context_limit)
        } else {
            json!("auto")
        };

        let boot_payload = json!({
            "backend": "rust-sidecar",
            "heartbeatTimeoutMs": 3200,
            "version": patch_version,
            "platform": platform_str,
            "enabled": enabled,
            "preset": "codex-pure-white",
            "telemetryCacheMode": telemetry_cache_mode,
            "telemetryPosition": telemetry_position,
            "cssText": base_css,
            "customCss": custom_css,
            "themeVars": theme_vars,
            "i18nDict": merged_dict,
            "i18nSkip": skip_vec,
            "modules": modules,
            "typography": typography,
            "selectors": selectors,
            "userConfig": {
                "enabled": enabled,
                "channel": channel,
                "telemetryCacheMode": telemetry_cache_mode,
                "telemetryPosition": telemetry_position,
                "contextLimit": context_limit_val,
                "modules": modules,
                "typography": typography,
                "sshHosts": ssh_hosts,
                "themeVars": theme_vars,
            },
            "customJs": custom_js,
        });

        let boot_json = serde_json::to_string(&boot_payload).unwrap_or_else(|_| "{}".to_string());
        let replacement = format!("}})({});", boot_json);
        let inject_script = runtime_template.replacen("})(__AG_BOOT_PAYLOAD__);", &replacement, 1);

        self.active_config = ActiveConfig {
            enabled,
            channel,
            telemetry_cache_mode,
            telemetry_position,
            manual_context_limit,
            fallback_context_limit,
            modules,
            typography,
            ssh_hosts,
            allowed_origins,
            endpoints,
        };
        self.cached_patch_version = patch_version;
        self.cached_inject_script = inject_script;
        self.cached_base_css = base_css;
        self.cached_i18n_dict_json = dict_json;
        self.cached_i18n_skip_json = skip_json;
        self.cached_sig = sig;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_jsonc_port() {
        let raw = r#"{
            // Antigravity startup arguments
            "enable-crash-reporter": true,
            /* multi-line
               comment */
            "remote-debugging-port": 9333
        }"#;
        assert_eq!(
            extract_jsonc_number_property(raw, "remote-debugging-port"),
            Some(9333)
        );
    }

    #[test]
    fn test_i18n_null_and_identity_skip_with_overrides() {
        let base = json!({
            "_comment": "ignore me",
            "Settings": "系统设置",
            "Worktree": "Worktree",
            "Plan": null,
            "Cancel": "取消"
        });
        let ov = json!({
            "_comment": "user overrides",
            "Plan": "规划",
            "Cancel": null
        });
        let (dict, skips) = load_i18n_dictionary_and_skips(&base, Some(&ov));
        assert_eq!(dict.get("Settings").map(String::as_str), Some("系统设置"));
        assert_eq!(dict.get("Plan").map(String::as_str), Some("规划"));
        assert!(!dict.contains_key("Worktree"));
        assert!(!dict.contains_key("Cancel"));
        assert!(!dict.contains_key("_comment"));
        assert!(skips.contains("Worktree"));
        assert!(skips.contains("Cancel"));
        assert!(!skips.contains("Plan"));
    }

    #[test]
    fn test_typography_config_parse_and_clamp() {
        let def = parse_typography_config(None);
        assert!(!def.enabled);
        assert_eq!(def.reply_font_size, 15.0);
        assert_eq!(def.ui_font_size, 14.0);

        let raw = json!({
            "enabled": true,
            "replyFontSize": 15.26,
            "uiFontSize": 99.0
        });
        let parsed = parse_typography_config(Some(&raw));
        assert!(parsed.enabled);
        assert_eq!(parsed.reply_font_size, 15.5);
        assert_eq!(parsed.ui_font_size, MAX_UI_FONT_SIZE);

        let low = json!({
            "enabled": true,
            "replyFontSize": 3.0,
            "uiFontSize": 8.0
        });
        let parsed_low = parse_typography_config(Some(&low));
        assert_eq!(parsed_low.reply_font_size, MIN_REPLY_FONT_SIZE);
        assert_eq!(parsed_low.ui_font_size, MIN_UI_FONT_SIZE);
    }

    #[test]
    fn test_apply_user_config_patch_typography() {
        let tmp_root = env::temp_dir().join(format!(
            "agy_hud_typo_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp_root);
        let _ = fs::create_dir_all(tmp_root.join("core").join("runtime"));
        let _ = fs::write(
            tmp_root.join("core").join("runtime").join("90-tail.js"),
            "((b)=>{})(__AG_BOOT_PAYLOAD__);",
        );
        let mut ctrl = BundleController::new(tmp_root.clone(), CliArgs::default());

        ctrl.apply_user_config_patch(
            r#"{"typography":{"enabled":true,"replyFontSize":15.5,"uiFontSize":13.5}}"#,
        )
        .expect("patch should succeed");
        assert!(ctrl.rebuild_if_needed(), "first rebuild should pick up patched typography");
        assert!(ctrl.active_config.typography.enabled);
        assert_eq!(ctrl.active_config.typography.reply_font_size, 15.5);
        assert_eq!(ctrl.active_config.typography.ui_font_size, 13.5);

        let saved = read_json_safe(&tmp_root.join("user").join("config.json"));
        let parsed = parse_typography_config(saved.get("typography"));
        assert!(parsed.enabled);
        assert_eq!(parsed.reply_font_size, 15.5);
        assert_eq!(parsed.ui_font_size, 13.5);

        // Partial same-size patch in the exact same tick must still invalidate cache & rebuild
        ctrl.apply_user_config_patch(r#"{"typography":{"replyFontSize":15.0}}"#)
            .expect("partial patch should succeed");
        assert!(
            ctrl.rebuild_if_needed(),
            "same-size rapid config patch must invalidate cached_sig and rebuild bundle"
        );
        assert_eq!(ctrl.active_config.typography.reply_font_size, 15.0);
        assert_eq!(ctrl.active_config.typography.ui_font_size, 13.5);
        assert!(ctrl.cached_inject_script.contains("\"replyFontSize\":15.0"));

        let saved2 = read_json_safe(&tmp_root.join("user").join("config.json"));
        let parsed2 = parse_typography_config(saved2.get("typography"));
        assert!(parsed2.enabled);
        assert_eq!(parsed2.reply_font_size, 15.0);
        assert_eq!(parsed2.ui_font_size, 13.5);

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn test_apply_user_config_patch_telemetry_position() {
        let tmp_root = env::temp_dir().join(format!(
            "agy_hud_pos_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp_root);
        let mut ctrl = BundleController::new(tmp_root.clone(), CliArgs::default());

        ctrl.apply_user_config_patch(r#"{"telemetryPosition":"top-right"}"#)
            .expect("top-right patch should succeed");
        let saved = read_json_safe(&tmp_root.join("user").join("config.json"));
        assert_eq!(
            saved.get("telemetryPosition").and_then(|v| v.as_str()),
            Some("top-right")
        );

        // Invalid values sanitize back to "bottom"
        ctrl.apply_user_config_patch(r#"{"telemetryPosition":"floating-invalid"}"#)
            .expect("sanitized patch should succeed");
        let saved2 = read_json_safe(&tmp_root.join("user").join("config.json"));
        assert_eq!(
            saved2.get("telemetryPosition").and_then(|v| v.as_str()),
            Some("bottom")
        );

        let _ = fs::remove_dir_all(&tmp_root);
    }
}
