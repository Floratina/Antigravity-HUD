//! Channel Path Discovery, JSONC Parser, Atomic `user/config.json` Persistence & Dynamic Bundle Builder

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;

#[cfg(windows)]
const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
#[cfg(windows)]
const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn MoveFileExW(
        lp_existing_file_name: *const u16,
        lp_new_file_name: *const u16,
        dw_flags: u32,
    ) -> i32;
    fn GetUserDefaultUILanguage() -> u16;
    fn LCIDToLocaleName(locale: u32, name: *mut u16, len: i32, flags: u32) -> i32;
    fn GetUserDefaultLocaleName(name: *mut u16, len: i32) -> i32;
}

pub fn atomic_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut last_err = std::io::Error::other("MoveFileExW failed");
        for attempt in 0..4 {
            // SAFETY: Both pointers are valid null-terminated UTF-16 strings for the call duration.
            let ok = unsafe {
                MoveFileExW(
                    src_w.as_ptr(),
                    dst_w.as_ptr(),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            };
            if ok != 0 {
                return Ok(());
            }
            last_err = std::io::Error::last_os_error();
            if attempt < 3 {
                thread::sleep(Duration::from_millis(15 * (attempt as u64 + 1)));
            }
        }
        Err(last_err)
    }
    #[cfg(not(windows))]
    {
        fs::rename(src, dst)
    }
}

pub fn backup_path_for(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|s| s.to_os_string())
        .unwrap_or_else(|| "config.json".into());
    name.push(".bak");
    path.with_file_name(name)
}

pub fn write_file_atomic_with_backup(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create dir error: {}", e))?;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config.json"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    {
        let mut f = File::create(&tmp_path).map_err(|e| format!("create temp file error: {}", e))?;
        f.write_all(bytes)
            .map_err(|e| format!("write temp file error: {}", e))?;
        let _ = f.sync_all();
    }

    // Snapshot existing valid JSON to `.bak` before replacing the target file
    if let Ok(existing_raw) = fs::read_to_string(path) {
        if let Ok(Value::Object(_)) = serde_json::from_str::<Value>(strip_utf8_bom(&existing_raw)) {
            let bak_path = backup_path_for(path);
            let _ = fs::write(&bak_path, existing_raw.as_bytes());
        }
    }

    if let Err(err) = atomic_replace_file(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("atomic commit error: {}", err));
    }
    Ok(())
}

pub fn read_json_object_resilient(path: &Path) -> Result<Value, String> {
    let bak_path = backup_path_for(path);
    if !path.exists() {
        if bak_path.exists() {
            if let Ok(raw_bak) = fs::read_to_string(&bak_path) {
                if let Ok(val @ Value::Object(_)) =
                    serde_json::from_str::<Value>(strip_utf8_bom(&raw_bak))
                {
                    return Ok(val);
                }
            }
        }
        return Ok(Value::Object(Map::new()));
    }

    let mut last_err = String::new();
    for attempt in 0..3 {
        match fs::read_to_string(path) {
            Ok(raw) => match serde_json::from_str::<Value>(strip_utf8_bom(&raw)) {
                Ok(val @ Value::Object(_)) => return Ok(val),
                Ok(_) => last_err = "root JSON is not an object".to_string(),
                Err(e) => last_err = format!("JSON parse error: {}", e),
            },
            Err(e) => last_err = format!("read error: {}", e),
        }
        if attempt < 2 {
            thread::sleep(Duration::from_millis(20 * (attempt as u64 + 1)));
        }
    }

    // Fallback to `.bak` if primary file was truncated or corrupted
    if bak_path.exists() {
        if let Ok(raw_bak) = fs::read_to_string(&bak_path) {
            if let Ok(val @ Value::Object(_)) =
                serde_json::from_str::<Value>(strip_utf8_bom(&raw_bak))
            {
                return Ok(val);
            }
        }
    }

    Err(format!(
        "failed to read valid JSON object from {:?}: {}",
        path, last_err
    ))
}

pub const BASE_VERSION: &str = "2.0.4";

pub fn map_locale_tag_to_language(tag: &str) -> Option<&'static str> {
    let tag = tag.trim().split(['.', '@']).next()?;
    let mut subtags = tag.split(['-', '_']);
    let primary = subtags.next()?;
    if primary.eq_ignore_ascii_case("zh") {
        let traditional = subtags.next().is_some_and(|subtag| {
            ["hk", "tw", "mo", "hant"]
                .iter()
                .any(|region| subtag.eq_ignore_ascii_case(region))
        });
        Some(if traditional { "zh-HK" } else { "zh-CN" })
    } else if primary.eq_ignore_ascii_case("ja") || tag.eq_ignore_ascii_case("jp") {
        Some("ja")
    } else if primary.eq_ignore_ascii_case("en") {
        Some("en")
    } else {
        None
    }
}

fn language_from_locale_env(mut read: impl FnMut(&str) -> Option<String>) -> Option<&'static str> {
    ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"]
        .into_iter()
        .filter_map(|key| read(key))
        .find_map(|value| value.split(':').find_map(map_locale_tag_to_language))
}

#[cfg(windows)]
fn windows_language() -> Option<&'static str> {
    fn read_language(read_name: impl FnOnce(*mut u16, i32) -> i32) -> Option<&'static str> {
        // LOCALE_NAME_MAX_LENGTH includes the terminating null.
        let mut name = [0u16; 85];
        let len = read_name(name.as_mut_ptr(), name.len() as i32);
        let name = name.get(..usize::try_from(len).ok()?.checked_sub(1)?)?;
        map_locale_tag_to_language(&String::from_utf16(name).ok()?)
    }

    // A LANGID is the LCID's low word; a zero high word selects the default sort.
    const LOCALE_ALLOW_NEUTRAL_NAMES: u32 = 0x0800_0000;
    read_language(|name, len| unsafe {
        LCIDToLocaleName(
            GetUserDefaultUILanguage().into(),
            name,
            len,
            LOCALE_ALLOW_NEUTRAL_NAMES,
        )
    })
    .or_else(|| read_language(|name, len| unsafe { GetUserDefaultLocaleName(name, len) }))
}

#[cfg(any(target_os = "macos", test))]
fn first_apple_language(raw: &str) -> Option<&str> {
    let raw = raw.trim_start();
    let first = if let Some(list) = raw.strip_prefix('(') {
        let item = list.trim_start();
        if let Some(quoted) = item.strip_prefix('"') {
            quoted.split_once('"')?.0
        } else {
            item.split(|c: char| c.is_whitespace() || matches!(c, ',' | ')'))
                .next()?
        }
    } else {
        // Also accept XML plist output, without scanning beyond the first array item.
        let (_, array) = raw.split_once("<array>")?;
        array
            .trim_start()
            .strip_prefix("<string>")?
            .split_once("</string>")?
            .0
    };
    let first = first.trim();
    (!first.is_empty()).then_some(first)
}

#[cfg(target_os = "macos")]
fn macos_language() -> Option<&'static str> {
    fn read_default(key: &str) -> Option<String> {
        let out = std::process::Command::new("/usr/bin/defaults")
            .args(["read", "-g", key])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        String::from_utf8(out.stdout).ok()
    }

    read_default("AppleLanguages")
        .as_deref()
        .and_then(first_apple_language)
        .and_then(map_locale_tag_to_language)
        .or_else(|| {
            let locale = read_default("AppleLocale")?;
            map_locale_tag_to_language(locale.trim().trim_matches('"'))
        })
}

pub fn detect_system_language() -> &'static str {
    static SYSTEM_LANGUAGE: OnceLock<&'static str> = OnceLock::new();
    SYSTEM_LANGUAGE.get_or_init(|| {
        #[cfg(windows)]
        if let Some(language) = windows_language() {
            return language;
        }
        #[cfg(target_os = "macos")]
        if let Some(language) = macos_language() {
            return language;
        }
        language_from_locale_env(|key| env::var(key).ok()).unwrap_or("en")
    })
}

pub fn normalize_language_with_fallback(
    raw: Option<&str>,
    _legacy_i18n_mod: Option<bool>,
    fallback_lang: &str,
) -> String {
    let preference = normalize_language_preference(raw);
    if preference == "auto" {
        map_locale_tag_to_language(fallback_lang).unwrap_or("en").to_string()
    } else {
        preference
    }
}

pub fn normalize_language(raw: Option<&str>, _legacy_i18n_mod: Option<bool>) -> String {
    normalize_language_with_fallback(raw, None, detect_system_language())
}

pub fn normalize_language_preference(raw: Option<&str>) -> String {
    let value = raw.map(str::trim).unwrap_or("");
    if value.eq_ignore_ascii_case("auto") {
        "auto".to_string()
    } else {
        map_locale_tag_to_language(value)
            .unwrap_or("auto")
            .to_string()
    }
}

pub fn normalize_app_language(raw: Option<&str>) -> String {
    let value = raw.map(str::trim).unwrap_or("");
    if value.eq_ignore_ascii_case("off") {
        return "off".to_string();
    }
    match map_locale_tag_to_language(value) {
        Some(lang @ ("zh-CN" | "zh-HK" | "ja")) => lang.to_string(),
        _ => "off".to_string(),
    }
}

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
    pub quota: bool,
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
            i18n: false,
            metrics: true,
            quota: true,
            ssh_remote: false,
            deadlock_healer: true,
            zoom_shortcuts: true,
            cdp_auto_relaunch: false,
            custom_css: true,
            custom_js: true,
        }
    }
}

pub const DEFAULT_DAILY_BUDGET_WEIGHTS: [f64; 7] = [14.0, 14.0, 14.0, 14.0, 14.0, 15.0, 15.0];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaDailyBudgetConfig {
    pub enabled: bool,
    pub mode: String,
    pub weights: [f64; 7],
}

impl Default for QuotaDailyBudgetConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: "even".to_string(),
            weights: DEFAULT_DAILY_BUDGET_WEIGHTS,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaConfig {
    pub reset_time_format: String,
    pub daily_budget: QuotaDailyBudgetConfig,
}

impl Default for QuotaConfig {
    fn default() -> Self {
        Self {
            reset_time_format: "countdown".to_string(),
            daily_budget: QuotaDailyBudgetConfig::default(),
        }
    }
}

pub fn normalize_quota_reset_time_format(raw: Option<&str>) -> String {
    match raw.map(|s| s.trim()) {
        Some("timestamp") => "timestamp".to_string(),
        _ => "countdown".to_string(),
    }
}

pub fn sanitize_daily_weights(raw: &[f64]) -> [f64; 7] {
    if raw.len() != 7 {
        return DEFAULT_DAILY_BUDGET_WEIGHTS;
    }
    let mut out = [0.0f64; 7];
    let mut sum = 0.0f64;
    for (i, &v) in raw.iter().enumerate() {
        let clean = if v.is_finite() {
            (v.clamp(0.0, 100.0) * 10.0).round() / 10.0
        } else {
            0.0
        };
        out[i] = clean;
        sum += clean;
    }
    if sum <= 0.0 {
        DEFAULT_DAILY_BUDGET_WEIGHTS
    } else {
        out
    }
}

pub fn parse_quota_config(val: Option<&Value>) -> QuotaConfig {
    let mut cfg = QuotaConfig::default();
    let Some(obj) = val.and_then(|v| v.as_object()) else {
        return cfg;
    };
    if let Some(fmt) = obj.get("resetTimeFormat").and_then(|v| v.as_str()) {
        cfg.reset_time_format = normalize_quota_reset_time_format(Some(fmt));
    }
    if let Some(db) = obj.get("dailyBudget").and_then(|v| v.as_object()) {
        if let Some(b) = db.get("enabled").and_then(|v| v.as_bool()) {
            cfg.daily_budget.enabled = b;
        }
        if let Some(m) = db.get("mode").and_then(|v| v.as_str()) {
            cfg.daily_budget.mode = if m == "custom" {
                "custom".to_string()
            } else {
                "even".to_string()
            };
        }
        if let Some(arr) = db.get("weights").and_then(|v| v.as_array()) {
            let nums: Vec<f64> = arr.iter().filter_map(|v| v.as_f64()).collect();
            if nums.len() == 7 {
                cfg.daily_budget.weights = sanitize_daily_weights(&nums);
            }
        }
    }
    cfg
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
    pub language: String,
    pub language_preference: String,
    pub app_language: String,
    pub channel: String,
    pub telemetry_cache_mode: String,
    pub telemetry_position: String,
    pub manual_context_limit: u64,
    pub fallback_context_limit: u64,
    pub modules: ModulesConfig,
    pub typography: TypographyConfig,
    pub quota: QuotaConfig,
    pub ssh_hosts: Vec<String>,
    pub allowed_origins: Vec<String>,
    pub endpoints: Vec<ChannelEndpoint>,
}

impl Default for ActiveConfig {
    fn default() -> Self {
        let language = detect_system_language();
        Self {
            enabled: true,
            language: language.to_string(),
            language_preference: "auto".to_string(),
            app_language: "off".to_string(),
            channel: "auto".to_string(),
            telemetry_cache_mode: "session".to_string(),
            telemetry_position: "bottom".to_string(),
            manual_context_limit: 0,
            fallback_context_limit: 256_000,
            modules: ModulesConfig {
                i18n: false,
                ..ModulesConfig::default()
            },
            typography: TypographyConfig::default(),
            quota: QuotaConfig::default(),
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

fn apply_override_map_to_dict_and_skips(
    source: &Map<String, Value>,
    dict: &mut BTreeMap<String, String>,
    skips: &mut BTreeSet<String>,
) {
    let reserved = ["exact", "zh-CN", "zh-HK", "ja", "en", "hud", "_hud"];
    for (k, v) in source {
        if k.starts_with('_') || reserved.contains(&k.as_str()) {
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

fn load_i18n_dictionary_and_skips_for_locale(
    base_val: &Value,
    override_val: Option<&Value>,
    locale: &str,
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
            // 1. Legacy flat / `exact` overrides apply to non-English host locales
            if locale != "en" {
                let flat_src = obj
                    .get("exact")
                    .and_then(|v| v.as_object())
                    .unwrap_or(obj);
                apply_override_map_to_dict_and_skips(flat_src, &mut dict, &mut skips);
            }
            // 2. Per-locale nested overrides (`{"zh-HK": {...}, "ja": {...}}`) take highest precedence
            if let Some(loc_obj) = obj.get(locale).and_then(|v| v.as_object()) {
                let loc_src = loc_obj
                    .get("exact")
                    .and_then(|v| v.as_object())
                    .unwrap_or(loc_obj);
                apply_override_map_to_dict_and_skips(loc_src, &mut dict, &mut skips);
            }
        }
    }

    (dict, skips)
}

#[cfg(test)]
fn load_i18n_dictionary_and_skips(
    base_val: &Value,
    override_val: Option<&Value>,
) -> (BTreeMap<String, String>, BTreeSet<String>) {
    load_i18n_dictionary_and_skips_for_locale(base_val, override_val, "zh-CN")
}

fn merge_hud_string_map(target: &mut BTreeMap<String, String>, val: &Value) {
    if let Some(obj) = val.as_object() {
        for (k, v) in obj {
            if k.starts_with('_') {
                continue;
            }
            if let Some(s) = v.as_str() {
                if !s.is_empty() {
                    target.insert(k.clone(), s.to_string());
                }
            }
        }
    }
}

fn load_hud_i18n_dictionary(
    core_dir: &Path,
    user_dir: &Path,
    locale: &str,
    safe_mode: bool,
    user_app_override: Option<&Value>,
) -> BTreeMap<String, String> {
    let hud_dir = core_dir.join("locales").join("hud");
    let mut out = BTreeMap::new();
    // Base fallback is always `en.json` so no key can ever be missing
    merge_hud_string_map(&mut out, &read_json_safe(&hud_dir.join("en.json")));
    if locale != "en" {
        merge_hud_string_map(
            &mut out,
            &read_json_safe(&hud_dir.join(format!("{}.json", locale))),
        );
    }
    if !safe_mode {
        let user_hud_ov = read_json_safe(&user_dir.join("hud-i18n.override.json"));
        merge_hud_string_map(&mut out, &user_hud_ov);
        if let Some(loc_sub) = user_hud_ov.get(locale) {
            merge_hud_string_map(&mut out, loc_sub);
        }
        for hud_key in ["_hud", "hud"] {
            if let Some(hud_sub) = user_app_override.and_then(|value| value.get(hud_key)) {
                merge_hud_string_map(&mut out, hud_sub);
                if let Some(loc_sub) = hud_sub.get(locale) {
                    merge_hud_string_map(&mut out, loc_sub);
                }
            }
        }
    }
    out
}

pub struct BundleController {
    root_dir: PathBuf,
    core_dir: PathBuf,
    styles_dir: PathBuf,
    runtime_dir: PathBuf,
    user_dir: PathBuf,
    cli: CliArgs,
    cached_sig: String,
    last_valid_user_cfg: Option<Value>,
    pub last_applied_seq: u64,
    pub cached_inject_script: String,
    pub cached_patch_version: String,
    pub cached_base_css: String,
    pub cached_i18n_dict_json: String,
    pub cached_i18n_skip_json: String,
    pub cached_hud_i18n_map: BTreeMap<String, String>,
    pub cached_hud_i18n_json: String,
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
            last_valid_user_cfg: None,
            last_applied_seq: 0,
            cached_inject_script: String::new(),
            cached_patch_version: String::new(),
            cached_base_css: String::new(),
            cached_i18n_dict_json: "{}".to_string(),
            cached_i18n_skip_json: "[]".to_string(),
            cached_hud_i18n_map: BTreeMap::new(),
            cached_hud_i18n_json: "{}".to_string(),
            active_config: ActiveConfig::default(),
        }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub fn user_dir(&self) -> &Path {
        &self.user_dir
    }

    pub fn apply_user_config_patch(&mut self, raw_patch: &str) -> Result<u64, String> {
        let patch_val: Value =
            serde_json::from_str(raw_patch).map_err(|e| format!("invalid config patch JSON: {}", e))?;
        let Some(patch_obj) = patch_val.as_object() else {
            return Err("config patch must be a JSON object".to_string());
        };
        let patch_seq = patch_obj.get("_seq").and_then(|v| v.as_u64()).unwrap_or(0);

        let _ = fs::create_dir_all(&self.user_dir);
        let cfg_path = self.user_dir.join("config.json");
        let mut cur_val = match read_json_object_resilient(&cfg_path) {
            Ok(v) => v,
            Err(err) => {
                if let Some(ref fallback) = self.last_valid_user_cfg {
                    fallback.clone()
                } else {
                    return Err(format!("refusing to overwrite unreadable config.json: {}", err));
                }
            }
        };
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

        let had_legacy_i18n = cur_obj
            .get("modules")
            .and_then(Value::as_object)
            .is_some_and(|m| m.contains_key("i18n"));

        if let Some(raw) = patch_obj.get("language").and_then(Value::as_str) {
            cur_obj.insert(
                "language".to_string(),
                Value::String(normalize_language_preference(Some(raw))),
            );
        } else if cur_obj.contains_key("language") {
            let preference =
                normalize_language_preference(cur_obj.get("language").and_then(Value::as_str));
            cur_obj.insert("language".to_string(), Value::String(preference));
        }

        if let Some(raw) = patch_obj.get("appLanguage").and_then(Value::as_str) {
            cur_obj.insert(
                "appLanguage".to_string(),
                Value::String(normalize_app_language(Some(raw))),
            );
        } else if cur_obj.contains_key("appLanguage") || had_legacy_i18n {
            let app_language =
                normalize_app_language(cur_obj.get("appLanguage").and_then(Value::as_str));
            cur_obj.insert("appLanguage".to_string(), Value::String(app_language));
        }
        if patch_obj.get("modules").and_then(|v| v.as_object()).is_some() {
            let entry = cur_obj
                .entry("modules".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if !entry.is_object() {
                *entry = Value::Object(Map::new());
            }
            let mods_obj = entry.as_object_mut().unwrap();
            mods_obj.remove("i18n");
            if let Some(mods_patch) = patch_obj.get("modules").and_then(|v| v.as_object()) {
                let allowed = [
                    "metrics",
                    "quota",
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
            }
            mods_obj.remove("i18n");
            // Enforce dropped legacy modules off
            mods_obj.insert("theme".to_string(), Value::Bool(false));
            mods_obj.insert("cdpAutoRelaunch".to_string(), Value::Bool(false));
        } else if let Some(mods) = cur_obj.get_mut("modules").and_then(Value::as_object_mut) {
            mods.remove("i18n");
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
        if let Some(quota) = cur_obj.get_mut("quota").and_then(Value::as_object_mut) {
            quota.remove("trackAccountUsage");
        }
        if let Some(quota_patch) = patch_obj.get("quota").and_then(Value::as_object).filter(|p| {
            p.contains_key("resetTimeFormat") || p.contains_key("dailyBudget")
        }) {
            let mut merged = parse_quota_config(cur_obj.get("quota"));
            if let Some(fmt) = quota_patch.get("resetTimeFormat").and_then(|v| v.as_str()) {
                merged.reset_time_format = normalize_quota_reset_time_format(Some(fmt));
            }
            if let Some(db_patch) = quota_patch.get("dailyBudget").and_then(|v| v.as_object()) {
                if let Some(b) = db_patch.get("enabled").and_then(|v| v.as_bool()) {
                    merged.daily_budget.enabled = b;
                }
                if let Some(m) = db_patch.get("mode").and_then(|v| v.as_str()) {
                    merged.daily_budget.mode = if m == "custom" {
                        "custom".to_string()
                    } else {
                        "even".to_string()
                    };
                }
                if let Some(arr) = db_patch.get("weights").and_then(|v| v.as_array()) {
                    let nums: Vec<f64> = arr.iter().filter_map(|v| v.as_f64()).collect();
                    if nums.len() == 7 {
                        merged.daily_budget.weights = sanitize_daily_weights(&nums);
                    }
                }
            }
            cur_obj.insert("quota".to_string(), json!(merged));
        }

        let serialized = serde_json::to_string_pretty(&cur_val)
            .map_err(|e| format!("serialize config error: {}", e))?
            + "\n";
        write_file_atomic_with_backup(&cfg_path, serialized.as_bytes())?;
        self.last_valid_user_cfg = Some(cur_val);
        if patch_seq > self.last_applied_seq {
            self.last_applied_seq = patch_seq;
        }
        // Always invalidate cached file signature so same-tick / same-size updates
        // immediately rebuild `cached_inject_script` and `Page.addScriptToEvaluateOnNewDocument`.
        self.cached_sig.clear();
        Ok(self.last_applied_seq)
    }

    pub fn rebuild_if_needed(&mut self) -> bool {
        let style_files = list_sorted_files(&self.styles_dir, ".css");
        let runtime_files = list_sorted_files(&self.runtime_dir, ".js");
        let hud_locale_files = list_sorted_files(&self.core_dir.join("locales").join("hud"), ".json");
        let mut core_files = Vec::new();
        core_files.extend(style_files.iter().cloned());
        core_files.extend(hud_locale_files.iter().cloned());
        core_files.extend(runtime_files.iter().cloned());

        let user_files = if self.cli.safe_mode {
            Vec::new()
        } else {
            vec![
                self.user_dir.join("config.json"),
                self.user_dir.join("custom.css"),
                self.user_dir.join("i18n.override.json"),
                self.user_dir.join("hud-i18n.override.json"),
                self.user_dir.join("custom.js"),
            ]
        };

        let core_sig: Vec<String> = core_files.iter().map(|p| get_file_mtime_sig(p)).collect();
        let user_sig: Vec<String> = user_files.iter().map(|p| get_file_mtime_sig(p)).collect();
        let base_sig = format!(
            "{}|{}|safe:{}|cli:{}",
            core_sig.join("|"),
            user_sig.join("|"),
            self.cli.safe_mode,
            self.cli.cli_channel.as_deref().unwrap_or("")
        );

        let compute_app_sig = |app_lang: &str| -> String {
            if app_lang == "off" {
                return String::new();
            }
            let app_path = self
                .core_dir
                .join("locales")
                .join("app")
                .join(format!("{}.json", app_lang));
            let mut value = get_file_mtime_sig(&app_path);
            if app_lang == "zh-CN" {
                value.push('|');
                value.push_str(&get_file_mtime_sig(&self.core_dir.join("i18n.json")));
            }
            value
        };

        // Stage 1 pre-check: avoid opening/parsing user/config.json on idle 1s ticks,
        // and never touch `core/locales/app/` when `appLanguage` is `"off"`.
        if !self.cached_inject_script.is_empty() && !self.cached_sig.is_empty() {
            let active_app = self.active_config.app_language.as_str();
            let precheck_sig = format!(
                "{}|app:{}|{}",
                base_sig,
                active_app,
                compute_app_sig(active_app)
            );
            if precheck_sig == self.cached_sig {
                return false;
            }
        }

        let user_cfg = if self.cli.safe_mode {
            Value::Object(Map::new())
        } else {
            let cfg_path = self.user_dir.join("config.json");
            match read_json_object_resilient(&cfg_path) {
                Ok(val) => {
                    self.last_valid_user_cfg = Some(val.clone());
                    val
                }
                Err(err) => {
                    eprintln!("[Sidecar] Transient config read error (keeping active config): {}", err);
                    if !self.cached_inject_script.is_empty() {
                        return false;
                    }
                    self.last_valid_user_cfg
                        .clone()
                        .unwrap_or_else(|| Value::Object(Map::new()))
                }
            }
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
        let language_preference = normalize_language_preference(
            user_cfg.get("language").and_then(Value::as_str),
        );
        let language = normalize_language(Some(&language_preference), None);
        let app_language = normalize_app_language(
            user_cfg.get("appLanguage").and_then(Value::as_str),
        );

        let app_locale_path = self
            .core_dir
            .join("locales")
            .join("app")
            .join(format!("{}.json", app_language));
        let legacy_app_i18n_path = self.core_dir.join("i18n.json");
        let has_app_locale_file = app_language != "off"
            && (app_locale_path.is_file()
                || (app_language == "zh-CN" && legacy_app_i18n_path.is_file()));
        let has_i18n_files = has_app_locale_file
            && self.runtime_dir.join("60-i18n-engine.js").is_file();
        let sig = format!(
            "{}|app:{}|{}",
            base_sig,
            app_language,
            compute_app_sig(&app_language)
        );
        let has_metrics_files = self.runtime_dir.join("50-telemetry-ui.js").is_file();
        let has_guards_file = self.runtime_dir.join("10-guards.js").is_file();

        let modules = ModulesConfig {
            // Codex skinning & auto host-killing are intentionally dropped in Rust Sidecar
            theme: false,
            i18n: has_i18n_files,
            metrics: has_metrics_files && bool_mod("metrics", true),
            quota: has_metrics_files && bool_mod("quota", true),
            ssh_remote: has_metrics_files && bool_mod("sshRemote", false),
            deadlock_healer: has_guards_file && bool_mod("deadlockHealer", true),
            zoom_shortcuts: has_guards_file && bool_mod("zoomShortcuts", true),
            cdp_auto_relaunch: false,
            custom_css: bool_mod("customCss", true),
            custom_js: bool_mod("customJs", true),
        };

        if sig == self.cached_sig && !self.cached_inject_script.is_empty() {
            return false;
        }
        let typography = if self.cli.safe_mode {
            TypographyConfig::default()
        } else {
            parse_typography_config(user_cfg.get("typography"))
        };

        let quota = if self.cli.safe_mode {
            QuotaConfig::default()
        } else {
            parse_quota_config(user_cfg.get("quota"))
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

        let user_app_override = if !self.cli.safe_mode {
            Some(read_json_safe(&self.user_dir.join("i18n.override.json")))
        } else {
            None
        };
        let (merged_dict, skipped_keys) = if modules.i18n {
            let base_val = if app_locale_path.is_file() {
                read_json_safe(&app_locale_path)
            } else if app_language == "zh-CN" && legacy_app_i18n_path.is_file() {
                read_json_safe(&legacy_app_i18n_path)
            } else {
                Value::Object(Map::new())
            };
            load_i18n_dictionary_and_skips_for_locale(
                &base_val,
                user_app_override.as_ref(),
                &app_language,
            )
        } else {
            (BTreeMap::new(), BTreeSet::new())
        };
        let skip_vec: Vec<String> = skipped_keys.into_iter().collect();

        let hud_dict = load_hud_i18n_dictionary(
            &self.core_dir,
            &self.user_dir,
            &language,
            self.cli.safe_mode,
            user_app_override.as_ref(),
        );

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
        let hud_json = serde_json::to_string(&hud_dict).unwrap_or_else(|_| "{}".to_string());
        let meta_json = serde_json::to_string(&json!({
            "language": language,
            "languagePreference": language_preference,
            "appLanguage": app_language,
            "telemetryCacheMode": telemetry_cache_mode,
            "telemetryPosition": telemetry_position,
            "modules": modules,
            "typography": typography,
            "quota": quota,
            "themeVars": theme_vars,
            "selectors": selectors,
        }))
        .unwrap_or_default();

        let mut hasher = Sha256::new();
        hasher.update(enabled.to_string().as_bytes());
        hasher.update(language.as_bytes());
        hasher.update(language_preference.as_bytes());
        hasher.update(app_language.as_bytes());
        hasher.update(runtime_template.as_bytes());
        hasher.update(base_css.as_bytes());
        hasher.update(custom_css.as_bytes());
        hasher.update(dict_json.as_bytes());
        hasher.update(skip_json.as_bytes());
        hasher.update(hud_json.as_bytes());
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
            "language": language,
            "languagePreference": language_preference,
            "appLanguage": app_language,
            "preset": "codex-pure-white",
            "telemetryCacheMode": telemetry_cache_mode,
            "telemetryPosition": telemetry_position,
            "cssText": base_css,
            "customCss": custom_css,
            "themeVars": theme_vars,
            "hudI18n": hud_dict,
            "modules": modules,
            "typography": typography,
            "quota": quota,
            "selectors": selectors,
            "userConfig": {
                "enabled": enabled,
                "language": language_preference,
                "appLanguage": app_language,
                "channel": channel,
                "telemetryCacheMode": telemetry_cache_mode,
                "telemetryPosition": telemetry_position,
                "contextLimit": context_limit_val,
                "modules": modules,
                "typography": typography,
                "quota": quota,
                "sshHosts": ssh_hosts,
                "themeVars": theme_vars,
            },
            "customJs": custom_js,
        });

        let mut boot_payload = boot_payload;
        if modules.i18n {
            boot_payload["i18nDict"] = json!(merged_dict);
            boot_payload["i18nSkip"] = json!(skip_vec);
        }
        let boot_json = serde_json::to_string(&boot_payload).unwrap_or_else(|_| "{}".to_string());
        let replacement = format!("}})({});", boot_json);
        let inject_script = runtime_template.replacen("})(__AG_BOOT_PAYLOAD__);", &replacement, 1);

        self.active_config = ActiveConfig {
            enabled,
            language,
            language_preference,
            app_language,
            channel,
            telemetry_cache_mode,
            telemetry_position,
            manual_context_limit,
            fallback_context_limit,
            modules,
            typography,
            quota,
            ssh_hosts,
            allowed_origins,
            endpoints,
        };
        self.cached_patch_version = patch_version;
        self.cached_inject_script = inject_script;
        self.cached_base_css = base_css;
        self.cached_i18n_dict_json = dict_json;
        self.cached_i18n_skip_json = skip_json;
        self.cached_hud_i18n_map = hud_dict;
        self.cached_hud_i18n_json = hud_json;
        self.cached_sig = sig;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_map_locale_tag_to_language() {
        for (tag, expected) in [
            (" ZH_hk.UTF-8@euro ", "zh-HK"),
            ("zh-tw", "zh-HK"),
            ("zh-mo", "zh-HK"),
            ("zh-Hant", "zh-HK"),
            ("zh-Hant-TW", "zh-HK"),
            ("zh-hant-hk", "zh-HK"),
            ("zh-HK-x-test", "zh-HK"),
            ("zh-TW-x-test", "zh-HK"),
            ("zh-MO-x-test", "zh-HK"),
            ("zh-cn", "zh-CN"),
            ("zh-sg", "zh-CN"),
            ("zh-hans", "zh-CN"),
            ("zh", "zh-CN"),
            ("zh-Hans-CN", "zh-CN"),
            ("zh-CN-x-test", "zh-CN"),
            ("zh-SG-x-test", "zh-CN"),
            ("ja", "ja"),
            ("ja_JP@calendar", "ja"),
            ("jp", "ja"),
            ("en", "en"),
            ("EN_GB.UTF-8", "en"),
        ] {
            assert_eq!(map_locale_tag_to_language(tag), Some(expected), "{tag:?}");
        }
        for tag in ["fr-FR", "ko-KR", "de-DE", "C.UTF-8", "POSIX", "", " ", "jafoo", "enough"] {
            assert_eq!(map_locale_tag_to_language(tag), None, "{tag:?}");
        }
    }

    #[test]
    fn test_normalize_language_with_fallback() {
        for (raw, expected) in [
            ("zh_cn", "zh-CN"),
            ("zh", "zh-CN"),
            ("zh-hans", "zh-CN"),
            ("zh_hk", "zh-HK"),
            ("zh_tw", "zh-HK"),
            ("zh-hant", "zh-HK"),
            (" JA ", "ja"),
            ("ja_jp", "ja"),
            ("jp", "ja"),
            ("en-US", "en"),
            ("en_gb", "en"),
        ] {
            assert_eq!(normalize_language_with_fallback(Some(raw), Some(false), "en"), expected);
            assert_eq!(normalize_language_preference(Some(raw)), expected);
        }
        // Legacy modules.i18n=false must never override auto HUD language detection
        for raw in [Some("auto"), Some(" AuTo "), Some(""), Some("fr-FR"), None] {
            assert_eq!(normalize_language_preference(raw), "auto");
            assert_eq!(normalize_language_with_fallback(raw, None, "zh_Hant_HK"), "zh-HK");
            assert_eq!(normalize_language_with_fallback(raw, Some(true), "ja-JP"), "ja");
            assert_eq!(normalize_language_with_fallback(raw, Some(false), "ja-JP"), "ja");
            assert_eq!(normalize_language_with_fallback(raw, None, "fr-FR"), "en");
        }
        // Host appLanguage only enables zh-CN / zh-HK / ja; everything else (including en/auto) normalizes to off
        for (raw, expected) in [
            (Some("zh_cn"), "zh-CN"),
            (Some("zh-tw"), "zh-HK"),
            (Some("ja_JP"), "ja"),
            (Some("off"), "off"),
            (Some("en"), "off"),
            (Some("auto"), "off"),
            (Some("fr-FR"), "off"),
            (None, "off"),
        ] {
            assert_eq!(normalize_app_language(raw), expected, "{raw:?}");
        }
    }

    #[test]
    fn test_locale_environment_priority() {
        let detect = |values: &[(&str, &str)]| {
            language_from_locale_env(|key| {
                values.iter().find(|(name, _)| *name == key).map(|(_, value)| value.to_string())
            })
        };
        let values = [
            ("LC_ALL", "ja_JP.UTF-8"),
            ("LC_MESSAGES", "zh_TW.UTF-8"),
            ("LANG", "en_US.UTF-8"),
            ("LANGUAGE", "C:POSIX:fr:zh_CN:ja"),
        ];
        assert_eq!(detect(&values), Some("ja"));
        assert_eq!(detect(&values[1..]), Some("zh-HK"));
        assert_eq!(detect(&values[2..]), Some("en"));
        assert_eq!(detect(&values[3..]), Some("zh-CN"));
        assert_eq!(detect(&[("LC_ALL", "C.UTF-8"), ("LANG", "POSIX")]), None);
    }

    #[test]
    fn test_first_apple_language() {
        assert_eq!(first_apple_language("(\n    \"zh-Hant-HK\",\n    \"en-US\"\n)\n"), Some("zh-Hant-HK"));
        assert_eq!(first_apple_language("(ja_JP, en_US)"), Some("ja_JP"));
        assert_eq!(
            first_apple_language("<?xml version=\"1.0\"?><plist version=\"1.0\"><array>\n<string>zh-Hans-CN</string><string>en</string></array></plist>"),
            Some("zh-Hans-CN")
        );
        assert_eq!(first_apple_language("(\"fr-FR\", \"ja-JP\")"), Some("fr-FR"));
        for raw in ["", "()", "(\"\", en)", "(\"en", "<array><string/><string>ja</string></array>"] {
            assert_eq!(first_apple_language(raw), None, "{raw:?}");
        }
    }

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

    #[test]
    fn test_quota_config_patch_seq_and_backup_recovery() {
        let tmp_root = env::temp_dir().join(format!(
            "agy_hud_quota_cfg_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp_root);
        let _ = fs::create_dir_all(tmp_root.join("core").join("runtime"));
        let _ = fs::write(
            tmp_root.join("core").join("runtime").join("50-telemetry-ui.js"),
            "// metrics stub",
        );
        let _ = fs::write(
            tmp_root.join("core").join("runtime").join("90-tail.js"),
            "((b)=>{})(__AG_BOOT_PAYLOAD__);",
        );

        let mut ctrl = BundleController::new(tmp_root.clone(), CliArgs::default());
        let cfg_path = ctrl.user_dir().join("config.json");
        let bak_path = backup_path_for(&cfg_path);
        fs::create_dir_all(ctrl.user_dir()).unwrap();
        let quota = json!({
            "resetTimeFormat": "timestamp",
            "dailyBudget": {"enabled": true, "mode": "custom", "weights": [10,10,10,10,10,25,25]},
            "extraSetting": "keep"
        });
        let mut legacy = json!({"telemetryPosition": "bottom", "quota": quota});
        legacy["quota"]["trackAccountUsage"] = json!(true);
        fs::write(&cfg_path, legacy.to_string()).unwrap();
        let read_primary = || -> Value { serde_json::from_slice(&fs::read(&cfg_path).unwrap()).unwrap() };

        let seq1 = ctrl.apply_user_config_patch(r#"{"_seq":1,"telemetryPosition":"top-right"}"#).unwrap();
        assert_eq!(seq1, 1);
        assert_eq!(read_primary(), json!({"telemetryPosition": "top-right", "quota": quota}));
        assert_eq!(serde_json::from_slice::<Value>(&fs::read(&bak_path).unwrap()).unwrap(), legacy);

        // Recover the original legacy snapshot and clean it even for a legacy-only patch.
        fs::write(&cfg_path, b"{truncated").unwrap();
        let seq2 = ctrl.apply_user_config_patch(r#"{"_seq":2,"quota":{"trackAccountUsage":true}}"#).unwrap();
        assert_eq!(seq2, 2);
        let recovered = json!({"telemetryPosition": "bottom", "quota": quota});
        assert_eq!(read_primary(), recovered);

        let seq3 = ctrl.apply_user_config_patch(
            r#"{"_seq":3,"quota":{"resetTimeFormat":"countdown","dailyBudget":{"weights":[20,20,20,10,10,10,10]}}}"#,
        ).unwrap();
        assert_eq!(seq3, 3);
        assert!(ctrl.rebuild_if_needed());
        assert!(ctrl.active_config.modules.quota);
        assert_eq!(ctrl.active_config.quota.reset_time_format, "countdown");
        assert!(ctrl.active_config.quota.daily_budget.enabled);
        assert_eq!(ctrl.active_config.quota.daily_budget.mode, "custom");
        assert_eq!(ctrl.active_config.quota.daily_budget.weights, [20.0,20.0,20.0,10.0,10.0,10.0,10.0]);
        assert!(read_primary()["quota"].get("trackAccountUsage").is_none());

        fs::write(&cfg_path, b"{truncated").unwrap();
        assert_eq!(read_json_object_resilient(&cfg_path).unwrap(), recovered);

        let without_quota = json!({"modules": {"quota": false}});
        fs::write(&cfg_path, without_quota.to_string()).unwrap();
        let seq = ctrl.apply_user_config_patch(r#"{"_seq":2,"quota":{"trackAccountUsage":false}}"#).unwrap();
        assert_eq!(seq, 3);
        assert_eq!(read_primary(), without_quota);

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn test_multilang_config_and_per_locale_dictionaries() {
        let tmp_root = env::temp_dir().join(format!(
            "agy_hud_multilang_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp_root);
        let app_dir = tmp_root.join("core").join("locales").join("app");
        let hud_dir = tmp_root.join("core").join("locales").join("hud");
        let rt_dir = tmp_root.join("core").join("runtime");
        let _ = fs::create_dir_all(&app_dir);
        let _ = fs::create_dir_all(&hud_dir);
        let _ = fs::create_dir_all(&rt_dir);

        let _ = fs::write(
            rt_dir.join("60-i18n-engine.js"),
            "// i18n stub",
        );
        let _ = fs::write(
            rt_dir.join("90-tail.js"),
            "((b)=>{})(__AG_BOOT_PAYLOAD__);",
        );
        let _ = fs::write(
            app_dir.join("zh-CN.json"),
            r#"{"Settings":"设置","Worktree":null}"#,
        );
        let _ = fs::write(
            app_dir.join("zh-HK.json"),
            r#"{"Settings":"設定","Worktree":null}"#,
        );
        let _ = fs::write(
            app_dir.join("ja.json"),
            r#"{"Worktree":null}"#,
        );
        let _ = fs::write(
            hud_dir.join("en.json"),
            r#"{"status.ready":"Status: Ready","settings.title":"Status & Preferences"}"#,
        );
        let _ = fs::write(
            hud_dir.join("zh-HK.json"),
            r#"{"status.ready":"狀態：就緒"}"#,
        );

        let mut ctrl = BundleController::new(tmp_root.clone(), CliArgs::default());
        // Panel language switch alone keeps appLanguage="off" and omits i18nDict from boot payload
        ctrl.apply_user_config_patch(r#"{"language":"zh-CN"}"#)
            .expect("zh-CN panel patch should succeed");
        assert!(ctrl.rebuild_if_needed());
        assert_eq!(ctrl.active_config.language, "zh-CN");
        assert_eq!(ctrl.active_config.language_preference, "zh-CN");
        assert_eq!(ctrl.active_config.app_language, "off");
        assert!(!ctrl.active_config.modules.i18n);
        assert_eq!(ctrl.cached_i18n_dict_json, "{}");
        assert!(!ctrl.cached_inject_script.contains("\"i18nDict\""));
        // Idle rebuild hits stage-1 cache cleanly
        assert!(!ctrl.rebuild_if_needed());

        // Panel language = en, Host appLanguage = zh-HK: completely decoupled!
        ctrl.apply_user_config_patch(r#"{"language":"en","appLanguage":"zh-HK"}"#)
            .expect("decoupled en/zh-HK patch should succeed");
        assert!(ctrl.rebuild_if_needed());
        assert_eq!(ctrl.active_config.language, "en");
        assert_eq!(ctrl.active_config.language_preference, "en");
        assert_eq!(ctrl.active_config.app_language, "zh-HK");
        assert!(ctrl.active_config.modules.i18n);
        assert!(ctrl.cached_i18n_dict_json.contains("\"Settings\":\"設定\""));
        assert!(ctrl.cached_inject_script.contains("\"i18nDict\""));
        assert_eq!(
            ctrl.cached_hud_i18n_map.get("status.ready").map(String::as_str),
            Some("Status: Ready")
        );

        // Panel language = zh-HK, Host appLanguage = off: merges zh-HK HUD dict over en fallback, drops app dict
        ctrl.apply_user_config_patch(r#"{"language":"zh-HK","appLanguage":"off"}"#)
            .expect("zh-HK/off patch should succeed");
        assert!(ctrl.rebuild_if_needed());
        assert_eq!(ctrl.active_config.language, "zh-HK");
        assert_eq!(ctrl.active_config.app_language, "off");
        assert!(!ctrl.active_config.modules.i18n);
        assert_eq!(ctrl.cached_i18n_dict_json, "{}");
        assert!(!ctrl.cached_inject_script.contains("\"i18nDict\""));
        assert_eq!(
            ctrl.cached_hud_i18n_map.get("status.ready").map(String::as_str),
            Some("狀態：就緒")
        );
        assert_eq!(
            ctrl.cached_hud_i18n_map.get("settings.title").map(String::as_str),
            Some("Status & Preferences")
        );

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn test_auto_language_config_round_trip() {
        let tmp_root = env::temp_dir().join(format!("agy_hud_auto_lang_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_root);
        let runtime_dir = tmp_root.join("core/runtime");
        let app_dir = tmp_root.join("core/locales/app");
        fs::create_dir_all(&runtime_dir).unwrap();
        fs::create_dir_all(&app_dir).unwrap();
        fs::write(runtime_dir.join("60-i18n-engine.js"), "// i18n stub").unwrap();
        fs::write(runtime_dir.join("90-tail.js"), "((b)=>{})(__AG_BOOT_PAYLOAD__);").unwrap();
        for language in ["zh-CN", "zh-HK", "ja"] {
            fs::write(app_dir.join(format!("{language}.json")), "{}").unwrap();
        }
        let mut ctrl = BundleController::new(tmp_root.clone(), CliArgs::default());
        let cfg_path = ctrl.user_dir().join("config.json");
        let system_language = detect_system_language();
        assert!(ctrl.rebuild_if_needed());
        assert_eq!(ctrl.active_config.language, system_language);
        assert_eq!(ctrl.active_config.language_preference, "auto");
        assert_eq!(ctrl.active_config.app_language, "off");
        assert!(!ctrl.active_config.modules.i18n);

        // Legacy upgrade config with modules.i18n=true & language=auto MUST keep panel auto and default host appLanguage=off
        fs::create_dir_all(ctrl.user_dir()).unwrap();
        fs::write(&cfg_path, r#"{"language":"auto","modules":{"i18n":true}}"#).unwrap();
        let mut ctrl = BundleController::new(tmp_root.clone(), CliArgs::default());
        assert!(ctrl.rebuild_if_needed());
        assert_eq!(ctrl.active_config.language, system_language);
        assert_eq!(ctrl.active_config.language_preference, "auto");
        assert_eq!(ctrl.active_config.app_language, "off");
        assert!(!ctrl.active_config.modules.i18n);

        // Legacy modules.i18n=false must also be ignored
        fs::write(&cfg_path, r#"{"language":"auto","modules":{"i18n":false}}"#).unwrap();
        let mut ctrl = BundleController::new(tmp_root.clone(), CliArgs::default());
        assert!(ctrl.rebuild_if_needed());
        assert_eq!(ctrl.active_config.language, system_language);
        assert_eq!(ctrl.active_config.app_language, "off");
        assert!(!ctrl.active_config.modules.i18n);

        for (patch, stored_lang, active_lang, stored_app, i18n) in [
            (r#"{"language":" AuTo "}"#, "auto", system_language, "off", false),
            (r#"{"language":"ja","modules":{"i18n":true}}"#, "ja", "ja", "off", false),
            (r#"{"appLanguage":"zh-HK"}"#, "ja", "ja", "zh-HK", true),
            (r#"{"language":"en"}"#, "en", "en", "zh-HK", true),
            (r#"{"appLanguage":"off"}"#, "en", "en", "off", false),
            (r#"{"language":"auto","appLanguage":"ja"}"#, "auto", system_language, "ja", true),
            (r#"{"appLanguage":"en"}"#, "auto", system_language, "off", false),
        ] {
            ctrl.apply_user_config_patch(patch).unwrap();
            let saved = read_json_safe(&cfg_path);
            assert_eq!(saved["language"], stored_lang, "{patch}");
            assert_eq!(saved["appLanguage"], stored_app, "{patch}");
            assert!(saved["modules"].get("i18n").is_none(), "persisted modules.i18n must be stripped: {patch}");
            assert!(ctrl.rebuild_if_needed());
            assert_eq!(ctrl.active_config.language, active_lang, "{patch}");
            assert_eq!(ctrl.active_config.language_preference, stored_lang, "{patch}");
            assert_eq!(ctrl.active_config.app_language, stored_app, "{patch}");
            assert_eq!(ctrl.active_config.modules.i18n, i18n, "{patch}");
        }
        fs::remove_dir_all(&tmp_root).unwrap();
    }
}
