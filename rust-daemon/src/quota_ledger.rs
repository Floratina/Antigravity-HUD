//! Account-Scoped Local Quota Cycle Ledger (for Family Group / Shared Pool Tracking)
//!
//! When `quota.trackAccountUsage` is enabled, this module:
//! 1. Incrementally scans local SQLite conversation `.db` files modified within the
//!    active quota cycle to compute exact local token and call counts per pool.
//! 2. Tracks official pool `usedPct` deltas across polls per `(account, pool, window, cycleReset)`:
//!    - Increases coinciding with local calls / recent local activity -> attributed to `selfUsedPct`.
//!    - Increases while local machine is idle -> attributed to `externalUsedPct` (family group / other devices).
//!    - Pre-existing usage when tracking starts -> isolated as `baselineUsedPct` to avoid misattribution.
//!    - Lease refunds (downward deltas within same cycle) -> reconciled against the most recent source.

use crate::config::{read_json_object_resilient, write_file_atomic_with_backup};
use crate::ls_log::file_mtime_ms_and_size;
use crate::protobuf::{parse_gen_metadata_row, parse_step_timing_meta};
use crate::sqlite_metrics::{is_cloned_from_other_session, now_epoch_ms};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const CYCLE_RESET_SHIFT_MS: i64 = 30 * 60 * 1000;
const LOCAL_ACTIVITY_GRACE_MS: i64 = 4 * 60 * 1000;
const DELTA_EPSILON_PCT: f64 = 0.05;
const PERSIST_MIN_INTERVAL_MS: u64 = 10_000;
const MAX_CACHED_DBS: usize = 160;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowAccountAttribution {
    pub self_used_pct: f64,
    pub external_used_pct: f64,
    pub baseline_used_pct: f64,
    pub local_tokens: u64,
    pub local_calls: u64,
    pub external_detected: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LedgerEntry {
    reset_ms: i64,
    baseline_used_pct: f64,
    self_used_pct: f64,
    external_used_pct: f64,
    last_official_used_pct: f64,
    last_local_calls: u64,
    last_local_tokens: u64,
    last_delta_source: String,
    last_local_activity_ms: i64,
    last_external_activity_ms: i64,
    updated_at_ms: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLedger {
    schema_version: u32,
    accounts: BTreeMap<String, BTreeMap<String, LedgerEntry>>,
}

#[derive(Clone, Debug)]
struct LocalStepUsage {
    ts_ms: i64,
    model_name: String,
    tokens: u64,
}

#[derive(Clone, Debug)]
struct CachedDbUsage {
    sig: String,
    steps: Vec<LocalStepUsage>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct LocalCycleTotals {
    pub tokens: u64,
    pub calls: u64,
}

#[derive(Clone, Debug)]
pub struct PoolMatchRule {
    pub pool_key: String,
    pub keywords: Vec<String>,
}

pub fn classify_model_pool_key(
    model_name: &str,
    extra_rules: &[PoolMatchRule],
    model_aliases: &HashMap<String, String>,
) -> String {
    let norm = model_name.trim().to_ascii_lowercase();
    // Resolve opaque internal IDs (e.g. MODEL_PLACEHOLDER_M26) to readable names from
    // clientModelConfigs before running unified pool classification.
    let lower = model_aliases
        .get(&norm)
        .map(|resolved| resolved.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or(norm);

    for rule in extra_rules {
        if rule
            .keywords
            .iter()
            .any(|kw| !kw.is_empty() && lower.contains(kw))
        {
            return rule.pool_key.clone();
        }
    }
    if lower.contains("claude")
        || lower.contains("anthropic")
        || lower.contains("sonnet")
        || lower.contains("opus")
        || lower.contains("haiku")
        || lower.contains("fable")
        || lower.contains("gpt")
        || lower.contains("openai")
        || lower.contains("oss")
        || lower.contains("3p")
    {
        return "Claude & GPT".to_string();
    }
    "Gemini".to_string()
}

fn round1(v: f64) -> f64 {
    if !v.is_finite() || v <= 0.0 {
        0.0
    } else {
        (v.clamp(0.0, 100.0) * 10.0).round() / 10.0
    }
}

fn read_db_step_usages(db_path: &Path, cascade_id: &str) -> Option<Vec<LocalStepUsage>> {
    let norm_cid = cascade_id.trim().to_ascii_lowercase();
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(db_path, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(120));

    let mut step_ts_ms: HashMap<i64, i64> = HashMap::new();
    let mut cloned_steps: HashMap<i64, bool> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT idx, metadata FROM steps WHERE step_type = 15")
            .ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?)))
            .ok()?;
        for row in rows.flatten() {
            let (idx, meta) = row;
            let tm = parse_step_timing_meta(idx, meta.as_deref());
            if is_cloned_from_other_session(&tm.origin_cascade_id, &norm_cid) {
                cloned_steps.insert(idx, true);
                continue;
            }
            let ts_ns = tm
                .finished_gen_ns
                .or(tm.completed_ns)
                .or(tm.created_ns)
                .unwrap_or(0);
            if ts_ns > 0 {
                let ms = (ts_ns / 1_000_000) as i64;
                step_ts_ms.insert(idx, ms);
                if tm.orig_step_idx != idx {
                    step_ts_ms.insert(tm.orig_step_idx, ms);
                }
            }
        }
    }

    let mut out = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC")
            .ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?)))
            .ok()?;
        for row in rows.flatten() {
            let (idx, data) = row;
            let Some(bytes) = data else { continue };
            let item = parse_gen_metadata_row(idx, &bytes);
            if item.in_tok == 0 && item.cache_read == 0 && item.out_tok == 0 {
                continue;
            }
            let is_cloned = item
                .step_indices
                .iter()
                .any(|si| cloned_steps.contains_key(si))
                || (item.max_step_idx >= 0 && cloned_steps.contains_key(&item.max_step_idx));
            if is_cloned {
                continue;
            }
            let mut ts_ms = 0i64;
            for &si in &item.step_indices {
                if let Some(&ms) = step_ts_ms.get(&si) {
                    ts_ms = ts_ms.max(ms);
                }
            }
            if ts_ms == 0 && item.max_step_idx >= 0 {
                if let Some(&ms) = step_ts_ms.get(&item.max_step_idx) {
                    ts_ms = ms;
                }
            }
            if ts_ms == 0 {
                continue;
            }
            let tokens = item
                .in_tok
                .saturating_add(item.cache_write)
                .saturating_add(item.cache_read)
                .saturating_add(item.out_tok);
            out.push(LocalStepUsage {
                ts_ms,
                model_name: item.model_name,
                tokens,
            });
        }
    }
    Some(out)
}

pub struct AccountQuotaLedger {
    ledger_path: PathBuf,
    data: PersistedLedger,
    db_cache: HashMap<PathBuf, CachedDbUsage>,
    dirty: bool,
    last_persist_ms: u64,
}

impl AccountQuotaLedger {
    pub fn new(ledger_path: PathBuf) -> Self {
        let data = match read_json_object_resilient(&ledger_path) {
            Ok(val) => serde_json::from_value::<PersistedLedger>(val).unwrap_or_else(|_| {
                PersistedLedger {
                    schema_version: 1,
                    accounts: BTreeMap::new(),
                }
            }),
            Err(_) => PersistedLedger {
                schema_version: 1,
                accounts: BTreeMap::new(),
            },
        };
        Self {
            ledger_path,
            data,
            db_cache: HashMap::new(),
            dirty: false,
            last_persist_ms: 0,
        }
    }

    pub fn scan_local_cycle_usage(
        &mut self,
        conversations_dirs: &[PathBuf],
        window_starts_by_key: &HashMap<String, i64>,
        now_ms: i64,
        extra_rules: &[PoolMatchRule],
        model_aliases: &HashMap<String, String>,
    ) -> HashMap<String, LocalCycleTotals> {
        let mut totals: HashMap<String, LocalCycleTotals> = HashMap::new();
        let min_start_ms = window_starts_by_key.values().copied().min().unwrap_or(now_ms);

        for dir in conversations_dirs {
            let Ok(entries) = fs::read_dir(dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|s| s.to_str()) != Some("db") {
                    continue;
                }
                let Some((mtime_ms, size)) = file_mtime_ms_and_size(&path) else {
                    continue;
                };
                // Skip conversations untouched since before the earliest active cycle window
                if (mtime_ms as i64) < min_start_ms.saturating_sub(60_000) {
                    continue;
                }
                let wal_path = path.with_extension("db-wal");
                let wal_sig = match file_mtime_ms_and_size(&wal_path) {
                    Some((wm, ws)) => format!("{}:{}", wm, ws),
                    None => "0:0".to_string(),
                };
                let sig = format!("{}:{}|{}", mtime_ms, size, wal_sig);

                let need_parse = self
                    .db_cache
                    .get(&path)
                    .map_or(true, |cached| cached.sig != sig);
                if need_parse {
                    let cid = path
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_string();
                    if let Some(steps) = read_db_step_usages(&path, &cid) {
                        if self.db_cache.len() >= MAX_CACHED_DBS {
                            self.db_cache.clear();
                        }
                        self.db_cache.insert(path.clone(), CachedDbUsage { sig, steps });
                    }
                }

                if let Some(cached) = self.db_cache.get(&path) {
                    for st in &cached.steps {
                        if st.ts_ms < min_start_ms || st.ts_ms > now_ms + 60_000 {
                            continue;
                        }
                        let pool = classify_model_pool_key(&st.model_name, extra_rules, model_aliases);
                        for (win_key, &win_start) in window_starts_by_key {
                            if let Some((k_pool, _)) = win_key.split_once('|') {
                                if k_pool == pool && st.ts_ms >= win_start {
                                    let entry = totals.entry(win_key.clone()).or_default();
                                    entry.tokens = entry.tokens.saturating_add(st.tokens);
                                    entry.calls = entry.calls.saturating_add(1);
                                }
                            }
                        }
                    }
                }
            }
        }

        totals
    }

    pub fn observe_window(
        &mut self,
        account_key: &str,
        pool_key: &str,
        window_kind: &str,
        official_used_pct: f64,
        reset_ms: i64,
        local_totals: LocalCycleTotals,
        now_ms: i64,
    ) -> WindowAccountAttribution {
        let acct = account_key.trim().to_ascii_lowercase();
        let acct_id = if acct.is_empty() {
            "__default__".to_string()
        } else {
            acct
        };
        let bucket_key = format!("{}|{}", pool_key, window_kind);
        let safe_used = official_used_pct.clamp(0.0, 100.0);

        let acct_map = self.data.accounts.entry(acct_id).or_default();
        let mut mutated = false;

        let is_new_or_reset = match acct_map.get(&bucket_key) {
            None => true,
            Some(prev) => {
                let reset_shifted = prev.reset_ms > 0
                    && reset_ms > 0
                    && (reset_ms - prev.reset_ms).abs() > CYCLE_RESET_SHIFT_MS;
                let hard_cycle_drop =
                    prev.last_official_used_pct >= 20.0 && safe_used <= 2.0 && reset_ms > prev.reset_ms;
                reset_shifted || hard_cycle_drop
            }
        };

        if is_new_or_reset {
            let entry = LedgerEntry {
                reset_ms,
                baseline_used_pct: if safe_used >= DELTA_EPSILON_PCT {
                    safe_used
                } else {
                    0.0
                },
                self_used_pct: 0.0,
                external_used_pct: 0.0,
                last_official_used_pct: safe_used,
                last_local_calls: local_totals.calls,
                last_local_tokens: local_totals.tokens,
                last_delta_source: String::new(),
                last_local_activity_ms: if local_totals.calls > 0 { now_ms } else { 0 },
                last_external_activity_ms: if local_totals.calls == 0 && safe_used >= 0.5 {
                    now_ms
                } else {
                    0
                },
                updated_at_ms: now_ms,
            };
            acct_map.insert(bucket_key.clone(), entry);
            mutated = true;
        } else if let Some(entry) = acct_map.get_mut(&bucket_key) {
            if reset_ms > 0 && entry.reset_ms == 0 {
                entry.reset_ms = reset_ms;
                mutated = true;
            }

            let delta_calls = local_totals.calls.saturating_sub(entry.last_local_calls);
            let delta_tokens = local_totals.tokens.saturating_sub(entry.last_local_tokens);
            if delta_calls > 0 || delta_tokens > 0 {
                entry.last_local_activity_ms = now_ms;
                entry.last_local_calls = local_totals.calls;
                entry.last_local_tokens = local_totals.tokens;
                mutated = true;
            } else if local_totals.calls < entry.last_local_calls {
                entry.last_local_calls = local_totals.calls;
                entry.last_local_tokens = local_totals.tokens;
                mutated = true;
            }

            let delta_pct = safe_used - entry.last_official_used_pct;
            if delta_pct >= DELTA_EPSILON_PCT {
                let recent_local = delta_calls > 0
                    || delta_tokens > 0
                    || (entry.last_local_activity_ms > 0
                        && now_ms >= entry.last_local_activity_ms
                        && now_ms - entry.last_local_activity_ms <= LOCAL_ACTIVITY_GRACE_MS);
                if recent_local {
                    entry.self_used_pct = (entry.self_used_pct + delta_pct).min(100.0);
                    entry.last_delta_source = "self".to_string();
                } else {
                    entry.external_used_pct = (entry.external_used_pct + delta_pct).min(100.0);
                    entry.last_delta_source = "external".to_string();
                    entry.last_external_activity_ms = now_ms;
                }
                entry.last_official_used_pct = safe_used;
                entry.updated_at_ms = now_ms;
                mutated = true;
            } else if delta_pct <= -DELTA_EPSILON_PCT {
                let mut refund = -delta_pct;
                let order = if entry.last_delta_source == "external" {
                    ["external", "self", "baseline"]
                } else {
                    ["self", "external", "baseline"]
                };
                for slot in order {
                    if refund <= 1e-6 {
                        break;
                    }
                    let target = match slot {
                        "self" => &mut entry.self_used_pct,
                        "external" => &mut entry.external_used_pct,
                        _ => &mut entry.baseline_used_pct,
                    };
                    let take = (*target).min(refund);
                    *target = (*target - take).max(0.0);
                    refund -= take;
                }
                entry.last_official_used_pct = safe_used;
                entry.updated_at_ms = now_ms;
                mutated = true;
            }

            // Clamp total attribution so it never exceeds official_used_pct
            let sum = entry.self_used_pct + entry.external_used_pct + entry.baseline_used_pct;
            if sum > safe_used + 0.05 {
                let mut excess = sum - safe_used;
                for target in [
                    &mut entry.external_used_pct,
                    &mut entry.self_used_pct,
                    &mut entry.baseline_used_pct,
                ] {
                    let cut = (*target).min(excess);
                    *target = (*target - cut).max(0.0);
                    excess -= cut;
                    if excess <= 1e-6 {
                        break;
                    }
                }
                mutated = true;
            }
        }

        if mutated {
            self.dirty = true;
        }

        let e = acct_map.get(&bucket_key).unwrap();
        let ext_detected = e.external_used_pct >= 0.1 || e.last_external_activity_ms > 0;
        WindowAccountAttribution {
            self_used_pct: round1(e.self_used_pct),
            external_used_pct: round1(e.external_used_pct),
            baseline_used_pct: round1(e.baseline_used_pct),
            local_tokens: local_totals.tokens,
            local_calls: local_totals.calls,
            external_detected: ext_detected,
        }
    }

    pub fn persist_if_needed(&mut self, force: bool) {
        if !self.dirty {
            return;
        }
        let now = now_epoch_ms();
        if !force && self.last_persist_ms > 0 && now.saturating_sub(self.last_persist_ms) < PERSIST_MIN_INTERVAL_MS {
            return;
        }
        self.data.schema_version = 1;
        if let Ok(serialized) = serde_json::to_string_pretty(&self.data) {
            let full = format!("{}\n", serialized);
            if write_file_atomic_with_backup(&self.ledger_path, full.as_bytes()).is_ok() {
                self.dirty = false;
                self.last_persist_ms = now;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn test_alias_resolution_and_dedicated_pool_classification() {
        let mut aliases = HashMap::new();
        aliases.insert(
            "model_placeholder_m26".to_string(),
            "Claude Sonnet 5.5 (Medium) claude-sonnet-5-5".to_string(),
        );
        aliases.insert(
            "model_placeholder_m28".to_string(),
            "Claude Opus 5.5 (XHigh) claude-opus-5-5".to_string(),
        );
        aliases.insert(
            "model_placeholder_m99".to_string(),
            "Gemini 4 Argon (XHigh) gemini-4-argon".to_string(),
        );

        let rules = vec![
            PoolMatchRule {
                pool_key: "Claude Opus 5.5".into(),
                keywords: vec!["opus".into()],
            },
            PoolMatchRule {
                pool_key: "Gemini 4 Argon".into(),
                keywords: vec!["argon".into()],
            },
            PoolMatchRule {
                pool_key: "Gemini 4 Neon".into(),
                keywords: vec!["neon".into()],
            },
        ];

        // Placeholder IDs resolve to readable names before unified pool classification
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M26", &rules, &aliases),
            "Claude & GPT"
        );
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M28", &rules, &aliases),
            "Claude Opus 5.5"
        );
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M99", &rules, &aliases),
            "Gemini 4 Argon"
        );
        assert_eq!(
            classify_model_pool_key("MODEL_PLACEHOLDER_M27", &rules, &aliases),
            "Gemini"
        );

        // Direct model labels: dedicated 3P and Gemini pools match without stealing sibling models
        assert_eq!(
            classify_model_pool_key("Claude Sonnet 5.5 (Medium)", &rules, &aliases),
            "Claude & GPT"
        );
        assert_eq!(
            classify_model_pool_key("Claude Opus 5.5 (High)", &rules, &aliases),
            "Claude Opus 5.5"
        );
        assert_eq!(
            classify_model_pool_key("Gemini 4 Neon (High)", &rules, &aliases),
            "Gemini 4 Neon"
        );
        assert_eq!(
            classify_model_pool_key("Gemini 4 Pro (XHigh)", &rules, &aliases),
            "Gemini"
        );
    }

    #[test]
    fn test_ledger_self_vs_external_and_refund_attribution() {
        let tmp_path = env::temp_dir().join(format!(
            "agy_hud_ledger_test_{}.json",
            std::process::id()
        ));
        let _ = fs::remove_file(&tmp_path);

        let mut ledger = AccountQuotaLedger::new(tmp_path.clone());
        let reset1 = 2_000_000_000_000i64;
        let t0 = 1_999_900_000_000i64;

        // 1. Cold start with 10% already used before tracking enabled -> isolated as baseline
        let a0 = ledger.observe_window(
            "user@example.com",
            "Gemini",
            "weekly",
            10.0,
            reset1,
            LocalCycleTotals { tokens: 0, calls: 0 },
            t0,
        );
        assert_eq!(a0.baseline_used_pct, 10.0);
        assert_eq!(a0.self_used_pct, 0.0);
        assert_eq!(a0.external_used_pct, 0.0);
        assert!(a0.external_detected);

        // 2. Local call occurs (+4.5%) -> attributed to self
        let a1 = ledger.observe_window(
            "user@example.com",
            "Gemini",
            "weekly",
            14.5,
            reset1,
            LocalCycleTotals {
                tokens: 80_000,
                calls: 2,
            },
            t0 + 60_000,
        );
        assert_eq!(a1.self_used_pct, 4.5);
        assert_eq!(a1.external_used_pct, 0.0);
        assert_eq!(a1.local_tokens, 80_000);
        assert_eq!(a1.local_calls, 2);

        // 3. Machine idle for 10 min, pool jumps +6.0% -> attributed to external/family group
        let a2 = ledger.observe_window(
            "user@example.com",
            "Gemini",
            "weekly",
            20.5,
            reset1,
            LocalCycleTotals {
                tokens: 80_000,
                calls: 2,
            },
            t0 + 11 * 60_000,
        );
        assert_eq!(a2.self_used_pct, 4.5);
        assert_eq!(a2.external_used_pct, 6.0);
        assert_eq!(a2.baseline_used_pct, 10.0);

        // 4. Lease refund drops pool by -1.5% -> reconciles against latest source (external)
        let a3 = ledger.observe_window(
            "user@example.com",
            "Gemini",
            "weekly",
            19.0,
            reset1,
            LocalCycleTotals {
                tokens: 80_000,
                calls: 2,
            },
            t0 + 12 * 60_000,
        );
        assert_eq!(a3.self_used_pct, 4.5);
        assert_eq!(a3.external_used_pct, 4.5);

        // 5. New cycle reset clears all previous counters
        let reset2 = reset1 + 7 * 86_400_000;
        let a4 = ledger.observe_window(
            "user@example.com",
            "Gemini",
            "weekly",
            0.0,
            reset2,
            LocalCycleTotals { tokens: 0, calls: 0 },
            t0 + 20 * 60_000,
        );
        assert_eq!(a4.self_used_pct, 0.0);
        assert_eq!(a4.external_used_pct, 0.0);
        assert_eq!(a4.baseline_used_pct, 0.0);

        ledger.persist_if_needed(true);
        assert!(tmp_path.exists());
        let _ = fs::remove_file(&tmp_path);
        let _ = fs::remove_file(crate::config::backup_path_for(&tmp_path));
    }
}
