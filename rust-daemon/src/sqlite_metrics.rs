//! Incremental Conversation SQLite Metrics Reader (1:1 port of `core/daemon/sqlite-metrics.mjs`)

use crate::config::ActiveConfig;
use crate::ls_log::{file_mtime_ms_and_size, read_recent_ls_retry_info};
use crate::protobuf::{
    GenMetadataItem, extract_step_start_ms, extract_step17_message, extract_user_step_sig,
    is_cancel_text, parse_checkpoint_step_info, parse_gen_metadata_row, sanitize_step7_error_details,
};
use crate::ssh_remote::{RemoteSessionState, StepRowData};
use regex_lite::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_METRICS_CACHE_SIZE: usize = 30;
const MIN_STREAM_DUR_SEC: f64 = 0.12;
const MAX_SANITY_STREAM_TPS: f64 = 3000.0;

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
    pub tps: i64,
    pub e2e_tps: f64,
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
        let mut native_max_ctx: u64 = 0;

        for g in &gens {
            in_tok_sum += g.in_tok;
            cache_write_sum += g.cache_write;
            cache_read_sum += g.cache_read;
            out_tok_sum += g.out_tok;
            think_tok_sum += g.think_tok;
            resp_tok_sum += g.resp_tok;
            stream_sum += g.stream;
            tot_dur_sum += g.tot_dur;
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
        let stream_tps = if stream_sum >= MIN_STREAM_DUR_SEC {
            (out_tok_sum as f64) / stream_sum
        } else {
            0.0
        };
        let e2e_tps = if tot_dur_sum > 0.0 {
            (out_tok_sum as f64) / tot_dur_sum
        } else {
            0.0
        };
        let eff_tps = if stream_tps > 0.0 && stream_tps <= MAX_SANITY_STREAM_TPS {
            stream_tps
        } else {
            e2e_tps
        };
        let tps = js_round(eff_tps);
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
        badge_parts.push(format!("{} t/s", tps));
        badge_parts.push(format!("In {}", fmt_tok(in_tok_sum + cache_read_sum)));
        badge_parts.push(format!("Out {}", out_str));
        badge_parts.push(format!("Cache {}", cache_rate));
        let badge_text = badge_parts.join(" · ");

        let badge_html = format!(
            "{}<span>{} t/s</span><span class=\"ag-sep\">·</span><span>Out {}</span><span class=\"ag-sep\">·</span><span>Cache {}</span>",
            if model.is_empty() {
                String::new()
            } else {
                format!(
                    "<span class=\"ag-turn-model\">{}</span><span class=\"ag-sep\">·</span>",
                    escape_html(&model)
                )
            },
            tps,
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
            e2e_tps: round_fixed_1(e2e_tps),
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
        match self.read_local_sqlite_snapshot(&db_path, &cache_key) {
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

        let mut items = Vec::with_capacity(remote.all_gen_rows.len());
        let mut valid_items = Vec::new();
        let mut total_in = 0u64;
        let mut total_cache_write = 0u64;
        let mut total_cache = 0u64;
        let mut total_out = 0u64;
        let mut total_think = 0u64;
        let mut total_resp = 0u64;

        for (idx, bytes) in &remote.all_gen_rows {
            let p = parse_gen_metadata_row(*idx, bytes);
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
        let last_cp = remote.last_cp_row.as_ref().map(|cp| {
            parse_checkpoint_step_info(
                cp.idx,
                cp.status,
                cp.metadata.as_deref(),
                cp.step_payload.as_deref(),
            )
        });
        let last_cp_idx = last_cp.as_ref().map(|c| c.idx).unwrap_or(-1);

        let inc = IncrementalState {
            row_count: items.len(),
            max_idx: items.last().map(|x| x.idx).unwrap_or(-1),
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
        db_path: &Path,
        cache_key: &str,
    ) -> Result<Option<DbQuerySnapshot>, rusqlite::Error> {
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
        {
            let mut stmt = conn.prepare("SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx ASC")?;
            let rows = stmt.query_map([], |r| r.get::<_, i64>(0))?;
            for r in rows {
                user_step_idxs.push(r?);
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

        let (total_steps_count, max_step_idx_all): (usize, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(MAX(idx), -1) FROM steps",
            [],
            |r| Ok((r.get::<_, i64>(0)?.max(0) as usize, r.get::<_, i64>(1)?)),
        )?;

        let last_cp_raw: Option<(i64, i64, Option<Vec<u8>>, Option<Vec<u8>>)> = conn
            .query_row(
                "SELECT idx, status, metadata, step_payload FROM steps WHERE step_type = 23 AND status = 3 ORDER BY idx DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let last_checkpoint = last_cp_raw.map(|(idx, status, meta, sp)| {
            parse_checkpoint_step_info(idx, status, meta.as_deref(), sp.as_deref())
        });
        let last_checkpoint_idx = last_checkpoint.as_ref().map(|c| c.idx).unwrap_or(-1);

        let mut active_step_rows = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT idx, step_type, status, metadata, COALESCE(length(step_payload), 0) FROM steps WHERE status IN (1, 2, 8, 9, 11) ORDER BY idx DESC LIMIT 10",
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
                active_step_rows.push(r?);
            }
        }

        let last_model_step_row = conn
            .query_row(
                "SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type IN (15, 17, 23) ORDER BY idx DESC LIMIT 1",
                [],
                |r| {
                    Ok(StepRowData {
                        idx: r.get(0)?,
                        step_type: r.get(1)?,
                        status: r.get(2)?,
                        error_details: r.get(3)?,
                        step_payload: r.get(4)?,
                        metadata: r.get(5)?,
                        plen: 0,
                    })
                },
            )
            .optional()?;

        let latest_non_user_step = conn
            .query_row(
                "SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type != 14 ORDER BY idx DESC LIMIT 1",
                [],
                |r| {
                    Ok(StepRowData {
                        idx: r.get(0)?,
                        step_type: r.get(1)?,
                        status: r.get(2)?,
                        error_details: r.get(3)?,
                        step_payload: r.get(4)?,
                        metadata: r.get(5)?,
                        plen: 0,
                    })
                },
            )
            .optional()?;

        let last_gen_sig = conn
            .query_row(
                "SELECT COALESCE(size, 0), COALESCE(length(data), 0) FROM gen_metadata WHERE idx = ?1",
                [max_idx],
                |r| Ok(format!("{}:{}:{}", max_idx, r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()?
            .unwrap_or_default();

        let raw_turn_steps: usize = conn.query_row(
            "SELECT COUNT(*) FROM steps WHERE step_type = 15 AND idx > ?1",
            [last_user_step_idx],
            |r| Ok(r.get::<_, i64>(0)?.max(0) as usize),
        )?;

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

            if cur_inc.items.len() + delta_rows.len() == row_count {
                for (r_idx, r_data) in delta_rows {
                    let p = parse_gen_metadata_row(r_idx, &r_data);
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

        let final_inc = if let Some(ready_inc) = inc {
            ready_inc
        } else {
            let mut stmt = conn.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC")?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?.unwrap_or_default()))
            })?;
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
                let p = parse_gen_metadata_row(r_idx, &r_data);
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
                row_count: items.len(),
                max_idx: items.last().map(|x| x.idx).unwrap_or(-1),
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

        drop(conn);
        self.set_inc(cache_key.to_string(), final_inc.clone());

        Ok(Some(DbQuerySnapshot {
            user_step_idxs,
            last_checkpoint,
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
    last_checkpoint: Option<crate::protobuf::CheckpointStepInfo>,
    active_step_rows: Vec<StepRowData>,
    last_model_step_row: Option<StepRowData>,
    latest_non_user_step: Option<StepRowData>,
    raw_turn_steps: usize,
    inc: IncrementalState,
}

fn build_full_session_sig(raw_db_sig: &str, cfg: &ActiveConfig, ls_sig: &str) -> String {
    let base = format!(
        "{}|lim:{}:{}|ly:{}:{}",
        raw_db_sig,
        cfg.manual_context_limit,
        cfg.fallback_context_limit,
        cfg.telemetry_layout,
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
        turn_dur += g.tot_dur;
    }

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

    let stream_tps = if last.stream >= MIN_STREAM_DUR_SEC {
        (last.out_tok as f64) / last.stream
    } else {
        0.0
    };
    let e2e_tps = if last.tot_dur > 0.0 {
        (last.out_tok as f64) / last.tot_dur
    } else {
        0.0
    };
    let stream_tps_valid = stream_tps > 0.0 && stream_tps <= MAX_SANITY_STREAM_TPS;
    let display_tps = if stream_tps_valid { stream_tps } else { e2e_tps };
    let ctx_pct = if context_limit_tokens > 0 {
        js_round(((last.ctx as f64) / (context_limit_tokens as f64)) * 100.0)
    } else {
        0
    };
    let ctx_class = if ctx_pct >= 90 {
        "ag-ctx-crit"
    } else if ctx_pct >= 75 {
        "ag-ctx-warn"
    } else {
        "ag-ctx-ok"
    };

    let last_cache_rate = if last.ctx > 0 {
        format!("{:.1}", ((last.cache_read as f64) / (last.ctx as f64)) * 100.0)
    } else {
        "0.0".to_string()
    };
    let total_prompt = inc.total_in + inc.total_cache_write + inc.total_cache;
    let session_cache_rate = if total_prompt > 0 {
        format!("{:.1}", ((inc.total_cache as f64) / (total_prompt as f64)) * 100.0)
    } else {
        "0.0".to_string()
    };

    let remain_ctx = context_limit_tokens.saturating_sub(last.ctx);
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
            "genIdx": last.idx + 1,
            "tps": js_round(display_tps),
            "streamTps": round_fixed_1(stream_tps),
            "e2eTps": round_fixed_1(e2e_tps),
            "streamTpsValid": stream_tps_valid,
            "ttft": round_fixed_2(last.ttft),
            "streamDur": round_fixed_2(last.stream),
            "totDur": round_fixed_2(last.tot_dur),
            "ctx": last.ctx,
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
            "validCount": valid.len(),
            "totalIn": inc.total_in,
            "totalCacheWrite": inc.total_cache_write,
            "totalCache": inc.total_cache,
            "totalPrompt": total_prompt,
            "totalOut": inc.total_out,
            "totalThink": inc.total_think,
            "totalResp": inc.total_resp,
        }
    })
}
