//! Incremental Conversation SQLite Metrics Reader
//!
//! Aligned with end-to-end request throughput (TPS), side-question/fork clone filtering,
//! and automatic compaction (Checkpoint) accounting & post-compaction context estimation.

use crate::config::ActiveConfig;
use crate::ls_log::{file_mtime_ms_and_size, read_recent_ls_retry_info};
use crate::protobuf::{
    CheckpointStepInfo, GenMetadataItem, STEP_STATUS_CANCELED, STEP_STATUS_CLEARED,
    STEP_STATUS_DONE, STEP_STATUS_ERROR, STEP_STATUS_INTERRUPTED, extract_step_origin_cascade_id,
    extract_step_start_ms, extract_step17_message, extract_user_step_sig, is_cancel_text,
    parse_checkpoint_step_info, parse_gen_metadata_row, parse_step_timing_meta,
    sanitize_step7_error_details,
};
use crate::ssh_remote::{RemoteSessionState, StepRowData};
use regex_lite::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_METRICS_CACHE_SIZE: usize = 30;
const MIN_SPEED_DURATION_NS: i128 = 500_000_000;
const MIN_MEAN_OUTPUT_TOKENS: u64 = 50;
const TTFT_CONSISTENCY_TOLERANCE_SEC: f64 = 0.01;

pub fn is_cloned_from_other_session(origin_cid: &str, norm_cid: &str) -> bool {
    !origin_cid.is_empty() && !norm_cid.is_empty() && origin_cid != norm_cid
}

#[derive(Clone, Debug)]
pub struct StepTimingRecord {
    pub status: i64,
    pub created_ns: Option<i128>,
    pub finished_gen_ns: Option<i128>,
    pub completed_ns: Option<i128>,
}

pub fn apply_step_timing_and_speed(item: &mut GenMetadataItem, timing: Option<&StepTimingRecord>) {
    item.step_status = timing.map(|t| t.status).unwrap_or(0);
    item.step_tps = None;
    item.speed_eligible = false;
    item.ttft_eligible = false;
    item.speed_reason = "";

    let (dur_ns_opt, explicit_status_reason) = if let Some(t) = timing {
        let status_reason = match t.status {
            STEP_STATUS_CANCELED => Some("canceled"),
            STEP_STATUS_ERROR => Some("error"),
            STEP_STATUS_INTERRUPTED => Some("interrupted"),
            STEP_STATUS_DONE | STEP_STATUS_CLEARED => None,
            _ => Some("incomplete_or_invalid_timing"),
        };
        let end_ns = if t.status == STEP_STATUS_CLEARED {
            t.finished_gen_ns
        } else {
            t.finished_gen_ns.or(t.completed_ns)
        };
        let delta_ns = match (t.created_ns, end_ns) {
            (Some(s), Some(e)) if s > 0 && e > s => Some(e - s),
            _ => None,
        };
        (delta_ns, status_reason)
    } else {
        let fallback_ns = if item.tot_dur.is_finite() && item.tot_dur > 0.0 {
            Some((item.tot_dur * 1e9).round() as i128)
        } else {
            None
        };
        (fallback_ns, None)
    };

    let dur_sec = dur_ns_opt
        .map(|ns| (ns as f64) / 1e9)
        .unwrap_or(if item.tot_dur.is_finite() && item.tot_dur > 0.0 {
            item.tot_dur
        } else {
            0.0
        });
    item.e2e_dur = dur_sec;

    if let Some(reason) = explicit_status_reason {
        item.speed_reason = reason;
        return;
    }

    let Some(delta_ns) = dur_ns_opt else {
        item.speed_reason = "incomplete_or_invalid_timing";
        return;
    };
    if delta_ns <= 0 {
        item.speed_reason = "incomplete_or_invalid_timing";
        return;
    }

    let total_dur_sec = (delta_ns as f64) / 1e9;
    item.e2e_dur = total_dur_sec;

    if item.has_ttft && item.ttft >= 0.0 && item.ttft <= total_dur_sec + TTFT_CONSISTENCY_TOLERANCE_SEC {
        item.ttft_eligible = true;
    }

    if delta_ns < MIN_SPEED_DURATION_NS {
        item.speed_reason = "short_timing";
        return;
    }
    if item.has_ttft && item.ttft > total_dur_sec + TTFT_CONSISTENCY_TOLERANCE_SEC {
        item.speed_reason = "inconsistent_timing";
        return;
    }

    let tps = (item.out_tok as f64) / total_dur_sec;
    item.step_tps = Some(tps);
    if item.out_tok < MIN_MEAN_OUTPUT_TOKENS {
        item.speed_eligible = false;
        item.speed_reason = "short_sample";
    } else {
        item.speed_eligible = true;
        item.speed_reason = "";
    }
}

fn find_step_timing<'a>(
    item: &GenMetadataItem,
    step_timings: &'a HashMap<i64, StepTimingRecord>,
) -> Option<&'a StepTimingRecord> {
    let mut found = None;
    for &si in &item.step_indices {
        if let Some(rec) = step_timings.get(&si) {
            found = Some(rec);
        }
    }
    if found.is_none() && item.max_step_idx >= 0 {
        found = step_timings.get(&item.max_step_idx);
    }
    found
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn is_valid_uuid(cid: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^[0-9a-f-]{36}$").unwrap());
    re.is_match(cid.trim())
}

pub fn get_db_signature(cascade_id: &str, conversations_dir: &Path) -> Option<String> {
    let db_path = conversations_dir.join(format!("{}.db", cascade_id));
    let (db_ms, db_size) = file_mtime_ms_and_size(&db_path)?;
    let wal_path = conversations_dir.join(format!("{}.db-wal", cascade_id));
    let wal_sig = match file_mtime_ms_and_size(&wal_path) {
        Some((w_ms, w_size)) => format!("{}:{}", w_ms, w_size),
        None => "0:0".to_string(),
    };
    Some(format!("{}:{}|{}", db_ms, db_size, wal_sig))
}

fn js_round(x: f64) -> i64 {
    if !x.is_finite() || x <= 0.0 {
        0
    } else {
        (x + 0.5).floor() as i64
    }
}

fn round_fixed_1(x: f64) -> f64 {
    if !x.is_finite() || x <= 0.0 {
        0.0
    } else {
        let s = format!("{:.1}", x);
        s.parse::<f64>().unwrap_or(0.0)
    }
}

fn round_fixed_2(x: f64) -> f64 {
    if !x.is_finite() || x <= 0.0 {
        0.0
    } else {
        let s = format!("{:.2}", x);
        s.parse::<f64>().unwrap_or(0.0)
    }
}

pub fn fmt_tok(n: u64) -> String {
    if n == 0 {
        return "0".to_string();
    }
    if n >= 1_000_000 {
        return format!("{:.2}M", (n as f64) / 1_000_000.0);
    }
    if n >= 10_000 {
        return format!("{}k", js_round((n as f64) / 1000.0));
    }
    if n >= 1_000 {
        return format!("{:.1}k", (n as f64) / 1000.0);
    }
    n.to_string()
}

pub fn format_context_limit_label(tokens: u64) -> String {
    if tokens == 0 {
        return "0k".to_string();
    }
    if tokens >= 1_000_000 {
        if tokens == 1_000_000 || tokens == 1_048_576 {
            return "1M".to_string();
        }
        let s = format!("{:.2}", (tokens as f64) / 1_000_000.0);
        let trimmed = s.trim_end_matches('0').trim_end_matches('.');
        return format!("{}M", trimmed);
    }
    format!("{}k", js_round((tokens as f64) / 1000.0))
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
    out
}

fn format_turn_model_name(gens: &[&GenMetadataItem]) -> String {
    let mut models: Vec<&str> = Vec::new();
    for g in gens {
        let m = g.model_name.as_str();
        if !m.is_empty() && !models.contains(&m) {
            models.push(m);
        }
    }
    if models.is_empty() {
        return String::new();
    }
    if models.len() == 1 {
        return models[0].to_string();
    }
    let first = models[0];
    let mut last = models[models.len() - 1].to_string();
    if first.len() >= 12 && first[..12].eq_ignore_ascii_case("orchestrator") {
        static ORCH_SUFFIX_RE: OnceLock<Regex> = OnceLock::new();
        let re = ORCH_SUFFIX_RE.get_or_init(|| Regex::new(r"(?i)\s*\(Orchestrator\)\s*$").unwrap());
        last = re.replace(&last, "").trim().to_string();
    }
    if !last.is_empty() && last != first {
        format!("{} → {}", first, last)
    } else {
        first.to_string()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSummary {
    pub turn_index: i64,
    pub start_step_idx: i64,
    pub end_step_idx: i64,
    pub min_gen_idx: i64,
    pub max_gen_idx: i64,
    pub steps: usize,
    pub model: String,
    pub last_ctx: u64,
    pub ctx_str: String,
    pub prompt_tok: u64,
    pub prompt_str: String,
    pub out_tok: u64,
    pub out_str: String,
    pub in_tok: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub think_tok: u64,
    pub resp_tok: u64,
    pub stream_dur: f64,
    pub tot_dur: f64,
    pub tps: Option<i64>,
    pub e2e_tps: Option<f64>,
    pub context_limit: u64,
    pub limit_str: String,
    pub ctx_pct: i64,
    pub cache_rate: String,
    pub badge_text: String,
    pub badge_html: String,
    pub badge_title: String,
}

pub fn build_turn_summaries(
    valid: &[GenMetadataItem],
    user_step_idxs: &[i64],
    manual_lim: u64,
    fallback_lim: u64,
) -> Vec<TurnSummary> {
    if valid.is_empty() || !valid.iter().any(|it| it.max_step_idx >= 0) {
        return Vec::new();
    }

    let mut buckets: BTreeMap<i64, Vec<&GenMetadataItem>> = BTreeMap::new();
    for item in valid {
        let si = item.max_step_idx;
        if si < 0 {
            continue;
        }
        let mut lo: isize = 0;
        let mut hi: isize = (user_step_idxs.len() as isize) - 1;
        let mut found_idx: i64 = -1;
        while lo <= hi {
            let mid = lo + (hi - lo) / 2;
            if user_step_idxs[mid as usize] <= si {
                found_idx = mid as i64;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        buckets.entry(found_idx).or_default().push(item);
    }

    let mut turns = Vec::with_capacity(buckets.len());
    for (k, gens) in buckets {
        if gens.is_empty() {
            continue;
        }
        let start_step_idx = if k >= 0 {
            user_step_idxs[k as usize]
        } else {
            -1
        };
        let end_step_idx = if (k + 1) >= 0 && ((k + 1) as usize) < user_step_idxs.len() {
            user_step_idxs[(k + 1) as usize] - 1
        } else {
            -1
        };

        let mut in_tok_sum: u64 = 0;
        let mut cache_write_sum: u64 = 0;
        let mut cache_read_sum: u64 = 0;
        let mut out_tok_sum: u64 = 0;
        let mut think_tok_sum: u64 = 0;
        let mut resp_tok_sum: u64 = 0;
        let mut stream_sum: f64 = 0.0;
        let mut tot_dur_sum: f64 = 0.0;
        let mut eligible_out_sum: u64 = 0;
        let mut eligible_dur_sum: f64 = 0.0;
        let mut measured_out_sum: u64 = 0;
        let mut measured_dur_sum: f64 = 0.0;
        let mut native_max_ctx: u64 = 0;

        for g in &gens {
            in_tok_sum += g.in_tok;
            cache_write_sum += g.cache_write;
            cache_read_sum += g.cache_read;
            out_tok_sum += g.out_tok;
            think_tok_sum += g.think_tok;
            resp_tok_sum += g.resp_tok;
            stream_sum += g.stream;
            let step_dur = if g.e2e_dur > 0.0 { g.e2e_dur } else { g.tot_dur };
            tot_dur_sum += step_dur;
            if g.speed_eligible && g.e2e_dur > 0.0 {
                eligible_out_sum += g.out_tok;
                eligible_dur_sum += g.e2e_dur;
            }
            if g.step_tps.is_some() && g.e2e_dur > 0.0 {
                measured_out_sum += g.out_tok;
                measured_dur_sum += g.e2e_dur;
            }
            if g.max_ctx > 0 {
                native_max_ctx = g.max_ctx;
            }
        }

        let first_g = gens[0];
        let last_g = gens[gens.len() - 1];
        let last_ctx = last_g.ctx;
        let context_limit = if manual_lim > 0 {
            manual_lim
        } else if native_max_ctx > 0 {
            native_max_ctx
        } else {
            fallback_lim
        };
        let eff_tps_opt = if eligible_dur_sum > 0.0 {
            Some((eligible_out_sum as f64) / eligible_dur_sum)
        } else if measured_dur_sum > 0.0 {
            Some((measured_out_sum as f64) / measured_dur_sum)
        } else {
            None
        };
        let tps = eff_tps_opt.map(js_round);
        let e2e_tps = eff_tps_opt.map(round_fixed_1);
        let total_prompt_turn = in_tok_sum + cache_write_sum + cache_read_sum;
        let model = format_turn_model_name(&gens);
        let cache_rate = if total_prompt_turn > 0 {
            format!("{:.1}%", ((cache_read_sum as f64) / (total_prompt_turn as f64)) * 100.0)
        } else {
            "0.0%".to_string()
        };
        let ctx_str = fmt_tok(last_ctx);
        let out_str = fmt_tok(out_tok_sum);
        let limit_str = format_context_limit_label(context_limit);
        let ctx_pct = if context_limit > 0 {
            js_round(((last_ctx as f64) / (context_limit as f64)) * 100.0)
        } else {
            0
        };

        let mut badge_parts = Vec::new();
        if !model.is_empty() {
            badge_parts.push(model.clone());
        }
        if let Some(t_val) = tps {
            badge_parts.push(format!("{} t/s", t_val));
        }
        badge_parts.push(format!("In {}", fmt_tok(in_tok_sum + cache_read_sum)));
        badge_parts.push(format!("Out {}", out_str));
        badge_parts.push(format!("Cache {}", cache_rate));
        let badge_text = badge_parts.join(" · ");

        let badge_html = format!(
            "{}{}<span>Out {}</span><span class=\"ag-sep\">·</span><span>Cache {}</span>",
            if model.is_empty() {
                String::new()
            } else {
                format!(
                    "<span class=\"ag-turn-model\">{}</span><span class=\"ag-sep\">·</span>",
                    escape_html(&model)
                )
            },
            if let Some(t_val) = tps {
                format!("<span>{} t/s</span><span class=\"ag-sep\">·</span>", t_val)
            } else {
                String::new()
            },
            out_str,
            cache_rate
        );
        let badge_title = format!(
            "Ctx {}/{} ({}%) · {} 步 · {:.1}s",
            ctx_str,
            limit_str,
            ctx_pct,
            gens.len(),
            tot_dur_sum
        );

        turns.push(TurnSummary {
            turn_index: if k >= 0 { k + 1 } else { 0 },
            start_step_idx,
            end_step_idx,
            min_gen_idx: first_g.idx,
            max_gen_idx: last_g.idx,
            steps: gens.len(),
            model,
            last_ctx,
            ctx_str,
            prompt_tok: total_prompt_turn,
            prompt_str: fmt_tok(total_prompt_turn),
            out_tok: out_tok_sum,
            out_str,
            in_tok: in_tok_sum,
            cache_write: cache_write_sum,
            cache_read: cache_read_sum,
            think_tok: think_tok_sum,
            resp_tok: resp_tok_sum,
            stream_dur: round_fixed_1(stream_sum),
            tot_dur: round_fixed_1(tot_dur_sum),
            tps,
            e2e_tps,
            context_limit,
            limit_str,
            ctx_pct,
            cache_rate,
            badge_text,
            badge_html,
            badge_title,
        });
    }

    turns
}

#[derive(Clone)]
struct IncrementalState {
    row_count: usize,
    max_idx: i64,
    raw_row_idxs: Vec<i64>,
    user_steps_count: usize,
    last_user_step_idx: i64,
    last_user_step_sig: String,
    total_steps_count: usize,
    max_step_idx_all: i64,
    last_checkpoint_idx: i64,
    last_gen_sig: String,
    items: Vec<GenMetadataItem>,
    valid_items: Vec<GenMetadataItem>,
    total_in: u64,
    total_cache_write: u64,
    total_cache: u64,
    total_out: u64,
    total_think: u64,
    total_resp: u64,
}

struct CachedPayloadEntry {
    sig: String,
    payload: Value,
}

pub enum MetricsParseOutcome {
    Ready(Value),
    TransientError { cached: Option<Value> },
}

pub struct MetricsReader {
    cache_order: VecDeque<String>,
    metrics_cache: HashMap<String, CachedPayloadEntry>,
    inc_order: VecDeque<String>,
    inc_map: HashMap<String, IncrementalState>,
}

impl MetricsReader {
    pub fn new() -> Self {
        Self {
            cache_order: VecDeque::new(),
            metrics_cache: HashMap::new(),
            inc_order: VecDeque::new(),
            inc_map: HashMap::new(),
        }
    }

    fn set_cache(&mut self, key: String, sig: String, payload: Value) {
        self.cache_order.retain(|k| k != &key);
        self.cache_order.push_back(key.clone());
        self.metrics_cache.insert(key, CachedPayloadEntry { sig, payload });
        while self.cache_order.len() > MAX_METRICS_CACHE_SIZE {
            if let Some(oldest) = self.cache_order.pop_front() {
                self.metrics_cache.remove(&oldest);
                self.inc_map.remove(&oldest);
                self.inc_order.retain(|k| k != &oldest);
            }
        }
    }

    fn set_inc(&mut self, key: String, state: IncrementalState) {
        self.inc_order.retain(|k| k != &key);
        self.inc_order.push_back(key.clone());
        self.inc_map.insert(key, state);
        while self.inc_order.len() > MAX_METRICS_CACHE_SIZE {
            if let Some(oldest) = self.inc_order.pop_front() {
                self.inc_map.remove(&oldest);
            }
        }
    }

    pub fn parse_local_conversation(
        &mut self,
        cascade_id: &str,
        conversations_dir: &Path,
        cfg: &ActiveConfig,
        ls_log_file: Option<&Path>,
        ls_sig: &str,
    ) -> Option<MetricsParseOutcome> {
        if !is_valid_uuid(cascade_id) {
            return None;
        }
        let db_path = conversations_dir.join(format!("{}.db", cascade_id));
        let cache_key = db_path.to_string_lossy().into_owned();
        let Some(raw_db_sig) = get_db_signature(cascade_id, conversations_dir) else {
            return Some(MetricsParseOutcome::Ready(json!({
                "cid": cascade_id,
                "cascadeId": cascade_id,
                "hasData": false
            })));
        };

        let sig = build_full_session_sig(&raw_db_sig, cfg, ls_sig);
        if let Some(cached) = self.metrics_cache.get(&cache_key) {
            if cached.sig == sig {
                return Some(MetricsParseOutcome::Ready(cached.payload.clone()));
            }
        }

        let prev_cached = self.metrics_cache.get(&cache_key).map(|c| c.payload.clone());
        match self.read_local_sqlite_snapshot(cascade_id, &db_path, &cache_key) {
            Ok(None) => {
                self.inc_map.remove(&cache_key);
                let empty = json!({
                    "cid": cascade_id,
                    "cascadeId": cascade_id,
                    "hasData": false,
                    "sig": sig
                });
                self.set_cache(cache_key, sig, empty.clone());
                Some(MetricsParseOutcome::Ready(empty))
            }
            Ok(Some(snap)) => {
                let payload = assemble_metrics_payload(cascade_id, &sig, snap, cfg, ls_log_file);
                self.set_cache(cache_key, sig, payload.clone());
                Some(MetricsParseOutcome::Ready(payload))
            }
            Err(_) => Some(MetricsParseOutcome::TransientError { cached: prev_cached }),
        }
    }

    pub fn parse_remote_conversation(
        &mut self,
        cascade_id: &str,
        remote: &RemoteSessionState,
        cfg: &ActiveConfig,
    ) -> Option<MetricsParseOutcome> {
        if !is_valid_uuid(cascade_id) {
            return None;
        }
        let norm_cid = cascade_id.trim().to_ascii_lowercase();
        let cache_key = format!("ssh://{}/{}", remote.host, cascade_id);
        let sig = build_full_session_sig(&remote.sig, cfg, "");
        if let Some(cached) = self.metrics_cache.get(&cache_key) {
            if cached.sig == sig {
                return Some(MetricsParseOutcome::Ready(cached.payload.clone()));
            }
        }

        if remote.meta_cnt == 0 || remote.meta_max_idx < 0 {
            self.inc_map.remove(&cache_key);
            let empty = json!({
                "cid": cascade_id,
                "cascadeId": cascade_id,
                "hasData": false,
                "sig": sig
            });
            self.set_cache(cache_key, sig, empty.clone());
            return Some(MetricsParseOutcome::Ready(empty));
        }

        let mut step_timings: HashMap<i64, StepTimingRecord> = HashMap::new();
        for sr in &remote.step15_rows {
            let tm = parse_step_timing_meta(sr.idx, sr.metadata.as_deref());
            if is_cloned_from_other_session(&tm.origin_cascade_id, &norm_cid) {
                continue;
            }
            let rec = StepTimingRecord {
                status: sr.status,
                created_ns: tm.created_ns,
                finished_gen_ns: tm.finished_gen_ns,
                completed_ns: tm.completed_ns,
            };
            step_timings.insert(sr.idx, rec.clone());
            if tm.orig_step_idx != sr.idx {
                step_timings.insert(tm.orig_step_idx, rec);
            }
        }

        let mut raw_row_idxs = Vec::with_capacity(remote.all_gen_rows.len());
        let mut items = Vec::with_capacity(remote.all_gen_rows.len());
        let mut valid_items = Vec::new();
        let mut total_in = 0u64;
        let mut total_cache_write = 0u64;
        let mut total_cache = 0u64;
        let mut total_out = 0u64;
        let mut total_think = 0u64;
        let mut total_resp = 0u64;

        for (idx, bytes) in &remote.all_gen_rows {
            raw_row_idxs.push(*idx);
            let mut p = parse_gen_metadata_row(*idx, bytes);
            if is_cloned_from_other_session(&p.origin_cascade_id, &norm_cid) {
                continue;
            }
            let timing = find_step_timing(&p, &step_timings);
            apply_step_timing_and_speed(&mut p, timing);
            total_in += p.in_tok;
            total_cache_write += p.cache_write;
            total_cache += p.cache_read;
            total_out += p.out_tok;
            total_think += p.think_tok;
            total_resp += p.resp_tok;
            if p.ctx > 0 || p.out_tok > 0 {
                valid_items.push(p.clone());
            }
            items.push(p);
        }

        let last_user_step_idx = remote.user_step_idxs.last().copied().unwrap_or(-1);
        let last_user_step_sig = match &remote.last_user_meta {
            Some((meta, plen)) => extract_user_step_sig(last_user_step_idx, meta.as_deref(), *plen),
            None => String::new(),
        };

        let mut checkpoints: Vec<CheckpointStepInfo> = Vec::new();
        for cp in &remote.cp_rows {
            let parsed = parse_checkpoint_step_info(
                cp.idx,
                cp.status,
                cp.metadata.as_deref(),
                cp.step_payload.as_deref(),
            );
            if !is_cloned_from_other_session(&parsed.origin_cascade_id, &norm_cid) {
                checkpoints.push(parsed);
            }
        }
        let last_cp = checkpoints
            .iter()
            .rev()
            .find(|c| c.status == STEP_STATUS_DONE)
            .cloned()
            .or_else(|| {
                remote.last_cp_row.as_ref().and_then(|cp| {
                    let parsed = parse_checkpoint_step_info(
                        cp.idx,
                        cp.status,
                        cp.metadata.as_deref(),
                        cp.step_payload.as_deref(),
                    );
                    (!is_cloned_from_other_session(&parsed.origin_cascade_id, &norm_cid))
                        .then_some(parsed)
                })
            });
        let last_cp_idx = last_cp.as_ref().map(|c| c.idx).unwrap_or(-1);

        let inc = IncrementalState {
            row_count: remote.meta_cnt,
            max_idx: remote.meta_max_idx,
            raw_row_idxs,
            user_steps_count: remote.user_step_idxs.len(),
            last_user_step_idx,
            last_user_step_sig,
            total_steps_count: remote.step_cnt,
            max_step_idx_all: remote.step_max_idx,
            last_checkpoint_idx: last_cp_idx,
            last_gen_sig: remote.last_gen_sig.clone(),
            items,
            valid_items,
            total_in,
            total_cache_write,
            total_cache,
            total_out,
            total_think,
            total_resp,
        };
        self.set_inc(cache_key.clone(), inc.clone());

        let snap = DbQuerySnapshot {
            user_step_idxs: remote.user_step_idxs.clone(),
            last_checkpoint: last_cp,
            checkpoints,
            active_step_rows: remote.active_step_rows.clone(),
            last_model_step_row: remote.last_model_step_row.clone(),
            latest_non_user_step: remote.latest_non_user_step.clone(),
            raw_turn_steps: remote.raw_turn_steps,
            inc,
        };
        let payload = assemble_metrics_payload(cascade_id, &sig, snap, cfg, None);
        self.set_cache(cache_key, sig, payload.clone());
        Some(MetricsParseOutcome::Ready(payload))
    }

    fn read_local_sqlite_snapshot(
        &mut self,
        cascade_id: &str,
        db_path: &Path,
        cache_key: &str,
    ) -> Result<Option<DbQuerySnapshot>, rusqlite::Error> {
        let norm_cid = cascade_id.trim().to_ascii_lowercase();
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(db_path, flags)?;
        let _ = conn.busy_timeout(Duration::from_millis(200));

        let (row_count, max_idx): (usize, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(MAX(idx), -1) FROM gen_metadata",
            [],
            |r| Ok((r.get::<_, i64>(0)?.max(0) as usize, r.get::<_, i64>(1)?)),
        )?;
        if row_count == 0 || max_idx < 0 {
            return Ok(None);
        }

        let mut user_step_idxs = Vec::new();
        let mut saw_cloned_steps = false;
        {
            let mut stmt =
                conn.prepare("SELECT idx, metadata FROM steps WHERE step_type = 14 ORDER BY idx ASC")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?))
            })?;
            for r in rows {
                let (idx, meta) = r?;
                let ocid = extract_step_origin_cascade_id(meta.as_deref());
                if is_cloned_from_other_session(&ocid, &norm_cid) {
                    saw_cloned_steps = true;
                    continue;
                }
                user_step_idxs.push(idx);
            }
        }
        let user_steps_count = user_step_idxs.len();
        let last_user_step_idx = user_step_idxs.last().copied().unwrap_or(-1);

        let last_user_step_sig = if last_user_step_idx >= 0 {
            let meta_row: Option<(Option<Vec<u8>>, i64)> = conn
                .query_row(
                    "SELECT metadata, COALESCE(length(step_payload), 0) FROM steps WHERE idx = ?1",
                    [last_user_step_idx],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            match meta_row {
                Some((meta, plen)) => {
                    extract_user_step_sig(last_user_step_idx, meta.as_deref(), plen.max(0) as usize)
                }
                None => String::new(),
            }
        } else {
            String::new()
        };

        let (raw_total_steps_count, max_step_idx_all): (usize, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(MAX(idx), -1) FROM steps",
            [],
            |r| Ok((r.get::<_, i64>(0)?.max(0) as usize, r.get::<_, i64>(1)?)),
        )?;

        let mut step_timings: HashMap<i64, StepTimingRecord> = HashMap::new();
        let mut raw_turn_steps: usize = 0;
        {
            let mut stmt = conn.prepare(
                "SELECT idx, status, metadata FROM steps WHERE step_type = 15 ORDER BY idx ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<Vec<u8>>>(2)?,
                ))
            })?;
            for r in rows {
                let (idx, status, meta) = r?;
                let tm = parse_step_timing_meta(idx, meta.as_deref());
                if is_cloned_from_other_session(&tm.origin_cascade_id, &norm_cid) {
                    saw_cloned_steps = true;
                    continue;
                }
                if idx > last_user_step_idx {
                    raw_turn_steps += 1;
                }
                let rec = StepTimingRecord {
                    status,
                    created_ns: tm.created_ns,
                    finished_gen_ns: tm.finished_gen_ns,
                    completed_ns: tm.completed_ns,
                };
                step_timings.insert(idx, rec.clone());
                if tm.orig_step_idx != idx {
                    step_timings.insert(tm.orig_step_idx, rec);
                }
            }
        }

        let mut checkpoints: Vec<CheckpointStepInfo> = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT idx, status, metadata, step_payload FROM steps WHERE step_type = 23 ORDER BY idx ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<Vec<u8>>>(2)?,
                    r.get::<_, Option<Vec<u8>>>(3)?,
                ))
            })?;
            for r in rows {
                let (idx, status, meta, sp) = r?;
                let cp = parse_checkpoint_step_info(idx, status, meta.as_deref(), sp.as_deref());
                if is_cloned_from_other_session(&cp.origin_cascade_id, &norm_cid) {
                    saw_cloned_steps = true;
                    continue;
                }
                checkpoints.push(cp);
            }
        }
        let last_checkpoint = checkpoints
            .iter()
            .rev()
            .find(|c| c.status == STEP_STATUS_DONE)
            .cloned();
        let last_checkpoint_idx = last_checkpoint.as_ref().map(|c| c.idx).unwrap_or(-1);

        let mut active_step_rows = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT idx, step_type, status, metadata, COALESCE(length(step_payload), 0) FROM steps WHERE status IN (1, 2, 8, 9, 11) ORDER BY idx DESC LIMIT 20",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(StepRowData {
                    idx: r.get(0)?,
                    step_type: r.get(1)?,
                    status: r.get(2)?,
                    error_details: None,
                    step_payload: None,
                    metadata: r.get(3)?,
                    plen: r.get::<_, i64>(4)?.max(0) as usize,
                })
            })?;
            for r in rows {
                let row = r?;
                let ocid = extract_step_origin_cascade_id(row.metadata.as_deref());
                if is_cloned_from_other_session(&ocid, &norm_cid) {
                    saw_cloned_steps = true;
                    continue;
                }
                active_step_rows.push(row);
                if active_step_rows.len() >= 10 {
                    break;
                }
            }
        }

        let mut last_model_step_row = None;
        {
            let mut stmt = conn.prepare(
                "SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type IN (15, 17, 23) ORDER BY idx DESC LIMIT 32",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(StepRowData {
                    idx: r.get(0)?,
                    step_type: r.get(1)?,
                    status: r.get(2)?,
                    error_details: r.get(3)?,
                    step_payload: r.get(4)?,
                    metadata: r.get(5)?,
                    plen: 0,
                })
            })?;
            for r in rows {
                let row = r?;
                let ocid = extract_step_origin_cascade_id(row.metadata.as_deref());
                if is_cloned_from_other_session(&ocid, &norm_cid) {
                    saw_cloned_steps = true;
                    continue;
                }
                last_model_step_row = Some(row);
                break;
            }
        }

        let mut latest_non_user_step = None;
        {
            let mut stmt = conn.prepare(
                "SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type != 14 ORDER BY idx DESC LIMIT 32",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(StepRowData {
                    idx: r.get(0)?,
                    step_type: r.get(1)?,
                    status: r.get(2)?,
                    error_details: r.get(3)?,
                    step_payload: r.get(4)?,
                    metadata: r.get(5)?,
                    plen: 0,
                })
            })?;
            for r in rows {
                let row = r?;
                let ocid = extract_step_origin_cascade_id(row.metadata.as_deref());
                if is_cloned_from_other_session(&ocid, &norm_cid) {
                    saw_cloned_steps = true;
                    continue;
                }
                latest_non_user_step = Some(row);
                break;
            }
        }

        let total_steps_count = if saw_cloned_steps {
            let mut own_cnt: usize = 0;
            let mut stmt = conn.prepare("SELECT metadata FROM steps")?;
            let rows = stmt.query_map([], |r| r.get::<_, Option<Vec<u8>>>(0))?;
            for r in rows {
                let meta = r?;
                let ocid = extract_step_origin_cascade_id(meta.as_deref());
                if !is_cloned_from_other_session(&ocid, &norm_cid) {
                    own_cnt += 1;
                }
            }
            own_cnt
        } else {
            raw_total_steps_count
        };

        let last_gen_sig = conn
            .query_row(
                "SELECT COALESCE(size, 0), COALESCE(length(data), 0) FROM gen_metadata WHERE idx = ?1",
                [max_idx],
                |r| Ok(format!("{}:{}:{}", max_idx, r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()?
            .unwrap_or_default();

        let mut inc = self.inc_map.get(cache_key).cloned();
        if let Some(ref prev) = inc {
            let invalid = row_count < prev.row_count
                || max_idx < prev.max_idx
                || total_steps_count < prev.total_steps_count
                || max_step_idx_all < prev.max_step_idx_all
                || user_steps_count < prev.user_steps_count
                || last_user_step_idx < prev.last_user_step_idx
                || last_checkpoint_idx < prev.last_checkpoint_idx
                || (last_user_step_idx == prev.last_user_step_idx
                    && last_user_step_sig != prev.last_user_step_sig)
                || (row_count == prev.row_count
                    && max_idx == prev.max_idx
                    && last_gen_sig != prev.last_gen_sig)
                || (last_user_step_idx != prev.last_user_step_idx
                    && user_steps_count <= prev.user_steps_count);
            if invalid {
                inc = None;
            }
        }

        if let Some(mut cur_inc) = inc.take() {
            let start_idx = cur_inc.max_idx;
            let mut stmt =
                conn.prepare("SELECT idx, data FROM gen_metadata WHERE idx >= ?1 ORDER BY idx ASC")?;
            let mut delta_rows = Vec::new();
            let rows = stmt.query_map([start_idx], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?.unwrap_or_default()))
            })?;
            for r in rows {
                delta_rows.push(r?);
            }

            while cur_inc.raw_row_idxs.last().map_or(false, |&idx| idx >= start_idx) {
                cur_inc.raw_row_idxs.pop();
            }
            while cur_inc.items.last().map_or(false, |it| it.idx >= start_idx) {
                if let Some(popped) = cur_inc.items.pop() {
                    cur_inc.total_in = cur_inc.total_in.saturating_sub(popped.in_tok);
                    cur_inc.total_cache_write = cur_inc.total_cache_write.saturating_sub(popped.cache_write);
                    cur_inc.total_cache = cur_inc.total_cache.saturating_sub(popped.cache_read);
                    cur_inc.total_out = cur_inc.total_out.saturating_sub(popped.out_tok);
                    cur_inc.total_think = cur_inc.total_think.saturating_sub(popped.think_tok);
                    cur_inc.total_resp = cur_inc.total_resp.saturating_sub(popped.resp_tok);
                }
            }
            while cur_inc
                .valid_items
                .last()
                .map_or(false, |it| it.idx >= start_idx)
            {
                cur_inc.valid_items.pop();
            }

            if cur_inc.raw_row_idxs.len() + delta_rows.len() == row_count {
                for (r_idx, r_data) in delta_rows {
                    cur_inc.raw_row_idxs.push(r_idx);
                    let p = parse_gen_metadata_row(r_idx, &r_data);
                    if is_cloned_from_other_session(&p.origin_cascade_id, &norm_cid) {
                        continue;
                    }
                    cur_inc.total_in += p.in_tok;
                    cur_inc.total_cache_write += p.cache_write;
                    cur_inc.total_cache += p.cache_read;
                    cur_inc.total_out += p.out_tok;
                    cur_inc.total_think += p.think_tok;
                    cur_inc.total_resp += p.resp_tok;
                    if p.ctx > 0 || p.out_tok > 0 {
                        cur_inc.valid_items.push(p.clone());
                    }
                    cur_inc.items.push(p);
                }
                cur_inc.row_count = row_count;
                cur_inc.max_idx = max_idx;
                cur_inc.user_steps_count = user_steps_count;
                cur_inc.last_user_step_idx = last_user_step_idx;
                cur_inc.last_user_step_sig = last_user_step_sig.clone();
                cur_inc.total_steps_count = total_steps_count;
                cur_inc.max_step_idx_all = max_step_idx_all;
                cur_inc.last_checkpoint_idx = last_checkpoint_idx;
                cur_inc.last_gen_sig = last_gen_sig.clone();
                inc = Some(cur_inc);
            }
        }

        let mut final_inc = if let Some(ready_inc) = inc {
            ready_inc
        } else {
            let mut stmt = conn.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?.unwrap_or_default()))
            })?;
            let mut raw_row_idxs = Vec::with_capacity(row_count);
            let mut items = Vec::with_capacity(row_count);
            let mut valid_items = Vec::new();
            let mut total_in = 0u64;
            let mut total_cache_write = 0u64;
            let mut total_cache = 0u64;
            let mut total_out = 0u64;
            let mut total_think = 0u64;
            let mut total_resp = 0u64;

            for r in rows {
                let (r_idx, r_data) = r?;
                raw_row_idxs.push(r_idx);
                let p = parse_gen_metadata_row(r_idx, &r_data);
                if is_cloned_from_other_session(&p.origin_cascade_id, &norm_cid) {
                    continue;
                }
                total_in += p.in_tok;
                total_cache_write += p.cache_write;
                total_cache += p.cache_read;
                total_out += p.out_tok;
                total_think += p.think_tok;
                total_resp += p.resp_tok;
                if p.ctx > 0 || p.out_tok > 0 {
                    valid_items.push(p.clone());
                }
                items.push(p);
            }

            IncrementalState {
                row_count,
                max_idx,
                raw_row_idxs,
                user_steps_count,
                last_user_step_idx,
                last_user_step_sig,
                total_steps_count,
                max_step_idx_all,
                last_checkpoint_idx,
                last_gen_sig,
                items,
                valid_items,
                total_in,
                total_cache_write,
                total_cache,
                total_out,
                total_think,
                total_resp,
            }
        };

        // Always refresh per-step end-to-end timing and speed against the latest `steps` snapshot
        for it in &mut final_inc.items {
            let timing = find_step_timing(it, &step_timings);
            apply_step_timing_and_speed(it, timing);
        }
        for it in &mut final_inc.valid_items {
            let timing = find_step_timing(it, &step_timings);
            apply_step_timing_and_speed(it, timing);
        }

        drop(conn);
        self.set_inc(cache_key.to_string(), final_inc.clone());

        Ok(Some(DbQuerySnapshot {
            user_step_idxs,
            last_checkpoint,
            checkpoints,
            active_step_rows,
            last_model_step_row,
            latest_non_user_step,
            raw_turn_steps,
            inc: final_inc,
        }))
    }
}

struct DbQuerySnapshot {
    user_step_idxs: Vec<i64>,
    last_checkpoint: Option<CheckpointStepInfo>,
    checkpoints: Vec<CheckpointStepInfo>,
    active_step_rows: Vec<StepRowData>,
    last_model_step_row: Option<StepRowData>,
    latest_non_user_step: Option<StepRowData>,
    raw_turn_steps: usize,
    inc: IncrementalState,
}

fn build_full_session_sig(raw_db_sig: &str, cfg: &ActiveConfig, ls_sig: &str) -> String {
    let base = format!(
        "{}|lim:{}:{}|cm:{}",
        raw_db_sig,
        cfg.manual_context_limit,
        cfg.fallback_context_limit,
        cfg.telemetry_cache_mode
    );
    if ls_sig.is_empty() {
        base
    } else {
        format!("{}|ls:{}", base, ls_sig)
    }
}

fn assemble_metrics_payload(
    cascade_id: &str,
    sig: &str,
    snap: DbQuerySnapshot,
    cfg: &ActiveConfig,
    ls_log_file: Option<&Path>,
) -> Value {
    let inc = &snap.inc;
    let valid = &inc.valid_items;
    if valid.is_empty() {
        return json!({
            "cid": cascade_id,
            "cascadeId": cascade_id,
            "hasData": false,
            "sig": sig
        });
    }

    let last_user_step_idx = inc.last_user_step_idx;
    let turn_slice: Vec<&GenMetadataItem> =
        if last_user_step_idx >= 0 && valid.iter().any(|it| it.max_step_idx >= 0) {
            let mut rev_slice = Vec::new();
            for it in valid.iter().rev() {
                if it.max_step_idx > last_user_step_idx {
                    rev_slice.push(it);
                } else if it.max_step_idx >= 0 {
                    break;
                }
            }
            rev_slice.reverse();
            rev_slice
        } else if snap.raw_turn_steps > 0 {
            let skip = valid.len().saturating_sub(snap.raw_turn_steps);
            valid.iter().skip(skip).collect()
        } else {
            Vec::new()
        };

    let turn_steps = turn_slice.len();
    let mut turn_out = 0u64;
    let mut turn_think = 0u64;
    let mut turn_resp = 0u64;
    let mut turn_dur = 0.0f64;
    for g in &turn_slice {
        turn_out += g.out_tok;
        turn_think += g.think_tok;
        turn_resp += g.resp_tok;
        turn_dur += if g.e2e_dur > 0.0 { g.e2e_dur } else { g.tot_dur };
    }

    // Aggregate session weighted average TPS & average TTFT (excluding compaction / short / invalid steps)
    let mut speed_out_sum: u64 = 0;
    let mut speed_dur_sum: f64 = 0.0;
    let mut speed_sample_count: usize = 0;
    let mut ttft_sum: f64 = 0.0;
    let mut ttft_sample_count: usize = 0;
    let mut covered_step_idxs: HashSet<i64> = HashSet::new();

    for it in &inc.items {
        for &si in &it.step_indices {
            covered_step_idxs.insert(si);
        }
        if it.max_step_idx >= 0 {
            covered_step_idxs.insert(it.max_step_idx);
        }
    }
    for g in valid {
        if g.speed_eligible && g.e2e_dur > 0.0 {
            speed_out_sum += g.out_tok;
            speed_dur_sum += g.e2e_dur;
            speed_sample_count += 1;
        }
        if g.ttft_eligible {
            ttft_sum += g.ttft;
            ttft_sample_count += 1;
        }
    }
    let session_avg_tps: Option<f64> = if speed_dur_sum > 0.0 {
        Some((speed_out_sum as f64) / speed_dur_sum)
    } else {
        None
    };
    let session_avg_ttft: Option<f64> = if ttft_sample_count > 0 {
        Some(ttft_sum / (ttft_sample_count as f64))
    } else {
        None
    };

    // Merge automatic compaction (Checkpoint, step_type=23) token usage into session totals
    // while keeping them strictly excluded from average TPS / TTFT and regular turns.
    let mut cp_in: u64 = 0;
    let mut cp_cw: u64 = 0;
    let mut cp_cr: u64 = 0;
    let mut cp_out: u64 = 0;
    let mut cp_think: u64 = 0;
    let mut cp_resp: u64 = 0;
    let mut compaction_count: usize = 0;
    for cp in &snap.checkpoints {
        if cp.has_usage && !covered_step_idxs.contains(&cp.idx) {
            cp_in += cp.in_tok;
            cp_cw += cp.cache_write;
            cp_cr += cp.cache_read;
            cp_out += cp.out_tok;
            cp_think += cp.think_tok;
            cp_resp += cp.resp_tok;
            compaction_count += 1;
        }
    }

    let session_total_in = inc.total_in + cp_in;
    let session_total_cache_write = inc.total_cache_write + cp_cw;
    let session_total_cache = inc.total_cache + cp_cr;
    let session_total_out = inc.total_out + cp_out;
    let session_total_think = inc.total_think + cp_think;
    let session_total_resp = inc.total_resp + cp_resp;
    let session_total_calls = valid.len() + compaction_count;

    let last = &valid[valid.len() - 1];
    let mut native_context_limit = if last.max_ctx > 0 { last.max_ctx } else { 0 };
    if native_context_limit == 0 {
        if let Some(found) = valid.iter().rev().find(|it| it.max_ctx > 0) {
            native_context_limit = found.max_ctx;
        }
    }
    if native_context_limit == 0 {
        if let Some(found) = inc.items.iter().rev().find(|it| it.max_ctx > 0) {
            native_context_limit = found.max_ctx;
        }
    }

    let context_limit_tokens = if cfg.manual_context_limit > 0 {
        cfg.manual_context_limit
    } else if native_context_limit > 0 {
        native_context_limit
    } else {
        cfg.fallback_context_limit
    };

    let last_step_tps_opt = last.step_tps;
    let display_tps_int: Option<i64> = last_step_tps_opt.map(js_round);
    let step_tps_rounded: Option<f64> = last_step_tps_opt.map(round_fixed_1);
    let session_avg_tps_rounded: Option<f64> = session_avg_tps.map(round_fixed_1);
    let session_avg_ttft_rounded: Option<f64> = session_avg_ttft.map(round_fixed_2);
    let last_tot_dur = if last.e2e_dur > 0.0 {
        last.e2e_dur
    } else {
        last.tot_dur
    };

    let ctx_pct = if context_limit_tokens > 0 {
        js_round(((last.ctx as f64) / (context_limit_tokens as f64)) * 100.0)
    } else {
        0
    };

    let last_cache_rate = if last.ctx > 0 {
        format!("{:.1}", ((last.cache_read as f64) / (last.ctx as f64)) * 100.0)
    } else {
        "0.0".to_string()
    };
    let total_prompt = session_total_in + session_total_cache_write + session_total_cache;
    let session_cache_rate = if total_prompt > 0 {
        format!("{:.1}", ((session_total_cache as f64) / (total_prompt as f64)) * 100.0)
    } else {
        "0.0".to_string()
    };

    let limit_k_str = format_context_limit_label(context_limit_tokens);

    let compacted_pending = snap.last_checkpoint.as_ref().map_or(false, |cp| {
        if last.max_step_idx >= 0 {
            cp.idx > last.max_step_idx
        } else {
            cp.cp_meta_idx > last.idx
        }
    });
    let compact_summary_kb = match snap.last_checkpoint.as_ref() {
        Some(cp) if compacted_pending && cp.summary_bytes > 0 => {
            round_fixed_1((cp.summary_bytes as f64) / 1024.0)
        }
        _ => 0.0,
    };

    // Post-compaction context estimation (aligned with usage-monitor):
    // Inherit pre-compaction 5 static channels (scaled to real API tokenization) + compaction summary output tokens.
    let (compacted_static_ctx, compacted_summary_tok, compacted_ctx, compacted_ctx_pct) =
        if compacted_pending {
            if let Some(cp) = snap.last_checkpoint.as_ref() {
                let static_base = valid
                    .iter()
                    .rev()
                    .find(|g| g.static_ctx_tok > 0 && (g.max_step_idx < 0 || g.max_step_idx < cp.idx))
                    .or_else(|| valid.iter().rev().find(|g| g.static_ctx_tok > 0))
                    .map(|g| g.static_ctx_tok)
                    .unwrap_or(0);
                let summary_tok = if cp.resp_tok > 0 {
                    cp.resp_tok
                } else if cp.out_tok > 0 {
                    cp.out_tok
                } else if cp.summary_bytes > 0 {
                    ((cp.summary_bytes as u64) + 2) / 3
                } else {
                    0
                };
                let est_ctx = static_base + summary_tok;
                let est_pct = if est_ctx > 0 && context_limit_tokens > 0 {
                    js_round(((est_ctx as f64) / (context_limit_tokens as f64)) * 100.0).min(100)
                } else {
                    0
                };
                (static_base, summary_tok, est_ctx, est_pct)
            } else {
                (0, 0, 0, 0)
            }
        } else {
            (0, 0, 0, 0)
        };

    let effective_ctx_for_remain = if compacted_pending && compacted_ctx > 0 {
        compacted_ctx
    } else {
        last.ctx
    };
    let remain_ctx = context_limit_tokens.saturating_sub(effective_ctx_for_remain);
    let effective_ctx_pct = if compacted_pending && compacted_ctx > 0 {
        compacted_ctx_pct
    } else {
        ctx_pct
    };
    let ctx_class = if effective_ctx_pct >= 90 {
        "ag-ctx-crit"
    } else if effective_ctx_pct >= 75 {
        "ag-ctx-warn"
    } else {
        "ag-ctx-ok"
    };

    let active_compact_row = snap.active_step_rows.iter().find(|r| r.step_type == 23);
    let compacting_now = active_compact_row.is_some();
    let non_user_active: Vec<&StepRowData> = snap
        .active_step_rows
        .iter()
        .filter(|r| r.step_type != 14 && (last.max_step_idx < 0 || r.idx > last.max_step_idx))
        .collect();
    let generating_pending = compacting_now || !non_user_active.is_empty();
    let latest_active_row = active_compact_row.or_else(|| non_user_active.first().copied());

    let pending_kind = match latest_active_row {
        None => "idle",
        Some(r) if r.step_type == 23 => "compact",
        Some(r) if r.step_type == 15 => "llm",
        Some(_) => "tool",
    };
    let pending_step_idx = latest_active_row.map(|r| r.idx).unwrap_or(-1);
    let pending_started_at_ms = latest_active_row
        .map(|r| extract_step_start_ms(r.metadata.as_deref()))
        .unwrap_or(0);
    let pending_payload_len = latest_active_row.map(|r| r.plen).unwrap_or(0);

    let latest_any_gen = inc.items.last();
    let mut tail_retry_err_count: u32 = 0;
    let mut tail_retry_err_msg = String::new();
    for it in inc.items.iter().rev() {
        if it.err_code == 1
            && !it.err_msg.is_empty()
            && (it.max_step_idx < 0 || it.max_step_idx >= last_user_step_idx)
        {
            tail_retry_err_count += 1;
            if tail_retry_err_msg.is_empty() {
                tail_retry_err_msg = it.err_msg.clone();
            }
        } else {
            break;
        }
    }

    let step17_in_tail = snap.latest_non_user_step.as_ref().map_or(false, |s| {
        s.step_type == 17
            && (last_user_step_idx < 0 || s.idx >= last_user_step_idx)
            && (last.max_step_idx < 0 || s.idx > last.max_step_idx)
    });
    let step17_raw_msg = if step17_in_tail {
        snap.latest_non_user_step
            .as_ref()
            .map(|s| extract_step17_message(s.step_payload.as_deref(), s.error_details.as_deref()))
            .unwrap_or_default()
    } else {
        String::new()
    };
    let step17_tail_active = step17_in_tail && !is_cancel_text(&step17_raw_msg);
    let step17_ts_ms = if step17_tail_active {
        snap.latest_non_user_step
            .as_ref()
            .map(|s| extract_step_start_ms(s.metadata.as_deref()))
            .unwrap_or(0)
    } else {
        0
    };
    let step17_msg = if step17_tail_active {
        step17_raw_msg
    } else {
        String::new()
    };

    let now_ms = now_epoch_ms();
    let ls_retry_since_ms = if generating_pending {
        pending_started_at_ms
    } else {
        step17_ts_ms
    };
    let ls_retry_info = if generating_pending || step17_tail_active {
        ls_log_file.and_then(|f| read_recent_ls_retry_info(f, ls_retry_since_ms, now_ms))
    } else {
        None
    };

    let pending_retrying = (generating_pending
        && (tail_retry_err_count > 0 || ls_retry_info.as_ref().map_or(false, |r| r.attempt > 0)))
        || (step17_tail_active
            && ls_retry_info
                .as_ref()
                .map_or(false, |r| r.attempt > 0 && now_ms.saturating_sub(r.ts_ms) <= 240_000));
    let pending_retry_count = tail_retry_err_count.max(ls_retry_info.as_ref().map_or(0, |r| r.attempt));
    let pending_retry_reason = ls_retry_info
        .as_ref()
        .map(|r| r.reason.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| (!tail_retry_err_msg.is_empty()).then(|| tail_retry_err_msg.clone()))
        .unwrap_or_else(|| step17_msg.clone());

    let mut step_err_msg = String::new();
    if let Some(ref m_row) = snap.last_model_step_row {
        if m_row.idx >= last_user_step_idx {
            if m_row.status == 7 {
                let raw_detail = sanitize_step7_error_details(m_row.error_details.as_deref());
                if !is_cancel_text(&raw_detail) {
                    step_err_msg = raw_detail;
                }
            } else if step17_tail_active {
                step_err_msg = if step17_msg.is_empty() {
                    "请求失败".to_string()
                } else {
                    step17_msg.clone()
                };
            }
        }
    }

    let latest_gen_errored = !generating_pending
        && latest_any_gen.map_or(false, |g| {
            g.err_code == 1
                && !g.err_msg.is_empty()
                && !is_cancel_text(&g.err_msg)
                && (last_user_step_idx < 0 || g.max_step_idx < 0 || g.max_step_idx >= last_user_step_idx)
        });
    let effective_executing = generating_pending || pending_retrying;
    let raw_last_error_msg = if !effective_executing {
        if !step_err_msg.is_empty() {
            step_err_msg
        } else if latest_gen_errored {
            latest_any_gen.map(|g| g.err_msg.clone()).unwrap_or_default()
        } else {
            String::new()
        }
    } else {
        String::new()
    };
    let last_error_msg = if !raw_last_error_msg.is_empty() && !is_cancel_text(&raw_last_error_msg) {
        raw_last_error_msg
    } else {
        String::new()
    };

    let status_level = if !last_error_msg.is_empty() {
        "error"
    } else if pending_retrying {
        "retrying"
    } else if generating_pending {
        "running"
    } else {
        "idle"
    };
    let status_dot_class = match status_level {
        "error" => "ag-ctx-pending-dot ag-dot-error",
        "retrying" => "ag-ctx-pending-dot ag-dot-slow",
        "running" => "ag-ctx-pending-dot ag-dot-running",
        _ => "ag-ctx-pending-dot ag-dot-idle",
    };
    let status_title = match status_level {
        "error" => format!(
            "状态：异常 · {}",
            last_error_msg.chars().take(120).collect::<String>()
        ),
        "retrying" => {
            let r_short: String = pending_retry_reason.chars().take(100).collect();
            format!(
                "状态：重试中（第 {} 次{}）",
                pending_retry_count,
                if r_short.is_empty() {
                    String::new()
                } else {
                    format!(" · {}", r_short)
                }
            )
        }
        _ if compacting_now => "状态：压缩上下文".to_string(),
        _ if generating_pending => "状态：生成中".to_string(),
        _ => "状态：就绪".to_string(),
    };
    let safe_dot_title = status_title.replace('"', "&quot;");
    let status_dot_html = format!("<span class=\"{}\" aria-label=\"{}\"></span>", status_dot_class, safe_dot_title);

    let turns = build_turn_summaries(
        valid,
        &snap.user_step_idxs,
        cfg.manual_context_limit,
        cfg.fallback_context_limit,
    );

    json!({
        "cid": cascade_id,
        "cascadeId": cascade_id,
        "hasData": true,
        "sig": sig,
        "turns": turns,
        "status": {
            "pendingKind": pending_kind,
            "pendingRetrying": pending_retrying,
            "retryReason": pending_retry_reason,
            "lastErrorMsg": last_error_msg,
            "totalSteps": inc.total_steps_count,
            "totalGenerations": valid.len(),
            "lastModelLabel": last.model_name,
        },
        "stats": {
            "genIdx": valid.len(),
            "tps": display_tps_int,
            "stepTps": step_tps_rounded,
            "e2eTps": step_tps_rounded,
            "sessionAvgTps": session_avg_tps_rounded,
            "speedSampleCount": speed_sample_count,
            "speedReason": last.speed_reason,
            "sessionAvgTtft": session_avg_ttft_rounded,
            "ttft": if last.has_ttft { Some(round_fixed_2(last.ttft)) } else { None },
            "streamDur": round_fixed_2(last.stream),
            "totDur": round_fixed_2(last_tot_dur),
            "ctx": last.ctx,
            "contextBreakdown": last.ctx_breakdown,
            "inTok": last.in_tok,
            "cacheWrite": last.cache_write,
            "cacheRead": last.cache_read,
            "outTok": last.out_tok,
            "thinkTok": last.think_tok,
            "respTok": last.resp_tok,
            "contextLimit": context_limit_tokens,
            "limitStr": limit_k_str,
            "remainCtx": remain_ctx,
            "ctxPct": ctx_pct,
            "ctxClass": ctx_class,
            "compactedPending": compacted_pending,
            "compactSummaryKb": compact_summary_kb,
            "compactedCtx": compacted_ctx,
            "compactedStaticCtx": compacted_static_ctx,
            "compactedSummaryTok": compacted_summary_tok,
            "compactedCtxPct": compacted_ctx_pct,
            "compactionCount": compaction_count,
            "compactingNow": compacting_now,
            "generatingPending": generating_pending,
            "lastModel": last.model_name,
            "lastCacheRead": last.cache_read,
            "pendingKind": pending_kind,
            "pendingStepIdx": pending_step_idx,
            "pendingStartedAtMs": pending_started_at_ms,
            "pendingPayloadLen": pending_payload_len,
            "pendingRetrying": pending_retrying,
            "pendingRetryCount": pending_retry_count,
            "pendingRetryReason": pending_retry_reason,
            "lastErrorMsg": last_error_msg,
            "statusLevel": status_level,
            "statusDotHtml": status_dot_html,
            "stepCacheRate": format!("{}%", last_cache_rate),
            "sessionCacheRate": format!("{}%", session_cache_rate),
            "turnSteps": turn_steps,
            "turnOut": turn_out,
            "turnThink": turn_think,
            "turnResp": turn_resp,
            "turnDur": round_fixed_2(turn_dur),
            "userStepsCount": inc.user_steps_count,
            "validCount": session_total_calls,
            "modelCallCount": valid.len(),
            "totalIn": session_total_in,
            "totalCacheWrite": session_total_cache_write,
            "totalCache": session_total_cache,
            "totalPrompt": total_prompt,
            "totalOut": session_total_out,
            "totalThink": session_total_think,
            "totalResp": session_total_resp,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn enc_varint(mut v: u64) -> Vec<u8> {
        let mut out = Vec::new();
        while v >= 0x80 {
            out.push(((v & 0x7f) as u8) | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
        out
    }

    fn enc_fv(field: u32, val: u64) -> Vec<u8> {
        let mut out = enc_varint(((field as u64) << 3) | 0);
        out.extend(enc_varint(val));
        out
    }

    fn enc_fb(field: u32, body: &[u8]) -> Vec<u8> {
        let mut out = enc_varint(((field as u64) << 3) | 2);
        out.extend(enc_varint(body.len() as u64));
        out.extend_from_slice(body);
        out
    }

    fn enc_ts(sec: u64, nanos: u64) -> Vec<u8> {
        let mut out = enc_fv(1, sec);
        if nanos > 0 {
            out.extend(enc_fv(2, nanos));
        }
        out
    }

    fn enc_dur(sec: u64, nanos: u64) -> Vec<u8> {
        let mut out = Vec::new();
        if sec > 0 {
            out.extend(enc_fv(1, sec));
        }
        if nanos > 0 {
            out.extend(enc_fv(2, nanos));
        }
        out
    }

    fn build_step_meta(
        orig_idx: u64,
        origin_cid: Option<&str>,
        created: Option<(u64, u64)>,
        fin_gen: Option<(u64, u64)>,
        completed: Option<(u64, u64)>,
        usage: Option<(u64, u64, u64, u64, u64)>,
        cp_meta_idx: Option<u64>,
    ) -> Vec<u8> {
        let mut out = Vec::new();
        if let Some((s, ns)) = created {
            out.extend(enc_fb(1, &enc_ts(s, ns)));
        }
        if let Some((s, ns)) = fin_gen {
            out.extend(enc_fb(7, &enc_ts(s, ns)));
        }
        if let Some((s, ns)) = completed {
            out.extend(enc_fb(8, &enc_ts(s, ns)));
        }
        if let Some((in_t, out_t, cr, th, rp)) = usage {
            let mut u = Vec::new();
            u.extend(enc_fv(2, in_t));
            u.extend(enc_fv(3, out_t));
            u.extend(enc_fv(5, cr));
            u.extend(enc_fv(9, th));
            u.extend(enc_fv(10, rp));
            out.extend(enc_fb(9, &u));
        }
        let mut si = enc_fv(2, orig_idx);
        if let Some(m_idx) = cp_meta_idx {
            si.extend(enc_fv(3, m_idx));
        }
        if let Some(cid) = origin_cid {
            si.extend(enc_fb(4, cid.as_bytes()));
        }
        out.extend(enc_fb(20, &si));
        out
    }

    fn build_gen_row(
        step_idxs: &[u64],
        in_t: u64,
        cr: u64,
        out_t: u64,
        th: u64,
        rp: u64,
        ttft: Option<(u64, u64)>,
        stream: Option<(u64, u64)>,
        origin_cid: Option<&str>,
        static_and_msg_raw: Option<(u64, u64)>,
    ) -> Vec<u8> {
        let mut usage = Vec::new();
        usage.extend(enc_fv(2, in_t));
        usage.extend(enc_fv(3, out_t));
        usage.extend(enc_fv(5, cr));
        usage.extend(enc_fv(9, th));
        usage.extend(enc_fv(10, rp));

        let mut ctx_meta = enc_fv(4, 512_000);
        if let Some((stat_raw, msg_raw)) = static_and_msg_raw {
            let mut g_sys = enc_fb(1, b"System Prompt");
            g_sys.extend(enc_fv(2, 1));
            g_sys.extend(enc_fv(4, stat_raw));
            let mut g_msg = enc_fb(1, b"Chat Messages");
            g_msg.extend(enc_fv(2, 7));
            g_msg.extend(enc_fv(4, msg_raw));
            let mut tb = enc_fb(1, &g_sys);
            tb.extend(enc_fb(1, &g_msg));
            ctx_meta.extend(enc_fb(3, &tb));
        }
        let chat_start = enc_fb(10, &ctx_meta);

        let mut chat = Vec::new();
        chat.extend(enc_fb(4, &usage));
        chat.extend(enc_fb(9, &chat_start));
        if let Some((s, ns)) = ttft {
            chat.extend(enc_fb(11, &enc_dur(s, ns)));
        }
        if let Some((s, ns)) = stream {
            chat.extend(enc_fb(12, &enc_dur(s, ns)));
        }
        if let Some(cid) = origin_cid {
            let mut kv = enc_fb(1, b"cascade_id");
            kv.extend(enc_fb(2, cid.as_bytes()));
            chat.extend(enc_fb(20, &kv));
        }
        chat.extend(enc_fb(21, b"Gemini 4 Neon (High)"));

        let mut packed = Vec::new();
        for &si in step_idxs {
            packed.extend(enc_varint(si));
        }

        let mut top = enc_fb(1, &chat);
        top.extend(enc_fb(2, &packed));
        top
    }

    fn init_test_db(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, size INTEGER, data BLOB);
             CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB, metadata BLOB);",
        )
        .unwrap();
        conn
    }

    #[test]
    fn test_speed_metrics_usage_monitor_rules() {
        // 1. Buffered tool call: tiny streamingDuration (0.28s) must NEVER create 1012 t/s burst
        let raw = build_gen_row(
            &[1],
            500,
            2000,
            285,
            99,
            186,
            Some((9, 120_000_000)),
            Some((0, 280_000_000)),
            None,
            None,
        );
        let mut item = parse_gen_metadata_row(0, &raw);
        let timing = StepTimingRecord {
            status: STEP_STATUS_DONE,
            created_ns: Some(1_700_000_000_000_000_000),
            finished_gen_ns: Some(1_700_000_009_400_000_000),
            completed_ns: Some(1_700_000_009_400_000_000),
        };
        apply_step_timing_and_speed(&mut item, Some(&timing));
        let tps = item.step_tps.unwrap();
        assert!((tps - (285.0 / 9.4)).abs() < 1e-6);
        assert!(item.speed_eligible);

        // 2. Exact nanosecond 0.5s cutoff: 499,999,999 ns rejected; 500,000,000 ns accepted
        let mut below = parse_gen_metadata_row(0, &raw);
        below.out_tok = 100;
        below.has_ttft = true;
        below.ttft = 0.1;
        apply_step_timing_and_speed(
            &mut below,
            Some(&StepTimingRecord {
                status: STEP_STATUS_DONE,
                created_ns: Some(1_700_000_000_000_000_001),
                finished_gen_ns: Some(1_700_000_000_500_000_000),
                completed_ns: None,
            }),
        );
        assert!(below.step_tps.is_none());
        assert_eq!(below.speed_reason, "short_timing");

        let mut at_half = parse_gen_metadata_row(0, &raw);
        at_half.out_tok = 100;
        at_half.has_ttft = true;
        at_half.ttft = 0.1;
        apply_step_timing_and_speed(
            &mut at_half,
            Some(&StepTimingRecord {
                status: STEP_STATUS_DONE,
                created_ns: Some(1_700_000_000_000_000_001),
                finished_gen_ns: Some(1_700_000_000_500_000_001),
                completed_ns: None,
            }),
        );
        assert!((at_half.step_tps.unwrap() - 200.0).abs() < 1e-6);
        assert!(at_half.speed_eligible);

        // 3. Short output (< 50 tok): retains single-step TPS, excluded from session weighted average
        let mut short_out = parse_gen_metadata_row(0, &raw);
        short_out.out_tok = 20;
        short_out.has_ttft = false;
        apply_step_timing_and_speed(
            &mut short_out,
            Some(&StepTimingRecord {
                status: STEP_STATUS_DONE,
                created_ns: Some(1_700_000_000_000_000_000),
                finished_gen_ns: Some(1_700_000_002_000_000_000),
                completed_ns: None,
            }),
        );
        assert!((short_out.step_tps.unwrap() - 10.0).abs() < 1e-6);
        assert!(!short_out.speed_eligible);
        assert_eq!(short_out.speed_reason, "short_sample");

        // 4. CLEARED uses finishedGeneratingAt only, never completedAt
        let mut cleared = parse_gen_metadata_row(0, &raw);
        cleared.out_tok = 1100;
        cleared.has_ttft = true;
        cleared.ttft = 2.0;
        apply_step_timing_and_speed(
            &mut cleared,
            Some(&StepTimingRecord {
                status: STEP_STATUS_CLEARED,
                created_ns: Some(1_700_000_000_000_000_000),
                finished_gen_ns: Some(1_700_000_012_000_000_000),
                completed_ns: Some(1_700_000_240_000_000_000),
            }),
        );
        assert!((cleared.step_tps.unwrap() - (1100.0 / 12.0)).abs() < 1e-6);

        let mut cleared_no_fin = parse_gen_metadata_row(0, &raw);
        apply_step_timing_and_speed(
            &mut cleared_no_fin,
            Some(&StepTimingRecord {
                status: STEP_STATUS_CLEARED,
                created_ns: Some(1_700_000_000_000_000_000),
                finished_gen_ns: None,
                completed_ns: Some(1_700_000_240_000_000_000),
            }),
        );
        assert!(cleared_no_fin.step_tps.is_none());

        // 5. CANCELED & inconsistent TTFT (> totalDuration + 0.01)
        let mut canceled = parse_gen_metadata_row(0, &raw);
        apply_step_timing_and_speed(
            &mut canceled,
            Some(&StepTimingRecord {
                status: STEP_STATUS_CANCELED,
                created_ns: Some(1_700_000_000_000_000_000),
                finished_gen_ns: Some(1_700_000_010_000_000_000),
                completed_ns: None,
            }),
        );
        assert!(canceled.step_tps.is_none());
        assert_eq!(canceled.speed_reason, "canceled");

        let mut bad_ttft = parse_gen_metadata_row(0, &raw);
        bad_ttft.has_ttft = true;
        bad_ttft.ttft = 9.0;
        apply_step_timing_and_speed(
            &mut bad_ttft,
            Some(&StepTimingRecord {
                status: STEP_STATUS_DONE,
                created_ns: Some(1_700_000_000_000_000_000),
                finished_gen_ns: Some(1_700_000_005_000_000_000),
                completed_ns: None,
            }),
        );
        assert!(bad_ttft.step_tps.is_none());
        assert_eq!(bad_ttft.speed_reason, "inconsistent_timing");
        assert!(!bad_ttft.ttft_eligible);
    }

    #[test]
    fn test_side_question_cloned_rows_filtered_and_incremental() {
        let dir = std::env::temp_dir().join(format!(
            "agy_hud_test_side_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let parent_cid = "11111111-1111-1111-1111-111111111111";
        let side_cid = "22222222-2222-2222-2222-222222222222";
        let db_path = dir.join(format!("{}.db", side_cid));
        let conn = init_test_db(&db_path);

        // Cloned parent user step + model step + gen_metadata
        conn.execute(
            "INSERT INTO steps VALUES (0, 14, 3, NULL, NULL, ?1)",
            [build_step_meta(0, Some(parent_cid), Some((1_700_000_000, 0)), None, None, None, None)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO steps VALUES (1, 15, 3, NULL, NULL, ?1)",
            [build_step_meta(
                1,
                Some(parent_cid),
                Some((1_700_000_001, 0)),
                Some((1_700_000_011, 0)),
                None,
                None,
                None,
            )],
        )
        .unwrap();
        let parent_gen = build_gen_row(
            &[1],
            50_000,
            100_000,
            4_000,
            1_000,
            3_000,
            Some((2, 0)),
            Some((8, 0)),
            Some(parent_cid),
            None,
        );
        conn.execute(
            "INSERT INTO gen_metadata VALUES (0, ?1, ?2)",
            rusqlite::params![parent_gen.len() as i64, parent_gen],
        )
        .unwrap();

        let cfg = ActiveConfig::default();
        let mut reader = MetricsReader::new();

        // Only cloned rows -> hasData must be false
        let out0 = reader
            .parse_local_conversation(side_cid, &dir, &cfg, None, "")
            .unwrap();
        let MetricsParseOutcome::Ready(v0) = out0 else {
            panic!("expected ready");
        };
        assert_eq!(v0["hasData"], false);

        // Append side question's own user step + 2 model steps (1000 tok / 10s and 1000 tok / 20s -> weighted avg 66.7)
        conn.execute(
            "INSERT INTO steps VALUES (2, 14, 3, NULL, NULL, ?1)",
            [build_step_meta(2, Some(side_cid), Some((1_700_000_100, 0)), None, None, None, None)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO steps VALUES (3, 15, 3, NULL, NULL, ?1)",
            [build_step_meta(
                3,
                Some(side_cid),
                Some((1_700_000_101, 0)),
                Some((1_700_000_111, 0)),
                None,
                None,
                None,
            )],
        )
        .unwrap();
        let own_gen1 = build_gen_row(
            &[3],
            1_000,
            5_000,
            1_000,
            400,
            600,
            Some((1, 0)),
            Some((9, 0)),
            Some(side_cid),
            None,
        );
        conn.execute(
            "INSERT INTO gen_metadata VALUES (1, ?1, ?2)",
            rusqlite::params![own_gen1.len() as i64, own_gen1],
        )
        .unwrap();

        // Force signature change by updating db
        let out1 = reader
            .parse_local_conversation(side_cid, &dir, &cfg, None, "t1")
            .unwrap();
        let MetricsParseOutcome::Ready(v1) = out1 else {
            panic!("expected ready");
        };
        assert_eq!(v1["hasData"], true);
        assert_eq!(v1["stats"]["userStepsCount"], 1);
        assert_eq!(v1["stats"]["validCount"], 1);
        assert_eq!(v1["stats"]["genIdx"], 1);
        assert_eq!(v1["stats"]["totalIn"], 1_000);
        assert_eq!(v1["stats"]["totalCache"], 5_000);
        assert_eq!(v1["stats"]["totalOut"], 1_000);
        assert_eq!(v1["stats"]["stepTps"], 100.0);

        // Incremental second step: 1000 tok / 20s -> stepTps = 50.0, weighted sessionAvgTps = 2000 / 30 = 66.7
        conn.execute(
            "INSERT INTO steps VALUES (4, 15, 3, NULL, NULL, ?1)",
            [build_step_meta(
                4,
                Some(side_cid),
                Some((1_700_000_200, 0)),
                Some((1_700_000_220, 0)),
                None,
                None,
                None,
            )],
        )
        .unwrap();
        let own_gen2 = build_gen_row(
            &[4],
            500,
            6_500,
            1_000,
            200,
            800,
            Some((3, 0)),
            Some((17, 0)),
            Some(side_cid),
            None,
        );
        conn.execute(
            "INSERT INTO gen_metadata VALUES (2, ?1, ?2)",
            rusqlite::params![own_gen2.len() as i64, own_gen2],
        )
        .unwrap();

        let out2 = reader
            .parse_local_conversation(side_cid, &dir, &cfg, None, "t2")
            .unwrap();
        let MetricsParseOutcome::Ready(v2) = out2 else {
            panic!("expected ready");
        };
        assert_eq!(v2["stats"]["validCount"], 2);
        assert_eq!(v2["stats"]["totalIn"], 1_500);
        assert_eq!(v2["stats"]["totalCache"], 11_500);
        assert_eq!(v2["stats"]["totalOut"], 2_000);
        assert_eq!(v2["stats"]["stepTps"], 50.0);
        assert_eq!(v2["stats"]["sessionAvgTps"], 66.7);

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_checkpoint_compaction_accounting_and_post_context() {
        let dir = std::env::temp_dir().join(format!(
            "agy_hud_test_cp_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let cid = "33333333-3333-3333-3333-333333333333";
        let db_path = dir.join(format!("{}.db", cid));
        let conn = init_test_db(&db_path);

        // User step + normal planner step with static breakdown (20k static, 480k messages -> 500k real prompt)
        conn.execute(
            "INSERT INTO steps VALUES (0, 14, 3, NULL, NULL, ?1)",
            [build_step_meta(0, Some(cid), Some((1_700_000_000, 0)), None, None, None, None)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO steps VALUES (1, 15, 3, NULL, NULL, ?1)",
            [build_step_meta(
                1,
                Some(cid),
                Some((1_700_000_001, 0)),
                Some((1_700_000_011, 0)),
                None,
                None,
                None,
            )],
        )
        .unwrap();
        let pre_gen = build_gen_row(
            &[1],
            10_000,
            490_000,
            1_000,
            300,
            700,
            Some((2, 0)),
            Some((8, 0)),
            Some(cid),
            Some((20_000, 480_000)),
        );
        conn.execute(
            "INSERT INTO gen_metadata VALUES (0, ?1, ?2)",
            rusqlite::params![pre_gen.len() as i64, pre_gen],
        )
        .unwrap();

        // Compaction Checkpoint step (step_type=23, status=3) with its own modelUsage (not in gen_metadata)
        let cp_meta = build_step_meta(
            2,
            Some(cid),
            Some((1_700_000_020, 0)),
            Some((1_700_000_035, 0)),
            None,
            Some((27_876, 5_373, 492_459, 63, 5_310)),
            Some(1),
        );
        let cp_payload = enc_fb(30, &enc_fb(5, b"compaction summary text"));
        conn.execute(
            "INSERT INTO steps VALUES (2, 23, 3, NULL, ?1, ?2)",
            rusqlite::params![cp_payload, cp_meta],
        )
        .unwrap();

        let cfg = ActiveConfig::default();
        let mut reader = MetricsReader::new();
        let out = reader
            .parse_local_conversation(cid, &dir, &cfg, None, "")
            .unwrap();
        let MetricsParseOutcome::Ready(v) = out else {
            panic!("expected ready");
        };

        assert_eq!(v["stats"]["compactionCount"], 1);
        assert_eq!(v["stats"]["validCount"], 2);
        assert_eq!(v["stats"]["modelCallCount"], 1);
        // Totals include checkpoint usage
        assert_eq!(v["stats"]["totalIn"], 10_000 + 27_876);
        assert_eq!(v["stats"]["totalCache"], 490_000 + 492_459);
        assert_eq!(v["stats"]["totalOut"], 1_000 + 5_373);
        assert_eq!(v["stats"]["totalThink"], 300 + 63);
        assert_eq!(v["stats"]["totalResp"], 700 + 5_310);
        // Speed averages exclude checkpoint (only step 1: 1000 / 10s = 100.0)
        assert_eq!(v["stats"]["stepTps"], 100.0);
        assert_eq!(v["stats"]["sessionAvgTps"], 100.0);
        assert_eq!(v["stats"]["speedSampleCount"], 1);
        // Post-compaction context estimation: 20,000 static + 5,310 summary = 25,310 (~5% of 512,000)
        assert_eq!(v["stats"]["compactedPending"], true);
        assert_eq!(v["stats"]["compactedStaticCtx"], 20_000);
        assert_eq!(v["stats"]["compactedSummaryTok"], 5_310);
        assert_eq!(v["stats"]["compactedCtx"], 25_310);
        assert_eq!(v["stats"]["compactedCtxPct"], 5);
        assert_eq!(v["stats"]["remainCtx"], 512_000 - 25_310);

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }
}
