//! Antigravity Local Hub / Language Server Quota Discovery, Normalization & Background Worker
//!
//! Reads official quota summaries (`GetUserStatus` + `RetrieveUserQuotaSummary`) over
//! strict loopback HTTP/1.1 with zero external HTTP/TLS crates and zero popup windows.
//! Supports all Antigravity subscription tiers (Free / Pro / Ultra 5x / Ultra 20x),
//! dedicated Pro Argon weekly pools, and adaptive 5h / weekly / monthly window compatibility.

use crate::config::home_dir;
use crate::quota_ledger::{AccountQuotaLedger, LocalCycleTotals, WindowAccountAttribution};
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
    pub window_kind: String, // "5h" | "weekly" | "monthly"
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
    pub pool_key: String,   // "Gemini" | "Claude & GPT" | "Argon" | "Carbon"
    pub pool_label: String, // Display name
    pub is_available: bool,
    pub has_5h: bool,
    pub has_long: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_window: Option<QuotaWindowBucket>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub long_window: Option<QuotaWindowBucket>,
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
}

fn is_argon_model_identifier(parts: &[&str]) -> bool {
    let text = parts.join(" ").to_ascii_lowercase();
    let has_argon = text.contains("argon")
        || text.contains("model_placeholder_m417")
        || text.contains("model_placeholder_m418")
        || text.contains("model_placeholder_m419")
        || text.contains("model_placeholder_m681");
    if (text.contains("hydrogen") || text.contains("gemini-flash-worker-agy")) && !has_argon {
        return false;
    }
    has_argon
}

fn is_carbon_model_identifier(parts: &[&str]) -> bool {
    let text = parts.join(" ").to_ascii_lowercase();
    let has_carbon = text.contains("carbon")
        || text.contains("model_placeholder_m690")
        || text.contains("model_placeholder_m691");
    if (text.contains("hydrogen") || text.contains("gemini-flash-worker-agy")) && !has_carbon {
        return false;
    }
    has_carbon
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

fn classify_bucket_window(bucket: &Value, now_ms: i64) -> &'static str {
    let w = bucket
        .get("window")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let id_and_name = format!(
        "{} {}",
        bucket.get("bucketId").and_then(|v| v.as_str()).unwrap_or(""),
        bucket
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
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
        return "5h";
    }
    if w.contains("month")
        || w == "30d"
        || id_and_name.contains("month")
        || id_and_name.contains("30d")
    {
        return "monthly";
    }
    if w == "weekly"
        || w == "7d"
        || w.contains("week")
        || id_and_name.contains("week")
        || id_and_name.contains("7d")
    {
        return "weekly";
    }

    if let Some(rms) = parse_iso_ms(bucket.get("resetTime").and_then(|v| v.as_str())) {
        let delta = rms - now_ms;
        if delta > 0 && delta <= 6 * 3600 * 1000 {
            return "5h";
        }
        if delta > 8 * 86_400_000 {
            return "monthly";
        }
    }
    "weekly"
}

fn classify_pool_identity(
    group_name: &str,
    group_desc: &str,
    bucket_id: &str,
    bucket_name: &str,
) -> (&'static str, &'static str) {
    let g_name_trim = group_name.trim();
    let g_desc_l = group_desc.to_ascii_lowercase();
    let primary = format!("{} {} {}", bucket_id, bucket_name, group_name);
    let primary_l = primary.to_ascii_lowercase();

    if primary_l.contains("carbon")
        || (g_desc_l.contains("carbon")
            && !g_desc_l.contains("flash")
            && !g_name_trim.eq_ignore_ascii_case("gemini models"))
    {
        return ("Carbon", "Gemini 4 Carbon");
    }
    if primary_l.contains("argon")
        || (g_desc_l.contains("argon")
            && !g_desc_l.contains("flash")
            && !g_name_trim.eq_ignore_ascii_case("gemini models"))
    {
        return ("Argon", "Gemini 4 Argon");
    }
    if is_third_party_text(&primary)
        || (!primary_l.contains("gemini") && is_third_party_text(group_desc))
    {
        return ("Claude & GPT", "Claude 与 GPT 模型");
    }
    ("Gemini", "Gemini 模型")
}

fn fractions_match(a: &NormalizedFraction, b: &NormalizedFraction) -> bool {
    if (a.remaining_fraction - b.remaining_fraction).abs() > 0.015 {
        return false;
    }
    if let (Some(ra), Some(rb)) = (a.reset_ms, b.reset_ms) {
        if (ra - rb).abs() > 120_000 {
            return false;
        }
    }
    true
}

fn make_window_bucket(norm: &NormalizedFraction, window_kind: &str) -> QuotaWindowBucket {
    let period_days = match window_kind {
        "weekly" => Some(7),
        "monthly" => Some(30),
        _ => None,
    };
    QuotaWindowBucket {
        window_kind: window_kind.to_string(),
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
    bucket_5h: Option<QuotaWindowBucket>,
    bucket_long: Option<QuotaWindowBucket>,
    fallback_5h: Option<QuotaWindowBucket>,
}

pub fn build_quota_pools(
    official_quota: Option<&Value>,
    client_configs: &[Value],
    now_ms: i64,
) -> Vec<QuotaPoolPayload> {
    let mut builders: HashMap<String, PoolBuilder> = HashMap::new();
    let ensure_pool = |map: &mut HashMap<String, PoolBuilder>, key: &str, label: &str| {
        map.entry(key.to_string()).or_insert_with(|| PoolBuilder {
            pool_key: key.to_string(),
            pool_label: label.to_string(),
            bucket_5h: None,
            bucket_long: None,
            fallback_5h: None,
        });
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
            let (pool_key, pool_label) = classify_pool_identity(g_name, g_desc, b_id, b_name);
            let win = classify_bucket_window(b, now_ms);
            ensure_pool(&mut builders, pool_key, pool_label);
            let builder = builders.get_mut(pool_key).unwrap();
            if win == "5h" {
                let candidate = make_window_bucket(&norm, "5h");
                if builder.bucket_5h.is_none() {
                    builder.bucket_5h = Some(candidate);
                } else if builder.bucket_long.is_none() {
                    let prev_rms = builder.bucket_5h.as_ref().and_then(|x| x.reset_ms).unwrap_or(0);
                    let next_rms = candidate.reset_ms.unwrap_or(0);
                    if prev_rms > 0 && next_rms > 0 && next_rms < prev_rms {
                        let mut moved = builder.bucket_5h.take().unwrap();
                        moved.window_kind = "weekly".to_string();
                        moved.period_days = Some(7);
                        builder.bucket_long = Some(moved);
                        builder.bucket_5h = Some(candidate);
                    } else {
                        builder.bucket_long = Some(make_window_bucket(&norm, "weekly"));
                    }
                }
            } else if builder.bucket_long.is_none() {
                builder.bucket_long = Some(make_window_bucket(&norm, win));
            }
        }
    }

    // Inspect clientModelConfigs for Pro Shape-3 fallback (divergent Argon/Carbon quotaInfo)
    // and for fallback when RetrieveUserQuotaSummary is unavailable.
    let mut sample_argon: Option<NormalizedFraction> = None;
    let mut sample_carbon: Option<NormalizedFraction> = None;
    let mut sample_std_gemini: Option<NormalizedFraction> = None;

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
        if is_third_party_text(&combined) {
            continue;
        }
        let parts = [raw_key, model_id, label];
        if is_carbon_model_identifier(&parts) {
            if sample_carbon.is_none() {
                sample_carbon = Some(norm);
            }
        } else if is_argon_model_identifier(&parts) {
            if sample_argon.is_none() {
                sample_argon = Some(norm);
            }
        } else if sample_std_gemini.is_none() {
            sample_std_gemini = Some(norm);
        }
    }

    let bucket_to_norm = |b: &QuotaWindowBucket| NormalizedFraction {
        remaining_fraction: b.remaining_fraction,
        remaining_pct: b.remaining_pct,
        remaining_int_pct: b.remaining_int_pct,
        used_pct: b.used_pct,
        reset_time: b.reset_time.clone(),
        reset_ms: b.reset_ms,
    };

    if !builders.contains_key("Argon") {
        if let Some(ref argon_q) = sample_argon {
            let gem = builders.get("Gemini");
            let has_baseline = sample_std_gemini.is_some()
                || gem.map_or(false, |g| g.bucket_5h.is_some() || g.bucket_long.is_some());
            let matches_shared = sample_std_gemini
                .as_ref()
                .map_or(false, |g| fractions_match(argon_q, g))
                || gem
                    .and_then(|g| g.bucket_5h.as_ref())
                    .map_or(false, |b| fractions_match(argon_q, &bucket_to_norm(b)))
                || gem
                    .and_then(|g| g.bucket_long.as_ref())
                    .map_or(false, |b| fractions_match(argon_q, &bucket_to_norm(b)));
            if has_baseline && !matches_shared {
                ensure_pool(&mut builders, "Argon", "Gemini 4 Argon");
                builders.get_mut("Argon").unwrap().bucket_long =
                    Some(make_window_bucket(argon_q, "weekly"));
            }
        }
    }

    if !builders.contains_key("Carbon") {
        if let Some(ref carbon_q) = sample_carbon {
            let gem = builders.get("Gemini");
            let arg = builders.get("Argon");
            let has_baseline = sample_std_gemini.is_some()
                || sample_argon.is_some()
                || gem.map_or(false, |g| g.bucket_5h.is_some() || g.bucket_long.is_some())
                || arg.map_or(false, |a| a.bucket_long.is_some());
            let matches_shared = sample_std_gemini
                .as_ref()
                .map_or(false, |g| fractions_match(carbon_q, g))
                || sample_argon
                    .as_ref()
                    .map_or(false, |a| fractions_match(carbon_q, a))
                || gem
                    .and_then(|g| g.bucket_5h.as_ref())
                    .map_or(false, |b| fractions_match(carbon_q, &bucket_to_norm(b)))
                || gem
                    .and_then(|g| g.bucket_long.as_ref())
                    .map_or(false, |b| fractions_match(carbon_q, &bucket_to_norm(b)))
                || arg
                    .and_then(|a| a.bucket_long.as_ref())
                    .map_or(false, |b| fractions_match(carbon_q, &bucket_to_norm(b)));
            if has_baseline && !matches_shared {
                ensure_pool(&mut builders, "Carbon", "Gemini 4 Carbon");
                builders.get_mut("Carbon").unwrap().bucket_long =
                    Some(make_window_bucket(carbon_q, "weekly"));
            }
        }
    }

    // Fallback: populate pools from clientModelConfigs when RetrieveUserQuotaSummary returned empty
    let has_dedicated_argon = builders.contains_key("Argon");
    let has_dedicated_carbon = builders.contains_key("Carbon");
    for cfg in client_configs {
        let raw_key = cfg
            .pointer("/modelOrAlias/model")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let model_id = cfg.get("modelId").and_then(|v| v.as_str()).unwrap_or("");
        let label = cfg.get("label").and_then(|v| v.as_str()).unwrap_or("");
        let combined = format!("{} {} {}", raw_key, model_id, label);
        let parts = [raw_key, model_id, label];
        let (pool_key, pool_label) = if is_third_party_text(&combined) {
            ("Claude & GPT", "Claude 与 GPT 模型")
        } else if has_dedicated_carbon && is_carbon_model_identifier(&parts) {
            ("Carbon", "Gemini 4 Carbon")
        } else if has_dedicated_argon && is_argon_model_identifier(&parts) {
            ("Argon", "Gemini 4 Argon")
        } else {
            ("Gemini", "Gemini 模型")
        };
        ensure_pool(&mut builders, pool_key, pool_label);
        let builder = builders.get_mut(pool_key).unwrap();
        if builder.bucket_5h.is_none() && builder.bucket_long.is_none() && builder.fallback_5h.is_none() {
            if let Some(q_info) = cfg.get("quotaInfo") {
                if let Some(norm) = normalize_quota_fraction(q_info, now_ms) {
                    let delta = norm.reset_ms.map(|r| r - now_ms).unwrap_or(0);
                    if pool_key == "Argon" || pool_key == "Carbon" || delta > 6 * 3600 * 1000 {
                        let win = if delta > 8 * 86_400_000 {
                            "monthly"
                        } else {
                            "weekly"
                        };
                        builder.bucket_long = Some(make_window_bucket(&norm, win));
                    } else {
                        builder.fallback_5h = Some(make_window_bucket(&norm, "5h"));
                    }
                }
            }
        }
    }

    // Ensure canonical left/right columns always exist
    ensure_pool(&mut builders, "Gemini", "Gemini 模型");
    ensure_pool(&mut builders, "Claude & GPT", "Claude 与 GPT 模型");

    let order = ["Gemini", "Claude & GPT", "Argon", "Carbon"];
    let mut pools = Vec::new();
    for key in order {
        if let Some(b) = builders.remove(key) {
            let short_w = b.bucket_5h.or(b.fallback_5h);
            let long_w = b.bucket_long;
            let is_avail = short_w.is_some() || long_w.is_some();
            pools.push(QuotaPoolPayload {
                pool_key: b.pool_key,
                pool_label: b.pool_label,
                is_available: is_avail,
                has_5h: short_w.is_some(),
                has_long: long_w.is_some(),
                short_window: short_w,
                long_window: long_w,
            });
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

        // 3. Optional account-scoped family-group usage tracking
        if self.track_account_usage {
            let has_argon = pools.iter().any(|p| p.pool_key == "Argon" && p.is_available);
            let has_carbon = pools.iter().any(|p| p.pool_key == "Carbon" && p.is_available);
            let mut win_starts: HashMap<String, i64> = HashMap::new();
            for p in &pools {
                if let Some(ref sw) = p.short_window {
                    let start = sw
                        .reset_ms
                        .map(|r| r - 5 * 3600 * 1000)
                        .unwrap_or(now_ms - 5 * 3600 * 1000);
                    win_starts.insert(format!("{}|5h", p.pool_key), start);
                }
                if let Some(ref lw) = p.long_window {
                    let span_ms = i64::from(lw.period_days.unwrap_or(7)) * 86_400_000;
                    let start = lw.reset_ms.map(|r| r - span_ms).unwrap_or(now_ms - span_ms);
                    win_starts.insert(format!("{}|{}", p.pool_key, lw.window_kind), start);
                }
            }
            let local_map = self.ledger.scan_local_cycle_usage(
                &self.conversations_dirs,
                &win_starts,
                now_ms,
                has_argon,
                has_carbon,
            );
            for p in &mut pools {
                if let Some(ref mut sw) = p.short_window {
                    let key = format!("{}|5h", p.pool_key);
                    let totals = local_map.get(&key).copied().unwrap_or(LocalCycleTotals::default());
                    let attr = self.ledger.observe_window(
                        &email,
                        &p.pool_key,
                        "5h",
                        sw.used_pct,
                        sw.reset_ms.unwrap_or(0),
                        totals,
                        now_ms,
                    );
                    sw.account_usage = Some(attr);
                }
                if let Some(ref mut lw) = p.long_window {
                    let key = format!("{}|{}", p.pool_key, lw.window_kind);
                    let totals = local_map.get(&key).copied().unwrap_or(LocalCycleTotals::default());
                    let attr = self.ledger.observe_window(
                        &email,
                        &p.pool_key,
                        &lw.window_kind,
                        lw.used_pct,
                        lw.reset_ms.unwrap_or(0),
                        totals,
                        now_ms,
                    );
                    lw.account_usage = Some(attr);
                }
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
        assert_eq!(pools[0].long_window.as_ref().unwrap().remaining_pct, 74.0);
        assert_eq!(pools[0].short_window.as_ref().unwrap().remaining_pct, 95.0);

        assert_eq!(pools[1].pool_key, "Claude & GPT");
        assert!(pools[1].has_5h && pools[1].has_long);

        assert_eq!(pools[2].pool_key, "Argon");
        assert!(!pools[2].has_5h && pools[2].has_long);
        assert_eq!(pools[2].long_window.as_ref().unwrap().remaining_pct, 0.0);
        assert_eq!(pools[2].long_window.as_ref().unwrap().used_pct, 100.0);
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
            "email": "floratina@gmail.com",
            "userTier": { "id": "g1-ultra-lite-tier", "name": "Google AI Ultra" },
            "planStatus": { "planInfo": { "planName": "Pro" } }
        });
        let info5 = format_account_tier_info(&u5);
        assert_eq!(info5.tier_badge, "Google AI Ultra · 5x");
        assert_eq!(info5.email_masked, "fl***na@gmail.com");

        let u20 = json!({
            "email": "ab@x.com",
            "userTier": { "id": "g1-ultra-tier", "name": "Google AI Ultra" }
        });
        let info20 = format_account_tier_info(&u20);
        assert_eq!(info20.tier_badge, "Google AI Ultra · 20x");
        assert_eq!(info20.email_masked, "a*@x.com");
    }
}
