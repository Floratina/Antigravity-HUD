//! Antigravity Local Hub / Language Server Quota Discovery, Normalization & Background Worker
//!
//! Reads official quota summaries (`GetUserStatus` + `RetrieveUserQuotaSummary`) over
//! strict loopback HTTP/1.1 with zero external HTTP/TLS crates and zero popup windows.
//! Dynamically discovers whatever quota pools and window combinations the active
//! subscription tier provides (Free / Trial / Pro / Ultra 5x / Ultra 20x / custom pools),
//! without hardcoding specific flagship model names.

use crate::config::home_dir;
use crate::quota_ledger::{
    AccountQuotaLedger, LocalCycleTotals, PoolMatchRule, WindowAccountAttribution,
};
use crate::sqlite_metrics::now_epoch_ms;
use chrono::DateTime;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

const QUOTA_POLL_INTERVAL_MS: u64 = 30_000;
const QUOTA_MIN_REFRESH_GAP_MS: u64 = 6_000;
const MAX_RPC_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct LsEndpoint {
    pub host_port: String,
    pub csrf_token: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountQuotaInfo {
    pub email_masked: String,
    pub tier_id: String,
    pub tier_name: String,
    pub tier_multiplier: String,
    pub tier_badge: String,
    pub ai_credits: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindowBucket {
    pub window_id: String,   // Stable identifier within pool (e.g. "weekly", "5h", or bucketId)
    pub window_kind: String, // "5h" | "daily" | "weekly" | "monthly" | "custom"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_label: Option<String>,
    pub period_days: Option<u32>,
    pub remaining_fraction: f64,
    pub remaining_pct: f64,
    pub remaining_int_pct: i64,
    pub used_pct: f64,
    pub reset_time: Option<String>,
    pub reset_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_usage: Option<WindowAccountAttribution>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPoolPayload {
    pub pool_key: String,   // "Gemini" | "Claude & GPT" | dynamically discovered pool key
    pub pool_label: String, // Display name
    pub is_available: bool,
    pub has_5h: bool,
    pub has_long: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_window: Option<QuotaWindowBucket>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub long_window: Option<QuotaWindowBucket>,
    pub windows: Vec<QuotaWindowBucket>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    #[serde(skip)]
    pub match_keywords: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPayload {
    pub available: bool,
    pub is_stale: bool,
    pub fetched_at_ms: u64,
    pub track_account_usage: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<AccountQuotaInfo>,
    pub pools: Vec<QuotaPoolPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug)]
pub enum QuotaWorkerCmd {
    RefreshNow,
    UpdateSettings {
        enabled: bool,
        track_account_usage: bool,
        conversations_dirs: Vec<PathBuf>,
    },
    Shutdown,
}

pub struct QuotaWorkerHandle {
    cmd_tx: Sender<QuotaWorkerCmd>,
}

impl QuotaWorkerHandle {
    pub fn request_refresh(&self) {
        let _ = self.cmd_tx.send(QuotaWorkerCmd::RefreshNow);
    }

    pub fn update_settings(
        &self,
        enabled: bool,
        track_account_usage: bool,
        conversations_dirs: Vec<PathBuf>,
    ) {
        let _ = self.cmd_tx.send(QuotaWorkerCmd::UpdateSettings {
            enabled,
            track_account_usage,
            conversations_dirs,
        });
    }

    #[allow(dead_code)]
    pub fn shutdown(&self) {
        let _ = self.cmd_tx.send(QuotaWorkerCmd::Shutdown);
    }
}

pub fn parse_iso_ms(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn mask_account_label(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if let Some(at_idx) = s.find('@') {
        if at_idx > 0 && at_idx < s.len() - 1 {
            let local: Vec<char> = s[..at_idx].chars().collect();
            let domain = &s[at_idx..];
            return match local.len() {
                0..=1 => format!("*{}", domain),
                2 => format!("{}*{}", local[0], domain),
                3..=4 => format!("{}***{}{}", local[0], local[local.len() - 1], domain),
                _ => format!(
                    "{}{}***{}{}{}",
                    local[0],
                    local[1],
                    local[local.len() - 2],
                    local[local.len() - 1],
                    domain
                ),
            };
        }
    }
    let chars: Vec<char> = s.chars().collect();
    match chars.len() {
        0..=1 => "*".to_string(),
        2 => format!("{}*", chars[0]),
        3..=4 => format!("{}***{}", chars[0], chars[chars.len() - 1]),
        _ => format!("{}{}***{}", chars[0], chars[1], chars[chars.len() - 1]),
    }
}

pub fn format_account_tier_info(user_status: &Value) -> AccountQuotaInfo {
    let email = user_status
        .get("email")
        .and_then(|v| v.as_str())
        .or_else(|| user_status.get("name").and_then(|v| v.as_str()))
        .unwrap_or("");
    let tier_id = user_status
        .pointer("/userTier/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let tier_name_raw = user_status
        .pointer("/userTier/name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let tier_name = if tier_name_raw.is_empty() {
        "Google AI".to_string()
    } else {
        tier_name_raw.to_string()
    };
    let plan_name = user_status
        .pointer("/planStatus/planInfo/planName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let combined_lower = format!("{} {}", tier_id, tier_name).to_ascii_lowercase();
    let tier_multiplier = if combined_lower.contains("ultra-lite")
        || combined_lower.contains("ultra_lite")
        || combined_lower.contains("5x")
    {
        "5x".to_string()
    } else if combined_lower.contains("20x") || tier_id.eq_ignore_ascii_case("g1-ultra-tier") {
        "20x".to_string()
    } else {
        String::new()
    };

    let is_ultra = combined_lower.contains("ultra");
    let tier_badge = if is_ultra {
        if !tier_multiplier.is_empty() {
            if tier_name
                .to_ascii_lowercase()
                .contains(&tier_multiplier.to_ascii_lowercase())
            {
                tier_name.clone()
            } else {
                format!("{} · {}", tier_name, tier_multiplier)
            }
        } else if !plan_name.is_empty()
            && !plan_name.eq_ignore_ascii_case("pro")
            && !plan_name.eq_ignore_ascii_case("ultra")
        {
            format!("{} · {}", tier_name, plan_name)
        } else {
            tier_name.clone()
        }
    } else if plan_name.is_empty()
        || tier_name
            .to_ascii_lowercase()
            .contains(&plan_name.to_ascii_lowercase())
    {
        tier_name.clone()
    } else {
        format!("{} · {}", tier_name, plan_name)
    };

    let ai_credits = user_status
        .pointer("/planStatus/availablePromptCredits")
        .or_else(|| user_status.pointer("/planStatus/aiCredits"))
        .and_then(|v| v.as_i64())
        .filter(|&c| c > 0);

    AccountQuotaInfo {
        email_masked: mask_account_label(email),
        tier_id,
        tier_name,
        tier_multiplier,
        tier_badge,
        ai_credits,
    }
}

fn is_third_party_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("3p")
        || lower.contains("claude")
        || lower.contains("anthropic")
        || lower.contains("fable")
        || lower.contains("gpt")
        || lower.contains("openai")
        || lower.contains("oss")
        || lower.contains("sonnet")
        || lower.contains("opus")
        || lower.contains("haiku")
        || lower.contains("third-party")
        || lower.contains("third_party")
        || lower.contains("third party")
        || lower.contains("partner")
}

fn is_generic_third_party_group_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    let has_claude = lower.contains("claude") || lower.contains("anthropic");
    let has_gpt = lower.contains("gpt") || lower.contains("openai");
    lower.contains("3p")
        || lower.contains("third-party")
        || lower.contains("third_party")
        || lower.contains("third party")
        || lower.contains("partner")
        || (has_claude && has_gpt)
}

fn is_generic_gemini_group_name(name: &str) -> bool {
    let norm: String = name
        .trim()
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    matches!(
        norm.as_str(),
        "gemini"
            | "gemini models"
            | "gemini model"
            | "gemini 模型"
            | "google gemini"
            | "google models"
            | "google model"
            | "1p"
            | "first-party"
            | "first party"
            | "first-party models"
            | "default"
    )
}

fn strip_window_tokens_from_id(raw: &str) -> String {
    let tokens: Vec<&str> = raw
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .filter(|t| {
            let l = t.to_ascii_lowercase();
            !matches!(
                l.as_str(),
                "5h" | "five"
                    | "hour"
                    | "hours"
                    | "daily"
                    | "day"
                    | "days"
                    | "24h"
                    | "1d"
                    | "weekly"
                    | "week"
                    | "7d"
                    | "monthly"
                    | "month"
                    | "30d"
                    | "wtu"
                    | "quota"
                    | "limit"
                    | "bucket"
                    | "pool"
            )
        })
        .collect();
    tokens.join("-")
}

fn title_case_slug(slug: &str) -> String {
    slug.split(|c: char| c == '-' || c == '_' || c == ' ')
        .filter(|s| !s.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => {
                    if part.len() <= 3 && part.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()) {
                        part.to_string()
                    } else {
                        let mut s = first.to_uppercase().to_string();
                        s.push_str(&chars.as_str().to_ascii_lowercase());
                        s
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn normalize_family_label_from_model(label: &str, model_id: &str, raw_key: &str) -> String {
    let candidate = if !label.trim().is_empty() {
        label.trim()
    } else if !model_id.trim().is_empty() {
        model_id.trim()
    } else {
        raw_key.trim()
    };
    if candidate.is_empty() {
        return "专项额度".to_string();
    }

    // Strip trailing parenthetical tier/effort hints like "(High)", "(Low)", "(Thinking)", "(Preview)"
    let mut base = candidate.to_string();
    while let Some(open) = base.rfind('(') {
        if base.ends_with(')') && open > 0 {
            base = base[..open].trim().to_string();
        } else {
            break;
        }
    }

    // Strip trailing effort words when space-separated
    let mut parts: Vec<&str> = base.split_whitespace().collect();
    while parts.len() > 1 {
        let last = parts.last().unwrap().to_ascii_lowercase();
        if matches!(
            last.as_str(),
            "high" | "xhigh" | "low" | "medium" | "max" | "fast" | "thinking" | "preview"
        ) {
            parts.pop();
        } else {
            break;
        }
    }
    let cleaned = parts.join(" ");
    if cleaned.is_empty() {
        candidate.to_string()
    } else if !cleaned.contains(' ') && (cleaned.contains('-') || cleaned.contains('_')) {
        title_case_slug(&cleaned)
    } else {
        cleaned
    }
}

fn extract_pool_match_keywords(texts: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for text in texts {
        for tok in text.split(|c: char| !c.is_ascii_alphanumeric()) {
            let l = tok.to_ascii_lowercase();
            if l.len() < 3 || l.chars().all(|c| c.is_ascii_digit()) {
                continue;
            }
            let is_stop = matches!(
                l.as_str(),
                "gemini"
                    | "google"
                    | "claude"
                    | "gpt"
                    | "openai"
                    | "anthropic"
                    | "third"
                    | "party"
                    | "partner"
                    | "model"
                    | "models"
                    | "within"
                    | "this"
                    | "group"
                    | "the"
                    | "and"
                    | "for"
                    | "with"
                    | "weekly"
                    | "monthly"
                    | "daily"
                    | "hour"
                    | "hours"
                    | "limit"
                    | "quota"
                    | "pool"
                    | "bucket"
                    | "wtu"
                    | "high"
                    | "xhigh"
                    | "low"
                    | "medium"
                    | "max"
                    | "fast"
                    | "thinking"
                    | "preview"
                    | "latest"
                    | "pro"
                    | "ultra"
                    | "free"
                    | "tier"
                    | "placeholder"
                    | "dedicated"
                    | "shared"
                    | "special"
            );
            if is_stop {
                continue;
            }
            if seen.insert(l.clone()) {
                out.push(l);
            }
        }
    }
    out
}

fn build_model_alias_map(client_configs: &[Value]) -> HashMap<String, String> {
    let mut alias_map: HashMap<String, String> = HashMap::new();
    for cfg in client_configs {
        let raw_key = cfg
            .pointer("/modelOrAlias/model")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let raw_alias = cfg
            .pointer("/modelOrAlias/alias")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let model_id = cfg
            .get("modelId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let label = cfg
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();

        let resolved = match (label.is_empty(), model_id.is_empty()) {
            (false, false) if !label.eq_ignore_ascii_case(model_id) => {
                format!("{} {}", label, model_id)
            }
            (false, _) => label.to_string(),
            (true, false) => model_id.to_string(),
            (true, true) => continue,
        };

        for key in [raw_key, raw_alias, model_id, label] {
            let norm_key = key.to_ascii_lowercase();
            if !norm_key.is_empty() {
                alias_map.insert(norm_key, resolved.clone());
            }
        }
    }
    alias_map
}

#[derive(Clone, Debug)]
struct NormalizedFraction {
    remaining_fraction: f64,
    remaining_pct: f64,
    remaining_int_pct: i64,
    used_pct: f64,
    reset_time: Option<String>,
    reset_ms: Option<i64>,
}

fn normalize_quota_fraction(raw: &Value, now_ms: i64) -> Option<NormalizedFraction> {
    let obj = raw.as_object()?;
    let reset_time = obj
        .get("resetTime")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let reset_ms = parse_iso_ms(reset_time.as_deref());

    let rem_frac = if obj.get("disabled").and_then(|v| v.as_bool()) == Some(true) {
        0.0
    } else if let Some(n) = obj.get("remainingFraction").and_then(|v| v.as_f64()) {
        if n.is_finite() {
            n.clamp(0.0, 1.0)
        } else {
            return None;
        }
    } else if let Some(rms) = reset_ms {
        // Proto3 omits default 0.0 when quota is exhausted; treat future resetTime as 0% left
        if rms > now_ms {
            0.0
        } else {
            return None;
        }
    } else {
        return None;
    };

    let used_frac = (1.0 - rem_frac).clamp(0.0, 1.0);
    let remaining_pct = ((rem_frac * 100.0) * 10.0).round() / 10.0;
    let remaining_int_pct = (rem_frac * 100.0 + 1e-6).floor() as i64;
    let used_pct = ((used_frac * 100.0) * 10.0).round() / 10.0;

    Some(NormalizedFraction {
        remaining_fraction: rem_frac,
        remaining_pct,
        remaining_int_pct,
        used_pct,
        reset_time,
        reset_ms,
    })
}

fn classify_bucket_window(bucket: &Value, now_ms: i64) -> (&'static str, Option<String>) {
    let raw_w = bucket
        .get("window")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let w = raw_w.to_ascii_lowercase();
    let raw_b_name = bucket
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let id_and_name = format!(
        "{} {}",
        bucket.get("bucketId").and_then(|v| v.as_str()).unwrap_or(""),
        raw_b_name
    )
    .to_ascii_lowercase();

    if w == "5h"
        || w.contains("five_hour")
        || w.contains("five-hour")
        || w.contains("5h")
        || id_and_name.contains("5h")
        || id_and_name.contains("five_hour")
        || id_and_name.contains("five-hour")
    {
        return ("5h", None);
    }
    if w == "daily"
        || w == "1d"
        || w == "24h"
        || w.contains("daily")
        || w.contains("24h")
        || id_and_name.contains("daily")
        || id_and_name.contains("24h")
    {
        return ("daily", None);
    }
    if w.contains("month")
        || w == "30d"
        || id_and_name.contains("month")
        || id_and_name.contains("30d")
    {
        return ("monthly", None);
    }
    if w == "weekly"
        || w == "7d"
        || w.contains("week")
        || id_and_name.contains("week")
        || id_and_name.contains("7d")
    {
        return ("weekly", None);
    }

    if let Some(rms) = parse_iso_ms(bucket.get("resetTime").and_then(|v| v.as_str())) {
        let delta = rms - now_ms;
        if delta > 0 && delta <= 6 * 3600 * 1000 {
            return ("5h", None);
        }
        if delta > 6 * 3600 * 1000 && delta <= 28 * 3600 * 1000 {
            return ("daily", None);
        }
        if delta > 8 * 86_400_000 {
            return ("monthly", None);
        }
        if delta > 0 {
            return ("weekly", None);
        }
    }

    if !raw_b_name.is_empty() {
        return ("custom", Some(raw_b_name.to_string()));
    }
    if !raw_w.is_empty() {
        return ("custom", Some(raw_w.to_string()));
    }
    ("weekly", None)
}

fn classify_pool_identity(
    group_name: &str,
    group_desc: &str,
    bucket_id: &str,
    bucket_name: &str,
    has_explicit_generic_3p: bool,
    has_claimed_3p_slot: bool,
) -> (String, String, bool) {
    let g_name = group_name.trim();
    let b_id = bucket_id.trim();
    let b_name = bucket_name.trim();

    if !g_name.is_empty() {
        if is_generic_gemini_group_name(g_name) {
            return ("Gemini".to_string(), "Gemini 模型".to_string(), false);
        }
        if is_generic_third_party_group_name(g_name) {
            return (
                "Claude & GPT".to_string(),
                "Claude 与 GPT 模型".to_string(),
                true,
            );
        }
        if is_third_party_text(g_name) {
            // If the tier only exposes a single third-party group (e.g. "Claude Models") and no
            // generic "Claude and GPT models" group exists, place it in the right column while
            // preserving its exact official display name.
            if !has_explicit_generic_3p && !has_claimed_3p_slot {
                return ("Claude & GPT".to_string(), g_name.to_string(), true);
            }
            return (g_name.to_string(), g_name.to_string(), true);
        }
        // Any other named group (e.g. "Gemini 4 Argon", "Gemini 4 Carbon", future flagship pools)
        // becomes a dynamically discovered pool using its official displayName.
        return (g_name.to_string(), g_name.to_string(), false);
    }

    // Flat top-level buckets without group displayName
    let stripped_id = strip_window_tokens_from_id(b_id);
    let stripped_l = stripped_id.to_ascii_lowercase();
    let primary = format!("{} {} {}", b_id, b_name, group_desc);

    if matches!(
        stripped_l.as_str(),
        "" | "gemini" | "google" | "1p" | "default"
    ) && !is_third_party_text(&primary)
    {
        return ("Gemini".to_string(), "Gemini 模型".to_string(), false);
    }
    if matches!(
        stripped_l.as_str(),
        "3p" | "third-party" | "thirdparty" | "claude-gpt" | "claudegpt" | "partner"
    ) || is_generic_third_party_group_name(b_name)
    {
        return (
            "Claude & GPT".to_string(),
            "Claude 与 GPT 模型".to_string(),
            true,
        );
    }
    if is_third_party_text(&primary) && !has_explicit_generic_3p && !has_claimed_3p_slot {
        return (
            "Claude & GPT".to_string(),
            "Claude 与 GPT 模型".to_string(),
            true,
        );
    }

    let dynamic_label = if !b_name.is_empty() {
        b_name.to_string()
    } else if !stripped_id.is_empty() {
        title_case_slug(&stripped_id)
    } else if !b_id.is_empty() {
        b_id.to_string()
    } else {
        "Gemini 模型".to_string()
    };
    if is_generic_gemini_group_name(&dynamic_label) {
        return ("Gemini".to_string(), "Gemini 模型".to_string(), false);
    }
    let is_3p = is_third_party_text(&dynamic_label) || is_third_party_text(b_id);
    (dynamic_label.clone(), dynamic_label, is_3p)
}

/// Matches two quota fractions from the same `GetUserStatus` fallback snapshot, absorbing only
/// small floating-point/rounding jitter (`<= 1%`) and reset-time rounding (`<= 2m`).
fn same_snapshot_quota_match(a: &NormalizedFraction, b: &NormalizedFraction) -> bool {
    if (a.remaining_fraction - b.remaining_fraction).abs() > 0.01 {
        return false;
    }
    if let (Some(ra), Some(rb)) = (a.reset_ms, b.reset_ms) {
        if (ra - rb).abs() > 120_000 {
            return false;
        }
    }
    true
}

fn window_sort_rank(kind: &str) -> u8 {
    match kind {
        "monthly" => 0,
        "weekly" => 1,
        "daily" => 2,
        "5h" => 3,
        _ => 4,
    }
}

fn make_window_bucket(
    norm: &NormalizedFraction,
    window_kind: &str,
    window_id: String,
    window_label: Option<String>,
) -> QuotaWindowBucket {
    let period_days = match window_kind {
        "daily" => Some(1),
        "weekly" => Some(7),
        "monthly" => Some(30),
        _ => None,
    };
    QuotaWindowBucket {
        window_id,
        window_kind: window_kind.to_string(),
        window_label,
        period_days,
        remaining_fraction: norm.remaining_fraction,
        remaining_pct: norm.remaining_pct,
        remaining_int_pct: norm.remaining_int_pct,
        used_pct: norm.used_pct,
        reset_time: norm.reset_time.clone(),
        reset_ms: norm.reset_ms,
        account_usage: None,
    }
}

struct PoolBuilder {
    pool_key: String,
    pool_label: String,
    windows: Vec<QuotaWindowBucket>,
    models: Vec<String>,
    match_keywords: Vec<String>,
}

impl PoolBuilder {
    fn add_keywords(&mut self, kws: Vec<String>) {
        for kw in kws {
            if !self.match_keywords.contains(&kw) {
                self.match_keywords.push(kw);
            }
        }
    }

    fn add_models(&mut self, labels: &[String]) {
        for lbl in labels {
            let trimmed = lbl.trim();
            if !trimmed.is_empty() && !self.models.iter().any(|m| m == trimmed) {
                self.models.push(trimmed.to_string());
            }
        }
    }

    fn push_window(&mut self, mut candidate: QuotaWindowBucket) {
        // Avoid duplicate exact bucketId or identical (kind, fraction, reset)
        for existing in &self.windows {
            if existing.window_id == candidate.window_id {
                return;
            }
            if existing.window_kind == candidate.window_kind {
                let same_frac = (existing.remaining_fraction - candidate.remaining_fraction).abs() <= 0.005;
                let same_reset = match (existing.reset_ms, candidate.reset_ms) {
                    (Some(a), Some(b)) => (a - b).abs() <= 120_000,
                    (None, None) => true,
                    _ => false,
                };
                if same_frac && same_reset {
                    return;
                }
            }
        }

        // Compatibility safeguard: if two buckets were both tagged "5h" but their reset times
        // clearly belong to short vs weekly windows, promote the longer-reset one to "weekly".
        if candidate.window_kind == "5h" {
            if let Some(prev) = self.windows.iter_mut().find(|w| w.window_kind == "5h") {
                let prev_rms = prev.reset_ms.unwrap_or(0);
                let next_rms = candidate.reset_ms.unwrap_or(0);
                if prev_rms > 0 && next_rms > 0 && (prev_rms - next_rms).abs() > 6 * 3600 * 1000 {
                    if next_rms < prev_rms {
                        prev.window_kind = "weekly".to_string();
                        prev.period_days = Some(7);
                        if prev.window_id == "5h" {
                            prev.window_id = "weekly".to_string();
                        }
                    } else {
                        candidate.window_kind = "weekly".to_string();
                        candidate.period_days = Some(7);
                        if candidate.window_id == "5h" {
                            candidate.window_id = "weekly".to_string();
                        }
                    }
                }
            }
        }

        // Ensure window_id uniqueness inside this pool
        let base_id = candidate.window_id.clone();
        let mut suffix = 2usize;
        while self.windows.iter().any(|w| w.window_id == candidate.window_id) {
            candidate.window_id = format!("{}#{}", base_id, suffix);
            suffix += 1;
        }
        self.windows.push(candidate);
    }

    fn finalize(mut self) -> QuotaPoolPayload {
        self.windows.sort_by(|a, b| {
            let ra = window_sort_rank(&a.window_kind);
            let rb = window_sort_rank(&b.window_kind);
            ra.cmp(&rb)
                .then_with(|| b.reset_ms.unwrap_or(0).cmp(&a.reset_ms.unwrap_or(0)))
        });

        let short_w = self
            .windows
            .iter()
            .find(|w| w.window_kind == "5h")
            .cloned();
        let long_w = self
            .windows
            .iter()
            .find(|w| w.window_kind != "5h")
            .cloned();
        let is_avail = !self.windows.is_empty();

        QuotaPoolPayload {
            pool_key: self.pool_key,
            pool_label: self.pool_label,
            is_available: is_avail,
            has_5h: short_w.is_some(),
            has_long: long_w.is_some(),
            short_window: short_w,
            long_window: long_w,
            windows: self.windows,
            models: self.models,
            match_keywords: self.match_keywords,
        }
    }
}

pub fn build_quota_pools(
    official_quota: Option<&Value>,
    client_configs: &[Value],
    now_ms: i64,
) -> Vec<QuotaPoolPayload> {
    let mut builders: HashMap<String, PoolBuilder> = HashMap::new();
    let mut insertion_order: Vec<String> = Vec::new();

    let ensure_pool = |map: &mut HashMap<String, PoolBuilder>,
                       order: &mut Vec<String>,
                       key: &str,
                       label: &str| {
        if !map.contains_key(key) {
            order.push(key.to_string());
            map.insert(
                key.to_string(),
                PoolBuilder {
                    pool_key: key.to_string(),
                    pool_label: label.to_string(),
                    windows: Vec::new(),
                    models: Vec::new(),
                    match_keywords: Vec::new(),
                },
            );
        }
    };

    let mut raw_groups: Vec<Value> = official_quota
        .and_then(|q| q.get("groups"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if raw_groups.is_empty() {
        if let Some(buckets) = official_quota
            .and_then(|q| q.get("buckets"))
            .and_then(|v| v.as_array())
        {
            if !buckets.is_empty() {
                raw_groups.push(json!({
                    "displayName": "",
                    "description": "",
                    "buckets": buckets,
                }));
            }
        }
    }

    // Pre-scan whether any group explicitly represents the generic "Claude & GPT / 3P" bucket
    let has_explicit_generic_3p = raw_groups.iter().any(|grp| {
        let g_name = grp.get("displayName").and_then(|v| v.as_str()).unwrap_or("");
        if is_generic_third_party_group_name(g_name) {
            return true;
        }
        if g_name.trim().is_empty() {
            if let Some(buckets) = grp.get("buckets").and_then(|v| v.as_array()) {
                return buckets.iter().any(|b| {
                    let b_id = b.get("bucketId").and_then(|v| v.as_str()).unwrap_or("");
                    let b_name = b.get("displayName").and_then(|v| v.as_str()).unwrap_or("");
                    let stripped = strip_window_tokens_from_id(b_id).to_ascii_lowercase();
                    matches!(
                        stripped.as_str(),
                        "3p" | "third-party" | "thirdparty" | "claude-gpt" | "claudegpt" | "partner"
                    ) || is_generic_third_party_group_name(b_name)
                });
            }
        }
        false
    });

    // 1. Dynamically ingest every group/bucket returned by RetrieveUserQuotaSummary
    for grp in &raw_groups {
        let g_name = grp
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let g_desc = grp
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let Some(buckets) = grp.get("buckets").and_then(|v| v.as_array()) else {
            continue;
        };
        for b in buckets {
            let Some(norm) = normalize_quota_fraction(b, now_ms) else {
                continue;
            };
            let b_id = b.get("bucketId").and_then(|v| v.as_str()).unwrap_or("");
            let b_name = b.get("displayName").and_then(|v| v.as_str()).unwrap_or("");
            let has_claimed_3p = builders.contains_key("Claude & GPT");
            let (pool_key, pool_label, _is_3p) = classify_pool_identity(
                g_name,
                g_desc,
                b_id,
                b_name,
                has_explicit_generic_3p,
                has_claimed_3p,
            );
            let (win_kind, win_label) = classify_bucket_window(b, now_ms);
            let win_id = if !b_id.trim().is_empty() {
                b_id.trim().to_string()
            } else {
                win_kind.to_string()
            };

            ensure_pool(&mut builders, &mut insertion_order, &pool_key, &pool_label);
            let builder = builders.get_mut(&pool_key).unwrap();
            if pool_key != "Gemini" && pool_key != "Claude & GPT" {
                let kws = extract_pool_match_keywords(&[&pool_key, &pool_label, g_desc, b_id]);
                builder.add_keywords(kws);
            }
            builder.push_window(make_window_bucket(&norm, win_kind, win_id, win_label));
        }
    }

    let has_summary_pools = builders.values().any(|b| !b.windows.is_empty());

    // 2. Strict fallback: ONLY when `RetrieveUserQuotaSummary` completely failed or returned zero
    //    usable quota windows, synthesize quota pools from `GetUserStatus -> clientModelConfigs`.
    //    When Summary succeeds, it is the sole source of truth for quota bars (`GetUserStatus` is
    //    never allowed to invent or append additional bars on top of a healthy Summary).
    if !has_summary_pools {
        struct ModelQuotaSample {
            family_label: String,
            raw_texts: Vec<String>,
            is_third_party: bool,
            norm: NormalizedFraction,
        }

        let mut samples: Vec<ModelQuotaSample> = Vec::new();
        for cfg in client_configs {
            let raw_key = cfg
                .pointer("/modelOrAlias/model")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let model_id = cfg.get("modelId").and_then(|v| v.as_str()).unwrap_or("");
            let label = cfg.get("label").and_then(|v| v.as_str()).unwrap_or("");
            let combined = format!("{} {} {}", raw_key, model_id, label);
            let Some(q_info) = cfg.get("quotaInfo") else {
                continue;
            };
            let Some(norm) = normalize_quota_fraction(q_info, now_ms) else {
                continue;
            };
            let is_3p = is_third_party_text(&combined);
            let family_label = normalize_family_label_from_model(label, model_id, raw_key);
            samples.push(ModelQuotaSample {
                family_label,
                raw_texts: vec![label.to_string(), model_id.to_string(), raw_key.to_string()],
                is_third_party: is_3p,
                norm,
            });
        }

        let infer_window_kind = |norm: &NormalizedFraction| -> &'static str {
            let delta = norm.reset_ms.map(|r| r - now_ms).unwrap_or(0);
            if delta > 8 * 86_400_000 {
                "monthly"
            } else if delta > 28 * 3600 * 1000 {
                "weekly"
            } else if delta > 6 * 3600 * 1000 {
                "daily"
            } else if delta > 0 {
                "5h"
            } else {
                "weekly"
            }
        };

        struct SampleCluster {
            is_third_party: bool,
            rep: NormalizedFraction,
            labels: Vec<String>,
            raw_texts: Vec<String>,
            count: usize,
        }

        let mut clusters: Vec<SampleCluster> = Vec::new();
        for s in samples {
            if let Some(c) = clusters.iter_mut().find(|c| {
                c.is_third_party == s.is_third_party && same_snapshot_quota_match(&c.rep, &s.norm)
            }) {
                c.count += 1;
                if !c.labels.contains(&s.family_label) {
                    c.labels.push(s.family_label);
                }
                c.raw_texts.extend(s.raw_texts);
            } else {
                clusters.push(SampleCluster {
                    is_third_party: s.is_third_party,
                    rep: s.norm,
                    labels: vec![s.family_label],
                    raw_texts: s.raw_texts,
                    count: 1,
                });
            }
        }

        let alloc_dedicated_pool_key =
            |map: &HashMap<String, PoolBuilder>, is_third_party: bool| -> String {
                let base = if is_third_party {
                    "Dedicated 3P"
                } else {
                    "Dedicated"
                };
                if !map.contains_key(base) {
                    return base.to_string();
                }
                let mut n = 2usize;
                loop {
                    let cand = format!("{}#{}", base, n);
                    if !map.contains_key(&cand) {
                        return cand;
                    }
                    n += 1;
                }
            };

        for is_3p in [false, true] {
            let primary_key = if is_3p { "Claude & GPT" } else { "Gemini" };
            let primary_label = if is_3p {
                "Claude 与 GPT 模型"
            } else {
                "Gemini 模型"
            };
            let party_indices: Vec<usize> = clusters
                .iter()
                .enumerate()
                .filter(|(_, c)| c.is_third_party == is_3p)
                .map(|(i, _)| i)
                .collect();
            let Some(&best_idx) = party_indices.iter().max_by_key(|&&idx| {
                let c = &clusters[idx];
                (c.labels.len(), c.count, usize::MAX - idx)
            }) else {
                continue;
            };

            let best = &clusters[best_idx];
            let best_wk = infer_window_kind(&best.rep);
            ensure_pool(
                &mut builders,
                &mut insertion_order,
                primary_key,
                primary_label,
            );
            builders
                .get_mut(primary_key)
                .unwrap()
                .push_window(make_window_bucket(&best.rep, best_wk, best_wk.to_string(), None));

            // Promote any other intra-snapshot distinct clusters in fallback mode:
            // - Single model family -> display its exact normalized family label.
            // - Multiple model families (or empty) -> neutral localized "专项额度" ("Dedicated Quota")
            //   with full member list in `pool.models` for hover tooltip display.
            for &idx in &party_indices {
                if idx == best_idx {
                    continue;
                }
                let c = &clusters[idx];
                let (pool_key, pool_label, attach_models) = if c.labels.len() == 1 {
                    let single = c.labels[0].trim();
                    if single.is_empty() {
                        (
                            alloc_dedicated_pool_key(&builders, is_3p),
                            "专项额度".to_string(),
                            false,
                        )
                    } else if is_generic_gemini_group_name(single)
                        || is_generic_third_party_group_name(single)
                    {
                        continue;
                    } else {
                        (single.to_string(), single.to_string(), false)
                    }
                } else {
                    (
                        alloc_dedicated_pool_key(&builders, is_3p),
                        "专项额度".to_string(),
                        true,
                    )
                };

                let wk = infer_window_kind(&c.rep);
                ensure_pool(
                    &mut builders,
                    &mut insertion_order,
                    &pool_key,
                    &pool_label,
                );
                let builder = builders.get_mut(&pool_key).unwrap();
                if attach_models {
                    builder.add_models(&c.labels);
                }
                let text_refs: Vec<&str> = c.raw_texts.iter().map(|s| s.as_str()).collect();
                builder.add_keywords(extract_pool_match_keywords(&text_refs));
                builder.push_window(make_window_bucket(&c.rep, wk, wk.to_string(), None));
            }
        }
    }

    // 3. Emit only pools that actually have available quota windows, in canonical order:
    //    Gemini (if present) -> Claude & GPT (if present) -> all dynamically discovered extra pools
    let mut pools = Vec::new();
    for canonical in ["Gemini", "Claude & GPT"] {
        if let Some(b) = builders.remove(canonical) {
            let finalized = b.finalize();
            if finalized.is_available {
                pools.push(finalized);
            }
        }
    }
    for key in insertion_order {
        if let Some(b) = builders.remove(&key) {
            let finalized = b.finalize();
            if finalized.is_available {
                pools.push(finalized);
            }
        }
    }
    pools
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

fn parse_loopback_sock_addr(host_port: &str) -> Option<SocketAddr> {
    let clean = host_port
        .trim()
        .strip_prefix("http://")
        .unwrap_or(host_port.trim())
        .trim_end_matches('/');
    if let Ok(addr) = clean.parse::<SocketAddr>() {
        if addr.ip().is_loopback() {
            return Some(addr);
        }
        return None;
    }
    let (host, port_str) = clean.rsplit_once(':')?;
    let port: u16 = port_str.parse().ok()?;
    if port == 0 {
        return None;
    }
    let host_l = host.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if host_l == "localhost" || host_l == "127.0.0.1" {
        Some(SocketAddr::from(([127, 0, 0, 1], port)))
    } else if host_l == "::1" {
        Some(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)))
    } else {
        None
    }
}

fn post_loopback_rpc(
    endpoint: &LsEndpoint,
    method: &str,
    body_json: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    let addr = parse_loopback_sock_addr(&endpoint.host_port)
        .ok_or_else(|| format!("non-loopback or invalid LS address: {}", endpoint.host_port))?;
    let timeout = Duration::from_millis(timeout_ms);
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("connect {} failed: {}", addr, e))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let body_bytes = body_json.as_bytes();
    let req = format!(
        "POST /exa.language_server_pb.LanguageServerService/{} HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Content-Type: application/json\r\n\
         x-codeium-csrf-token: {}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        method,
        addr.port(),
        endpoint.csrf_token,
        body_bytes.len()
    );
    stream
        .write_all(req.as_bytes())
        .and_then(|_| stream.write_all(body_bytes))
        .map_err(|e| format!("write RPC {} failed: {}", method, e))?;

    let mut raw_resp = Vec::with_capacity(8192);
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if raw_resp.len().saturating_add(n) > MAX_RPC_RESPONSE_BYTES {
                    return Err("LS RPC response exceeded size limit".to_string());
                }
                raw_resp.extend_from_slice(&buf[..n]);
            }
            Err(_) => break,
        }
    }

    let hdr_end = raw_resp
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| format!("incomplete HTTP response from {}", method))?;
    let head_str = String::from_utf8_lossy(&raw_resp[..hdr_end]);
    let status_code = head_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    if !(200..300).contains(&status_code) {
        return Err(format!("RPC {} HTTP {}", method, status_code));
    }

    let headers_lower = head_str.to_ascii_lowercase();
    let raw_body = &raw_resp[hdr_end + 4..];
    let decoded = if headers_lower.contains("transfer-encoding: chunked") {
        decode_http_chunked(raw_body)
    } else {
        raw_body.to_vec()
    };
    serde_json::from_slice::<Value>(&decoded)
        .map_err(|e| format!("RPC {} JSON parse failed: {}", method, e))
}

fn collect_hub_candidates() -> Vec<(u128, LsEndpoint)> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    // 1. Explicit env vars injected by Antigravity into sidecars
    if let Ok(raw_addr) = env::var("ANTIGRAVITY_LS_ADDRESS") {
        let clean = raw_addr.trim().to_string();
        if !clean.is_empty() && !clean.starts_with("https://") {
            let csrf = env::var("ANTIGRAVITY_CSRF_TOKEN")
                .or_else(|_| env::var("ANTIGRAVITY_SERVER_CSRF_TOKEN"))
                .unwrap_or_default();
            if !csrf.trim().is_empty() {
                let key = format!("{}|{}", clean, csrf.trim());
                if seen.insert(key) {
                    out.push((
                        u128::MAX,
                        LsEndpoint {
                            host_port: clean,
                            csrf_token: csrf.trim().to_string(),
                        },
                    ));
                }
            }
        }
    }

    // 2. Scan ~/.gemini/<product>/daemon/hub_*.json ordered by mtime desc
    let gemini_base = env::var("ANTIGRAVITY_GEMINI_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".gemini"));
    let daemon_dirs = [
        gemini_base.join("antigravity").join("daemon"),
        gemini_base.join("antigravity-insiders").join("daemon"),
        gemini_base.join("antigravity-cli").join("daemon"),
        gemini_base.join("antigravity-ide").join("daemon"),
    ];

    for dir in daemon_dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let fname = entry.file_name();
            let Some(name_str) = fname.to_str() else {
                continue;
            };
            let lower = name_str.to_ascii_lowercase();
            if !lower.starts_with("hub_") || !lower.ends_with(".json") {
                continue;
            }
            let path = entry.path();
            let mtime_ms = fs::metadata(&path)
                .ok()
                .and_then(|st| st.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let csrf = val
                .get("csrfToken")
                .or_else(|| val.get("csrf_token"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if csrf.is_empty() {
                continue;
            }
            let port = val
                .get("httpPort")
                .or_else(|| val.get("port"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            if !(1..=65535).contains(&port) {
                continue;
            }
            let host_port = format!("127.0.0.1:{}", port);
            let dedup_key = format!("{}|{}", host_port, csrf);
            if seen.insert(dedup_key) {
                out.push((
                    mtime_ms,
                    LsEndpoint {
                        host_port,
                        csrf_token: csrf.to_string(),
                    },
                ));
            }
        }
    }

    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

fn discover_ls_endpoint() -> Option<(LsEndpoint, Value)> {
    let candidates = collect_hub_candidates();
    for (_, ep) in candidates.into_iter().take(16) {
        if let Ok(status_resp) = post_loopback_rpc(&ep, "GetUserStatus", "{}", 650) {
            return Some((ep, status_resp));
        }
    }
    None
}

struct QuotaWorkerState {
    enabled: bool,
    track_account_usage: bool,
    conversations_dirs: Vec<PathBuf>,
    endpoint: Option<LsEndpoint>,
    last_email: String,
    last_good_payload: Option<QuotaPayload>,
    ledger: AccountQuotaLedger,
}

impl QuotaWorkerState {
    fn poll_once(&mut self) -> Option<QuotaPayload> {
        if !self.enabled {
            return None;
        }
        let now_ms_u64 = now_epoch_ms();
        let now_ms = now_ms_u64 as i64;

        // 1. GetUserStatus (re-discover endpoint if stale/unreachable)
        let status_resp = if let Some(ref ep) = self.endpoint {
            match post_loopback_rpc(ep, "GetUserStatus", "{}", 2500) {
                Ok(v) => Some(v),
                Err(_) => {
                    self.endpoint = None;
                    discover_ls_endpoint().map(|(new_ep, v)| {
                        self.endpoint = Some(new_ep);
                        v
                    })
                }
            }
        } else {
            discover_ls_endpoint().map(|(new_ep, v)| {
                self.endpoint = Some(new_ep);
                v
            })
        };

        let Some(status_resp) = status_resp else {
            return self.make_stale_or_error("未检测到本地 Antigravity 服务端口", now_ms_u64);
        };

        let user_status = status_resp
            .get("userStatus")
            .unwrap_or(&status_resp);
        let email = user_status
            .get("email")
            .and_then(|v| v.as_str())
            .or_else(|| user_status.get("name").and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();

        if email != self.last_email {
            self.last_email = email.clone();
            self.last_good_payload = None;
        }

        let account_info = format_account_tier_info(user_status);
        let client_configs = user_status
            .pointer("/cascadeModelConfigData/clientModelConfigs")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        // 2. RetrieveUserQuotaSummary
        let ep_clone = self.endpoint.clone();
        let summary_res = ep_clone.as_ref().map(|ep| {
            post_loopback_rpc(ep, "RetrieveUserQuotaSummary", r#"{"forceRefresh":true}"#, 5500)
        });

        let official_quota_val = match summary_res {
            Some(Ok(resp)) => {
                let inner = resp.get("response").unwrap_or(&resp);
                Some(inner.clone())
            }
            _ => None,
        };

        let mut pools = build_quota_pools(official_quota_val.as_ref(), &client_configs, now_ms);
        let any_available = pools.iter().any(|p| p.is_available);

        if !any_available {
            return self.make_stale_or_error("官方额度暂不可用", now_ms_u64);
        }

        // 3. Optional account-scoped family-group usage tracking (dynamic across all pools & windows)
        if self.track_account_usage {
            let extra_rules: Vec<PoolMatchRule> = pools
                .iter()
                .filter(|p| {
                    p.is_available
                        && p.pool_key != "Gemini"
                        && p.pool_key != "Claude & GPT"
                        && !p.match_keywords.is_empty()
                })
                .map(|p| PoolMatchRule {
                    pool_key: p.pool_key.clone(),
                    keywords: p.match_keywords.clone(),
                })
                .collect();

            let mut win_starts: HashMap<String, i64> = HashMap::new();
            for p in &pools {
                for w in &p.windows {
                    let span_ms = if w.window_kind == "5h" {
                        5 * 3600 * 1000
                    } else {
                        i64::from(w.period_days.unwrap_or(7)) * 86_400_000
                    };
                    let start = w.reset_ms.map(|r| r - span_ms).unwrap_or(now_ms - span_ms);
                    win_starts.insert(format!("{}|{}", p.pool_key, w.window_id), start);
                }
            }
            // Resolve internal model IDs (e.g. MODEL_PLACEHOLDER_M*) to readable display labels
            // and modelIds from clientModelConfigs so all pools (3P and dedicated Gemini) match.
            let model_aliases = build_model_alias_map(&client_configs);
            let local_map = self.ledger.scan_local_cycle_usage(
                &self.conversations_dirs,
                &win_starts,
                now_ms,
                &extra_rules,
                &model_aliases,
            );
            for p in &mut pools {
                for w in &mut p.windows {
                    let key = format!("{}|{}", p.pool_key, w.window_id);
                    let totals = local_map
                        .get(&key)
                        .copied()
                        .unwrap_or(LocalCycleTotals::default());
                    let attr = self.ledger.observe_window(
                        &email,
                        &p.pool_key,
                        &w.window_id,
                        w.used_pct,
                        w.reset_ms.unwrap_or(0),
                        totals,
                        now_ms,
                    );
                    w.account_usage = Some(attr);
                }
                // Keep legacy short_window / long_window mirrors in sync with windows
                p.short_window = p
                    .windows
                    .iter()
                    .find(|w| w.window_kind == "5h")
                    .cloned();
                p.long_window = p
                    .windows
                    .iter()
                    .find(|w| w.window_kind != "5h")
                    .cloned();
            }
            self.ledger.persist_if_needed(false);
        }

        let payload = QuotaPayload {
            available: true,
            is_stale: false,
            fetched_at_ms: now_ms_u64,
            track_account_usage: self.track_account_usage,
            account: Some(account_info),
            pools,
            error: None,
        };
        self.last_good_payload = Some(payload.clone());
        Some(payload)
    }

    fn make_stale_or_error(&self, err_msg: &str, now_ms: u64) -> Option<QuotaPayload> {
        if let Some(mut cached) = self.last_good_payload.clone() {
            cached.is_stale = true;
            cached.error = Some(err_msg.to_string());
            cached.track_account_usage = self.track_account_usage;
            return Some(cached);
        }
        Some(QuotaPayload {
            available: false,
            is_stale: false,
            fetched_at_ms: now_ms,
            track_account_usage: self.track_account_usage,
            account: None,
            pools: Vec::new(),
            error: Some(err_msg.to_string()),
        })
    }
}

pub fn spawn_quota_worker<F>(
    ledger_path: PathBuf,
    initial_enabled: bool,
    initial_track: bool,
    initial_conv_dirs: Vec<PathBuf>,
    on_update: F,
) -> QuotaWorkerHandle
where
    F: Fn(QuotaPayload) + Send + 'static,
{
    let (cmd_tx, cmd_rx) = mpsc::channel::<QuotaWorkerCmd>();
    thread::spawn(move || {
        let mut state = QuotaWorkerState {
            enabled: initial_enabled,
            track_account_usage: initial_track,
            conversations_dirs: initial_conv_dirs,
            endpoint: None,
            last_email: String::new(),
            last_good_payload: None,
            ledger: AccountQuotaLedger::new(ledger_path),
        };

        let mut last_poll_at: Option<Instant> = None;
        if state.enabled {
            if let Some(payload) = state.poll_once() {
                on_update(payload);
            }
            last_poll_at = Some(Instant::now());
        }

        loop {
            let wait = if state.enabled {
                let elapsed = last_poll_at
                    .map(|t| t.elapsed().as_millis() as u64)
                    .unwrap_or(QUOTA_POLL_INTERVAL_MS);
                Duration::from_millis(QUOTA_POLL_INTERVAL_MS.saturating_sub(elapsed).max(500))
            } else {
                Duration::from_secs(60)
            };

            match cmd_rx.recv_timeout(wait) {
                Ok(QuotaWorkerCmd::Shutdown) | Err(RecvTimeoutError::Disconnected) => {
                    state.ledger.persist_if_needed(true);
                    return;
                }
                Ok(QuotaWorkerCmd::RefreshNow) => {
                    if !state.enabled {
                        continue;
                    }
                    let ok_gap = last_poll_at.map_or(true, |t| {
                        t.elapsed().as_millis() as u64 >= QUOTA_MIN_REFRESH_GAP_MS
                    });
                    if ok_gap {
                        if let Some(payload) = state.poll_once() {
                            on_update(payload);
                        }
                        last_poll_at = Some(Instant::now());
                    }
                }
                Ok(QuotaWorkerCmd::UpdateSettings {
                    enabled,
                    track_account_usage,
                    conversations_dirs,
                }) => {
                    let changed = state.enabled != enabled
                        || state.track_account_usage != track_account_usage;
                    state.enabled = enabled;
                    state.track_account_usage = track_account_usage;
                    state.conversations_dirs = conversations_dirs;
                    if state.enabled && changed {
                        if let Some(payload) = state.poll_once() {
                            on_update(payload);
                        }
                        last_poll_at = Some(Instant::now());
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if state.enabled {
                        if let Some(payload) = state.poll_once() {
                            on_update(payload);
                        }
                        last_poll_at = Some(Instant::now());
                    }
                }
            }
        }
    });

    QuotaWorkerHandle { cmd_tx }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pro_argon_dedicated_pool_and_proto3_zero_exhausted() {
        let now_ms = parse_iso_ms(Some("2026-11-28T10:00:00Z")).unwrap();
        let summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "description": "Models within this group: Gemini Flash, Gemini Pro",
                    "buckets": [
                        { "bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.74, "resetTime": "2026-12-03T07:00:00Z" },
                        { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.95, "resetTime": "2026-11-28T14:13:00Z" }
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        { "bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1.0, "resetTime": "2026-12-05T07:00:00Z" },
                        { "bucketId": "3p-5h", "window": "5h", "remainingFraction": 1.0, "resetTime": "2026-11-28T15:00:00Z" }
                    ]
                },
                {
                    "displayName": "Gemini 4 Argon",
                    "buckets": [
                        // Proto3 zero omission: no remainingFraction, future resetTime => 0% left
                        { "bucketId": "gemini-argon-wtu-weekly", "window": "weekly", "resetTime": "2026-12-02T08:00:00Z" }
                    ]
                }
            ]
        });

        let pools = build_quota_pools(Some(&summary), &[], now_ms);
        assert_eq!(pools.len(), 3);
        assert_eq!(pools[0].pool_key, "Gemini");
        assert!(pools[0].has_5h && pools[0].has_long);
        assert_eq!(pools[0].windows.len(), 2);
        assert_eq!(pools[0].long_window.as_ref().unwrap().remaining_pct, 74.0);
        assert_eq!(pools[0].short_window.as_ref().unwrap().remaining_pct, 95.0);

        assert_eq!(pools[1].pool_key, "Claude & GPT");
        assert!(pools[1].has_5h && pools[1].has_long);
        assert_eq!(pools[1].windows.len(), 2);

        assert_eq!(pools[2].pool_key, "Gemini 4 Argon");
        assert_eq!(pools[2].pool_label, "Gemini 4 Argon");
        assert!(!pools[2].has_5h && pools[2].has_long);
        assert_eq!(pools[2].windows.len(), 1);
        assert_eq!(pools[2].long_window.as_ref().unwrap().remaining_pct, 0.0);
        assert_eq!(pools[2].long_window.as_ref().unwrap().used_pct, 100.0);
        assert!(pools[2].match_keywords.contains(&"argon".to_string()));
    }

    #[test]
    fn test_dynamic_future_pools_and_multi_windows() {
        let now_ms = parse_iso_ms(Some("2026-11-28T10:00:00Z")).unwrap();
        let summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.8, "resetTime": "2026-12-03T07:00:00Z" },
                        { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.9, "resetTime": "2026-11-28T14:00:00Z" }
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        { "bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.95, "resetTime": "2026-12-05T07:00:00Z" }
                    ]
                },
                {
                    "displayName": "Gemini 5 Krypton",
                    "description": "Models within this group: Gemini 5 Krypton",
                    "buckets": [
                        { "bucketId": "krypton-monthly", "window": "monthly", "remainingFraction": 0.7, "resetTime": "2026-12-25T00:00:00Z" },
                        { "bucketId": "krypton-weekly", "window": "weekly", "remainingFraction": 0.5, "resetTime": "2026-12-04T00:00:00Z" },
                        { "bucketId": "krypton-5h", "window": "5h", "remainingFraction": 0.85, "resetTime": "2026-11-28T13:30:00Z" }
                    ]
                }
            ]
        });

        let pools = build_quota_pools(Some(&summary), &[], now_ms);
        assert_eq!(pools.len(), 3);
        assert_eq!(pools[2].pool_key, "Gemini 5 Krypton");
        assert_eq!(pools[2].pool_label, "Gemini 5 Krypton");
        assert_eq!(pools[2].windows.len(), 3);
        assert_eq!(pools[2].windows[0].window_kind, "monthly");
        assert_eq!(pools[2].windows[1].window_kind, "weekly");
        assert_eq!(pools[2].windows[2].window_kind, "5h");
        assert!(pools[2].match_keywords.contains(&"krypton".to_string()));
    }

    #[test]
    fn test_free_tier_gemini_only_omits_empty_third_party_pool() {
        let now_ms = parse_iso_ms(Some("2026-11-28T10:00:00Z")).unwrap();
        let summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "gemini-monthly", "window": "monthly", "remainingFraction": 0.88, "resetTime": "2026-12-28T10:00:00Z" }
                    ]
                }
            ]
        });

        let pools = build_quota_pools(Some(&summary), &[], now_ms);
        assert_eq!(pools.len(), 1);
        assert_eq!(pools[0].pool_key, "Gemini");
        assert_eq!(pools[0].windows.len(), 1);
        assert_eq!(pools[0].windows[0].window_kind, "monthly");
    }

    #[test]
    fn test_summary_is_sole_source_when_valid_and_ignores_client_model_configs() {
        let now_ms = parse_iso_ms(Some("2026-12-01T00:33:00+08:00")).unwrap();
        let summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.502, "resetTime": "2026-12-03T15:50:00+08:00" },
                        { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.884, "resetTime": "2026-12-01T02:37:00+08:00" }
                    ]
                }
            ]
        });
        // Even if `GetUserStatus` contains lagging primary models, divergent models, or extra 3P
        // models, a valid Summary response must remain the sole source of truth for quota bars.
        let configs = vec![
            json!({
                "label": "Gemini 4 Neon (XHigh)",
                "modelId": "gemini-4-neon-xhigh",
                "quotaInfo": { "remainingFraction": 0.902, "resetTime": "2026-12-01T02:37:00+08:00" }
            }),
            json!({
                "label": "Gemini 5 Xenon (High)",
                "modelId": "gemini-5-xenon-high",
                "quotaInfo": { "remainingFraction": 0.45, "resetTime": "2026-12-03T10:00:00+08:00" }
            }),
            json!({
                "label": "Claude Sonnet",
                "modelId": "claude-sonnet",
                "quotaInfo": { "remainingFraction": 1.0 }
            })
        ];

        let pools = build_quota_pools(Some(&summary), &configs, now_ms);
        assert_eq!(
            pools.len(),
            1,
            "GetUserStatus must never synthesize extra quota bars when Summary succeeded"
        );
        assert_eq!(pools[0].pool_key, "Gemini");
        assert_eq!(pools[0].long_window.as_ref().unwrap().remaining_pct, 50.2);
        assert_eq!(pools[0].short_window.as_ref().unwrap().remaining_pct, 88.4);
    }

    #[test]
    fn test_free_or_monthly_tier_without_5h_bucket() {
        let now_ms = parse_iso_ms(Some("2026-11-28T10:00:00Z")).unwrap();
        let summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "gemini-monthly", "window": "monthly", "remainingFraction": 0.82, "resetTime": "2026-12-28T10:00:00Z" }
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        { "bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.6, "resetTime": "2026-12-04T10:00:00Z" }
                    ]
                }
            ]
        });

        let pools = build_quota_pools(Some(&summary), &[], now_ms);
        assert_eq!(pools.len(), 2);
        assert!(!pools[0].has_5h);
        assert!(pools[0].has_long);
        assert_eq!(pools[0].long_window.as_ref().unwrap().window_kind, "monthly");
        assert_eq!(pools[0].long_window.as_ref().unwrap().period_days, Some(30));

        assert!(!pools[1].has_5h);
        assert!(pools[1].has_long);
        assert_eq!(pools[1].long_window.as_ref().unwrap().window_kind, "weekly");
    }

    #[test]
    fn test_ultra_tier_badge_and_email_masking() {
        let u5 = json!({
            "email": "alexandra@example.com",
            "userTier": { "id": "g1-ultra-lite-tier", "name": "Google AI Ultra" },
            "planStatus": { "planInfo": { "planName": "Pro" } }
        });
        let info5 = format_account_tier_info(&u5);
        assert_eq!(info5.tier_badge, "Google AI Ultra · 5x");
        assert_eq!(info5.email_masked, "al***ra@example.com");

        let u20 = json!({
            "email": "ab@x.com",
            "userTier": { "id": "g1-ultra-tier", "name": "Google AI Ultra" }
        });
        let info20 = format_account_tier_info(&u20);
        assert_eq!(info20.tier_badge, "Google AI Ultra · 20x");
        assert_eq!(info20.email_masked, "a*@x.com");
    }

    #[test]
    fn test_fallback_uses_client_model_configs_when_summary_unavailable() {
        let now_ms = parse_iso_ms(Some("2026-11-28T10:00:00Z")).unwrap();
        let configs = vec![
            json!({
                "label": "Gemini 4 Neon (High)",
                "modelId": "gemini-4-neon-high",
                "quotaInfo": { "remainingFraction": 0.92, "resetTime": "2026-11-28T14:00:00Z" }
            }),
            json!({
                "label": "Gemini 3 Flash",
                "modelId": "gemini-3-flash",
                "quotaInfo": { "remainingFraction": 0.92, "resetTime": "2026-11-28T14:00:00Z" }
            }),
            json!({
                "label": "Gemini 5 Xenon (High)",
                "modelId": "gemini-5-xenon-high",
                "quotaInfo": { "remainingFraction": 0.45, "resetTime": "2026-12-03T10:00:00Z" }
            }),
            json!({
                "label": "Gemini 5 Xenon (Low)",
                "modelId": "gemini-5-xenon-low",
                "quotaInfo": { "remainingFraction": 0.45, "resetTime": "2026-12-03T10:00:00Z" }
            }),
            json!({
                "label": "Claude Sonnet",
                "modelId": "claude-sonnet",
                "quotaInfo": { "remainingFraction": 0.80, "resetTime": "2026-12-04T10:00:00Z" }
            })
        ];

        // Works both when Summary RPC failed (`None`) and when Summary returned empty groups
        for official in [None, Some(json!({ "groups": [] }))] {
            let pools = build_quota_pools(official.as_ref(), &configs, now_ms);
            assert_eq!(pools.len(), 3);
            assert_eq!(pools[0].pool_key, "Gemini");
            assert_eq!(pools[0].windows[0].window_kind, "5h");
            assert_eq!(pools[0].windows[0].remaining_pct, 92.0);
            assert_eq!(pools[1].pool_key, "Claude & GPT");
            assert_eq!(pools[1].windows[0].window_kind, "weekly");
            assert_eq!(pools[1].windows[0].remaining_pct, 80.0);
            assert_eq!(pools[2].pool_key, "Gemini 5 Xenon");
            assert_eq!(pools[2].pool_label, "Gemini 5 Xenon");
            assert!(pools[2].models.is_empty());
            assert_eq!(pools[2].windows[0].window_kind, "weekly");
            assert_eq!(pools[2].windows[0].remaining_pct, 45.0);
            assert!(pools[2].match_keywords.contains(&"xenon".to_string()));
        }
    }

    #[test]
    fn test_fallback_multi_model_dedicated_cluster_uses_neutral_label_and_preserves_models() {
        let now_ms = parse_iso_ms(Some("2026-11-28T10:00:00Z")).unwrap();
        let configs = vec![
            json!({
                "label": "Gemini 4 Neon (High)",
                "modelId": "gemini-4-neon-high",
                "quotaInfo": { "remainingFraction": 0.92, "resetTime": "2026-11-28T14:00:00Z" }
            }),
            json!({
                "label": "Gemini 4 Neon (Low)",
                "modelId": "gemini-4-neon-low",
                "quotaInfo": { "remainingFraction": 0.92, "resetTime": "2026-11-28T14:00:00Z" }
            }),
            json!({
                "label": "Gemini 3 Flash",
                "modelId": "gemini-3-flash",
                "quotaInfo": { "remainingFraction": 0.92, "resetTime": "2026-11-28T14:00:00Z" }
            }),
            json!({
                "label": "Gemini 5 Alpha (High)",
                "modelId": "gemini-5-alpha-high",
                "quotaInfo": { "remainingFraction": 0.45, "resetTime": "2026-12-03T10:00:00Z" }
            }),
            json!({
                "label": "Gemini 5 Beta (Low)",
                "modelId": "gemini-5-beta-low",
                "quotaInfo": { "remainingFraction": 0.45, "resetTime": "2026-12-03T10:00:00Z" }
            })
        ];

        let pools = build_quota_pools(None, &configs, now_ms);
        assert_eq!(pools.len(), 2);
        assert_eq!(pools[0].pool_key, "Gemini");
        assert_eq!(pools[1].pool_key, "Dedicated");
        assert_eq!(pools[1].pool_label, "专项额度");
        assert_eq!(
            pools[1].models,
            vec!["Gemini 5 Alpha".to_string(), "Gemini 5 Beta".to_string()]
        );
    }

    #[test]
    fn test_stale_summary_with_existing_dedicated_pool_does_not_duplicate() {
        let now_ms = parse_iso_ms(Some("2026-11-28T10:00:00Z")).unwrap();
        let summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.85, "resetTime": "2026-11-28T14:00:00Z" }
                    ]
                },
                {
                    "displayName": "Gemini 4 Argon",
                    "buckets": [
                        { "bucketId": "argon-weekly", "window": "weekly", "remainingFraction": 0.40, "resetTime": "2026-12-02T08:00:00Z" }
                    ]
                }
            ]
        });
        let configs = vec![
            json!({
                "label": "Gemini 4 Neon (High)",
                "modelId": "gemini-4-neon",
                "quotaInfo": { "remainingFraction": 0.91, "resetTime": "2026-11-28T14:00:00Z" }
            }),
            json!({
                "label": "Gemini 4 Argon",
                "modelId": "gemini-4-argon",
                "quotaInfo": { "remainingFraction": 0.48, "resetTime": "2026-12-02T08:00:00Z" }
            })
        ];

        let pools = build_quota_pools(Some(&summary), &configs, now_ms);
        assert_eq!(pools.len(), 2);
        assert_eq!(pools[0].pool_key, "Gemini");
        assert_eq!(pools[1].pool_key, "Gemini 4 Argon");
    }

    #[test]
    fn test_dynamic_pool_stopwords_and_generic_model_aliases() {
        use crate::quota_ledger::classify_model_pool_key;

        let now_ms = parse_iso_ms(Some("2026-11-30T10:00:00Z")).unwrap();
        let summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.90, "resetTime": "2026-11-30T14:00:00Z" }
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        { "bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.70, "resetTime": "2026-11-30T14:00:00Z" }
                    ]
                },
                {
                    "displayName": "Claude Opus 5.5",
                    "description": "Dedicated third-party partner quota for Claude Opus 5.5 (XHigh) (Max)",
                    "buckets": [
                        { "bucketId": "3p-claude-opus-5h", "window": "5h", "remainingFraction": 0.50, "resetTime": "2026-11-30T14:00:00Z" }
                    ]
                },
                {
                    "displayName": "Gemini 4 Argon",
                    "description": "Models within this group: Gemini 4 Argon (XHigh) (Max)",
                    "buckets": [
                        { "bucketId": "gemini-argon-weekly", "window": "weekly", "remainingFraction": 0.60, "resetTime": "2026-12-05T10:00:00Z" }
                    ]
                }
            ]
        });

        let pools = build_quota_pools(Some(&summary), &[], now_ms);
        assert_eq!(pools.len(), 4);

        let opus_pool = pools.iter().find(|p| p.pool_key == "Claude Opus 5.5").unwrap();
        assert_eq!(opus_pool.match_keywords, vec!["opus".to_string()]);
        for forbidden in [
            "claude",
            "gpt",
            "openai",
            "anthropic",
            "third",
            "party",
            "partner",
            "xhigh",
            "max",
        ] {
            assert!(
                !opus_pool.match_keywords.iter().any(|k| k == forbidden),
                "unexpected broad/effort keyword '{}' in {:?}",
                forbidden,
                opus_pool.match_keywords
            );
        }

        let argon_pool = pools.iter().find(|p| p.pool_key == "Gemini 4 Argon").unwrap();
        assert_eq!(argon_pool.match_keywords, vec!["argon".to_string()]);

        let extra_rules: Vec<PoolMatchRule> = pools
            .iter()
            .filter(|p| p.is_available && p.pool_key != "Gemini" && p.pool_key != "Claude & GPT")
            .map(|p| PoolMatchRule {
                pool_key: p.pool_key.clone(),
                keywords: p.match_keywords.clone(),
            })
            .collect();

        let configs = vec![
            json!({
                "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M26" },
                "modelId": "claude-sonnet-5-5",
                "label": "Claude Sonnet 5.5 (Medium)"
            }),
            json!({
                "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M28" },
                "modelId": "claude-opus-5-5",
                "label": "Claude Opus 5.5 (XHigh)"
            }),
            json!({
                "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M31" },
                "modelId": "gpt-5-max",
                "label": ""
            }),
            json!({
                "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M99" },
                "modelId": "gemini-4-argon-xhigh",
                "label": "Gemini 4 Argon (XHigh)"
            }),
            json!({
                "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M100" },
                "modelId": "gemini-4-pro-xhigh",
                "label": "Gemini 4 Pro (XHigh)"
            }),
        ];
        let aliases = build_model_alias_map(&configs);

        // Dynamic 3P pool "Claude Opus 5.5" must NOT steal Claude Sonnet or GPT
        assert_eq!(
            classify_model_pool_key("Claude Sonnet 5.5 (Medium)", &extra_rules, &aliases),
            "Claude & GPT"
        );
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M26", &extra_rules, &aliases),
            "Claude & GPT"
        );
        // Empty label still falls back to modelId ("gpt-5-max") -> Claude & GPT
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M31", &extra_rules, &aliases),
            "Claude & GPT"
        );
        // Genuine dedicated 3P pool still receives its own calls (both label & placeholder ID)
        assert_eq!(
            classify_model_pool_key("Claude Opus 5.5 (XHigh)", &extra_rules, &aliases),
            "Claude Opus 5.5"
        );
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M28", &extra_rules, &aliases),
            "Claude Opus 5.5"
        );
        // Dedicated Gemini pool placeholder ID resolves to Gemini 4 Argon
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M99", &extra_rules, &aliases),
            "Gemini 4 Argon"
        );
        // Shared effort tags (XHigh / Max) must never cause cross-pool misattribution
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M100", &extra_rules, &aliases),
            "Gemini"
        );
        assert_eq!(
            classify_model_pool_key("Gemini 4 Pro (Max)", &extra_rules, &aliases),
            "Gemini"
        );
    }
}
