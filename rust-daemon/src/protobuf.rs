//! Zero-dependency Wire Protobuf & Step Metadata Parser (1:1 port of `core/daemon/protobuf.mjs`)

use regex_lite::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::OnceLock;

#[derive(Clone, Debug)]
pub enum ProtoField<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

pub type ProtoMap<'a> = HashMap<u32, ProtoField<'a>>;

pub fn parse_proto(buf: &[u8]) -> ProtoMap<'_> {
    let mut i = 0usize;
    let mut out = HashMap::new();
    let n = buf.len();

    while i < n {
        let mut tag: u64 = 0;
        let mut shift: u32 = 0;
        while i < n {
            let b = buf[i];
            i += 1;
            if shift < 64 {
                tag |= ((b & 0x7f) as u64) << shift;
            }
            if (b & 0x80) == 0 {
                break;
            }
            shift += 7;
        }
        let fn_num = (tag >> 3) as u32;
        let wt = (tag & 7) as u8;
        if fn_num == 0 || fn_num > 10000 {
            break;
        }

        match wt {
            0 => {
                let mut val: u64 = 0;
                let mut s: u32 = 0;
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if s < 64 {
                        val = val.wrapping_add(((b & 0x7f) as u64).wrapping_shl(s));
                    }
                    if (b & 0x80) == 0 {
                        break;
                    }
                    s += 7;
                }
                out.insert(fn_num, ProtoField::Varint(val));
            }
            2 => {
                let mut len: usize = 0;
                let mut s: u32 = 0;
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if s < (usize::BITS) {
                        len |= ((b & 0x7f) as usize) << s;
                    }
                    if (b & 0x80) == 0 {
                        break;
                    }
                    s += 7;
                }
                if i.checked_add(len).map_or(true, |end| end > n) {
                    break;
                }
                out.insert(fn_num, ProtoField::Bytes(&buf[i..i + len]));
                i += len;
            }
            1 => {
                if i + 8 > n {
                    break;
                }
                out.insert(fn_num, ProtoField::Bytes(&buf[i..i + 8]));
                i += 8;
            }
            5 => {
                if i + 4 > n {
                    break;
                }
                out.insert(fn_num, ProtoField::Bytes(&buf[i..i + 4]));
                i += 4;
            }
            _ => break,
        }
    }
    out
}

pub const STEP_STATUS_DONE: i64 = 3;
pub const STEP_STATUS_CLEARED: i64 = 5;
pub const STEP_STATUS_CANCELED: i64 = 6;
pub const STEP_STATUS_ERROR: i64 = 7;
pub const STEP_STATUS_INTERRUPTED: i64 = 12;

fn get_u64(map: &ProtoMap<'_>, key: u32) -> u64 {
    match map.get(&key) {
        Some(ProtoField::Varint(v)) => *v,
        _ => 0,
    }
}

fn has_key(map: &ProtoMap<'_>, key: u32) -> bool {
    map.contains_key(&key)
}

fn get_bytes<'a>(map: &ProtoMap<'a>, key: u32) -> Option<&'a [u8]> {
    match map.get(&key) {
        Some(ProtoField::Bytes(b)) => Some(*b),
        _ => None,
    }
}

fn get_trimmed_utf8(map: &ProtoMap<'_>, key: u32) -> String {
    match get_bytes(map, key) {
        Some(b) => String::from_utf8_lossy(b).trim().to_string(),
        None => String::new(),
    }
}

fn decode_packed_i64s(raw: &[u8], out: &mut Vec<i64>) {
    let mut i = 0usize;
    while i < raw.len() {
        let mut val: u64 = 0;
        let mut s: u32 = 0;
        while i < raw.len() {
            let b = raw[i];
            i += 1;
            if s < 64 {
                val = val.wrapping_add(((b & 0x7f) as u64).wrapping_shl(s));
            }
            if (b & 0x80) == 0 {
                break;
            }
            s += 7;
        }
        out.push(val as i64);
    }
}

pub fn extract_step_indices(buf: &[u8]) -> Vec<i64> {
    let mut out = Vec::new();
    let mut i = 0usize;
    let n = buf.len();
    while i < n {
        let mut tag: u64 = 0;
        let mut shift: u32 = 0;
        while i < n {
            let b = buf[i];
            i += 1;
            if shift < 64 {
                tag |= ((b & 0x7f) as u64) << shift;
            }
            if (b & 0x80) == 0 {
                break;
            }
            shift += 7;
        }
        let fn_num = (tag >> 3) as u32;
        let wt = (tag & 7) as u8;
        if fn_num == 0 || fn_num > 10000 {
            break;
        }
        match wt {
            0 => {
                let mut val: u64 = 0;
                let mut s: u32 = 0;
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if s < 64 {
                        val = val.wrapping_add(((b & 0x7f) as u64).wrapping_shl(s));
                    }
                    if (b & 0x80) == 0 {
                        break;
                    }
                    s += 7;
                }
                if fn_num == 2 {
                    out.push(val as i64);
                }
            }
            2 => {
                let mut len: usize = 0;
                let mut s: u32 = 0;
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if s < usize::BITS {
                        len |= ((b & 0x7f) as usize) << s;
                    }
                    if (b & 0x80) == 0 {
                        break;
                    }
                    s += 7;
                }
                if i.checked_add(len).map_or(true, |end| end > n) {
                    break;
                }
                if fn_num == 2 {
                    decode_packed_i64s(&buf[i..i + len], &mut out);
                }
                i += len;
            }
            1 => {
                if i + 8 > n {
                    break;
                }
                i += 8;
            }
            5 => {
                if i + 4 > n {
                    break;
                }
                i += 4;
            }
            _ => break,
        }
    }
    out
}

pub fn extract_proto_map_string_value(buf: &[u8], map_field_num: u32, target_key: &str) -> String {
    let mut i = 0usize;
    let n = buf.len();
    while i < n {
        let mut tag: u64 = 0;
        let mut shift: u32 = 0;
        while i < n {
            let b = buf[i];
            i += 1;
            if shift < 64 {
                tag |= ((b & 0x7f) as u64) << shift;
            }
            if (b & 0x80) == 0 {
                break;
            }
            shift += 7;
        }
        let fn_num = (tag >> 3) as u32;
        let wt = (tag & 7) as u8;
        if fn_num == 0 || fn_num > 10000 {
            break;
        }
        match wt {
            0 => {
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if (b & 0x80) == 0 {
                        break;
                    }
                }
            }
            2 => {
                let mut len: usize = 0;
                let mut s: u32 = 0;
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if s < usize::BITS {
                        len |= ((b & 0x7f) as usize) << s;
                    }
                    if (b & 0x80) == 0 {
                        break;
                    }
                    s += 7;
                }
                if i.checked_add(len).map_or(true, |end| end > n) {
                    break;
                }
                let sub = &buf[i..i + len];
                i += len;
                if fn_num == map_field_num {
                    let entry = parse_proto(sub);
                    let k = get_trimmed_utf8(&entry, 1);
                    if k == target_key {
                        return get_trimmed_utf8(&entry, 2);
                    }
                }
            }
            1 => {
                if i + 8 > n {
                    break;
                }
                i += 8;
            }
            5 => {
                if i + 4 > n {
                    break;
                }
                i += 4;
            }
            _ => break,
        }
    }
    String::new()
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdown {
    pub tool_results: u64,
    pub assistant: u64,
    pub system_prompt: u64,
    pub system_tools: u64,
    pub user_rules: u64,
    pub checkpoint: u64,
    pub skills: u64,
    pub subagent: u64,
    pub user_input: u64,
    pub mcp_tools: u64,
}

impl ContextBreakdown {
    pub fn total(&self) -> u64 {
        self.tool_results
            + self.assistant
            + self.system_prompt
            + self.system_tools
            + self.user_rules
            + self.checkpoint
            + self.skills
            + self.subagent
            + self.user_input
            + self.mcp_tools
    }

    pub fn scale_to_prompt(&self, prompt_tokens: u64) -> Self {
        let raw_total = self.total();
        if raw_total == 0 || prompt_tokens == 0 || (prompt_tokens as f64) < (raw_total as f64) * 0.5 {
            return self.clone();
        }
        let scale = (prompt_tokens as f64) / (raw_total as f64);
        let mut vals = [
            self.tool_results,
            self.assistant,
            self.system_prompt,
            self.system_tools,
            self.user_rules,
            self.checkpoint,
            self.skills,
            self.subagent,
            self.user_input,
            self.mcp_tools,
        ];
        let mut largest_idx = 0usize;
        let mut largest_raw = 0u64;
        let mut scaled_sum = 0u64;
        for (i, v) in vals.iter_mut().enumerate() {
            if *v > largest_raw {
                largest_raw = *v;
                largest_idx = i;
            }
            if *v > 0 {
                let s = ((*v as f64) * scale + 0.5).floor() as u64;
                *v = s.max(1);
                scaled_sum += *v;
            }
        }
        if scaled_sum < prompt_tokens {
            vals[largest_idx] += prompt_tokens - scaled_sum;
        } else if scaled_sum > prompt_tokens {
            let excess = scaled_sum - prompt_tokens;
            vals[largest_idx] = vals[largest_idx].saturating_sub(excess);
        }
        Self {
            tool_results: vals[0],
            assistant: vals[1],
            system_prompt: vals[2],
            system_tools: vals[3],
            user_rules: vals[4],
            checkpoint: vals[5],
            skills: vals[6],
            subagent: vals[7],
            user_input: vals[8],
            mcp_tools: vals[9],
        }
    }
}

fn collect_repeated_bytes<'a>(buf: &'a [u8], target_fn: u32) -> Vec<&'a [u8]> {
    let mut out = Vec::new();
    let mut i = 0usize;
    let n = buf.len();
    while i < n {
        let mut tag: u64 = 0;
        let mut shift: u32 = 0;
        while i < n {
            let b = buf[i];
            i += 1;
            if shift < 64 {
                tag |= ((b & 0x7f) as u64) << shift;
            }
            if (b & 0x80) == 0 {
                break;
            }
            shift += 7;
        }
        let fn_num = (tag >> 3) as u32;
        let wt = (tag & 7) as u8;
        if fn_num == 0 || fn_num > 10000 {
            break;
        }
        match wt {
            0 => {
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if (b & 0x80) == 0 {
                        break;
                    }
                }
            }
            2 => {
                let mut len: usize = 0;
                let mut s: u32 = 0;
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if s < usize::BITS {
                        len |= ((b & 0x7f) as usize) << s;
                    }
                    if (b & 0x80) == 0 {
                        break;
                    }
                    s += 7;
                }
                if i.checked_add(len).map_or(true, |end| end > n) {
                    break;
                }
                if fn_num == target_fn {
                    out.push(&buf[i..i + len]);
                }
                i += len;
            }
            1 => {
                if i + 8 > n {
                    break;
                }
                i += 8;
            }
            5 => {
                if i + 4 > n {
                    break;
                }
                i += 4;
            }
            _ => break,
        }
    }
    out
}

fn classify_static_bucket(name: &str) -> &'static str {
    let norm: String = name
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_whitespace() || c == '-' { '_' } else { c })
        .collect();
    let key = norm.strip_prefix("token_type_").unwrap_or(&norm);
    if key == "skills" || key == "skill" {
        "skills"
    } else if key == "user_rules" || key == "user_rule" || key == "rules" || key == "rule" {
        "user_rules"
    } else if key == "mcp_servers" || key == "mcp_tools" || key == "mcp" || key.starts_with("mcp_") {
        "mcp_tools"
    } else {
        "system_prompt"
    }
}

fn is_mcp_tool_name(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    n.starts_with("mcp_")
        || n.starts_with("mcp-")
        || n == "call_mcp_tool"
        || n == "list_mcp_resources"
        || n == "read_mcp_resource"
        || n == "list_resources"
        || n == "read_resource"
}

fn classify_chat_child(name: &str) -> &'static str {
    let upper = name.trim().to_ascii_uppercase();
    let step_type = match upper.find(':') {
        Some(pos) if upper[..pos].bytes().all(|b| b.is_ascii_digit()) => upper[pos + 1..].trim(),
        _ => upper.as_str(),
    };
    if step_type.contains("CHECKPOINT") || step_type.contains("SUMMARY") {
        "checkpoint"
    } else if step_type.contains("PLANNER_RESPONSE")
        || step_type.contains("ASSISTANT")
        || step_type.contains("MODEL")
    {
        "assistant"
    } else if step_type.contains("SYSTEM_MESSAGE") || step_type.contains("SUBAGENT") {
        "subagent"
    } else if step_type.contains("USER_INPUT") || step_type == "USER" {
        "user_input"
    } else {
        "tool_results"
    }
}

pub fn extract_context_breakdown_and_static(
    ctx_meta_bytes: &[u8],
    prompt_tokens: u64,
) -> (Option<ContextBreakdown>, u64) {
    let ctx_meta = parse_proto(ctx_meta_bytes);
    let Some(tb_bytes) = get_bytes(&ctx_meta, 3) else {
        return (None, 0);
    };

    let mut bd = ContextBreakdown::default();
    let mut static_raw: u64 = 0;
    let mut total_raw: u64 = 0;

    for sub in collect_repeated_bytes(tb_bytes, 1) {
        let g = parse_proto(sub);
        let g_tok = (get_u64(&g, 4) as i32).max(0) as u64;
        if g_tok == 0 {
            continue;
        }
        total_raw += g_tok;
        let g_type = get_u64(&g, 2);
        let g_name = get_trimmed_utf8(&g, 1);
        let g_name_lc = g_name.to_ascii_lowercase();
        let is_chat_messages =
            g_type == 7 || g_name_lc == "chat messages" || g_name_lc == "messages";

        let children = collect_repeated_bytes(sub, 5);

        if is_chat_messages {
            let mut c_tool = 0u64;
            let mut c_asst = 0u64;
            let mut c_cp = 0u64;
            let mut c_sub = 0u64;
            let mut c_user = 0u64;
            for ch in children {
                let cf = parse_proto(ch);
                let mut c_tok = (get_u64(&cf, 3) as i32).max(0) as u64;
                if c_tok == 0 {
                    c_tok = (get_u64(&cf, 4) as i32).max(0) as u64;
                }
                if c_tok == 0 {
                    continue;
                }
                let c_name = get_trimmed_utf8(&cf, 1);
                match classify_chat_child(&c_name) {
                    "checkpoint" => c_cp += c_tok,
                    "assistant" => c_asst += c_tok,
                    "subagent" => c_sub += c_tok,
                    "user_input" => c_user += c_tok,
                    _ => c_tool += c_tok,
                }
            }
            let c_sum = c_tool + c_asst + c_cp + c_sub + c_user;
            if c_sum == 0 {
                c_user += g_tok;
            } else if g_tok > c_sum {
                let rem = g_tok - c_sum;
                let max_v = c_tool.max(c_asst).max(c_cp).max(c_sub).max(c_user);
                if c_tool == max_v {
                    c_tool += rem;
                } else if c_asst == max_v {
                    c_asst += rem;
                } else if c_user == max_v {
                    c_user += rem;
                } else if c_cp == max_v {
                    c_cp += rem;
                } else {
                    c_sub += rem;
                }
            }
            bd.tool_results += c_tool;
            bd.assistant += c_asst;
            bd.checkpoint += c_cp;
            bd.subagent += c_sub;
            bd.user_input += c_user;
            continue;
        }

        static_raw += g_tok;
        if g_type == 2 || g_name_lc == "tools" {
            let mut c_sum = 0u64;
            for ch in children {
                let cf = parse_proto(ch);
                let mut c_tok = (get_u64(&cf, 3) as i32).max(0) as u64;
                if c_tok == 0 {
                    c_tok = (get_u64(&cf, 4) as i32).max(0) as u64;
                }
                if c_tok == 0 {
                    continue;
                }
                c_sum += c_tok;
                let c_name = get_trimmed_utf8(&cf, 1);
                if is_mcp_tool_name(&c_name) {
                    bd.mcp_tools += c_tok;
                } else {
                    bd.system_tools += c_tok;
                }
            }
            if g_tok > c_sum {
                bd.system_tools += g_tok - c_sum;
            }
        } else if g_type == 3 || g_name_lc == "rules" || g_name_lc == "user rules" {
            bd.user_rules += g_tok;
        } else if g_type == 4 || g_name_lc == "mcp tools" || g_name_lc == "mcp" {
            bd.mcp_tools += g_tok;
        } else if g_type == 5 || g_name_lc == "skills" {
            bd.skills += g_tok;
        } else if g_type == 1 || g_name_lc == "system prompt" {
            let mut c_sum = 0u64;
            for ch in children {
                let cf = parse_proto(ch);
                let mut c_tok = (get_u64(&cf, 3) as i32).max(0) as u64;
                if c_tok == 0 {
                    c_tok = (get_u64(&cf, 4) as i32).max(0) as u64;
                }
                if c_tok == 0 {
                    continue;
                }
                c_sum += c_tok;
                let c_name = get_trimmed_utf8(&cf, 1);
                match classify_static_bucket(&c_name) {
                    "skills" => bd.skills += c_tok,
                    "user_rules" => bd.user_rules += c_tok,
                    "mcp_tools" => bd.mcp_tools += c_tok,
                    _ => bd.system_prompt += c_tok,
                }
            }
            if g_tok > c_sum {
                bd.system_prompt += g_tok - c_sum;
            }
        } else {
            match classify_static_bucket(&g_name) {
                "skills" => bd.skills += g_tok,
                "user_rules" => bd.user_rules += g_tok,
                "mcp_tools" => bd.mcp_tools += g_tok,
                _ => bd.system_prompt += g_tok,
            }
        }
    }

    let static_scaled = if static_raw == 0 {
        0
    } else if total_raw > 0 && (prompt_tokens as f64) >= (total_raw as f64) * 0.5 {
        (((static_raw as f64) * (prompt_tokens as f64) / (total_raw as f64)) + 0.5).floor() as u64
    } else {
        static_raw
    };

    let breakdown = if bd.total() > 0 {
        Some(bd.scale_to_prompt(prompt_tokens))
    } else {
        None
    };

    (breakdown, static_scaled)
}

pub fn extract_static_context_tokens(ctx_meta_bytes: &[u8], prompt_tokens: u64) -> u64 {
    extract_context_breakdown_and_static(ctx_meta_bytes, prompt_tokens).1
}

pub fn parse_proto_timestamp_ns(ts_bytes: &[u8]) -> Option<i128> {
    let ts = parse_proto(ts_bytes);
    let sec = get_u64(&ts, 1) as i64;
    let nanos = get_u64(&ts, 2) as i32;
    if sec <= 0 || !(0..1_000_000_000).contains(&nanos) {
        return None;
    }
    Some((sec as i128) * 1_000_000_000 + (nanos as i128))
}

pub fn parse_proto_duration_sec(dur_bytes: &[u8]) -> Option<f64> {
    let d = parse_proto(dur_bytes);
    let sec = get_u64(&d, 1) as i64;
    let nanos = get_u64(&d, 2) as i32;
    let total_ns = (sec as i128) * 1_000_000_000 + (nanos as i128);
    if total_ns < 0 {
        return None;
    }
    Some((total_ns as f64) / 1e9)
}

#[derive(Clone, Debug)]
pub struct GenMetadataItem {
    pub idx: i64,
    pub in_tok: u64,
    pub out_tok: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub ctx: u64,
    pub max_ctx: u64,
    pub max_step_idx: i64,
    pub step_indices: Vec<i64>,
    pub origin_cascade_id: String,
    pub static_ctx_tok: u64,
    pub ctx_breakdown: Option<ContextBreakdown>,
    pub model_name: String,
    pub think_tok: u64,
    pub resp_tok: u64,
    pub ttft: f64,
    pub has_ttft: bool,
    pub stream: f64,
    pub tot_dur: f64,
    pub e2e_dur: f64,
    pub step_status: i64,
    pub step_tps: Option<f64>,
    pub speed_eligible: bool,
    pub ttft_eligible: bool,
    pub speed_reason: &'static str,
    pub err_code: u64,
    pub err_msg: String,
}

pub fn parse_gen_metadata_row(idx: i64, data: &[u8]) -> GenMetadataItem {
    let top = parse_proto(data);
    let chat_bytes = get_bytes(&top, 1);
    let chat = chat_bytes.map(parse_proto).unwrap_or_default();
    let usage = get_bytes(&chat, 4).map(parse_proto).unwrap_or_default();
    let chat_start = get_bytes(&chat, 9).map(parse_proto).unwrap_or_default();
    let ctx_meta_bytes = get_bytes(&chat_start, 10);
    let ctx_meta = ctx_meta_bytes.map(parse_proto).unwrap_or_default();
    let planner = get_bytes(&top, 3).map(parse_proto).unwrap_or_default();

    let in_tok = get_u64(&usage, 2);
    let out_tok = get_u64(&usage, 3);
    let cache_write = get_u64(&usage, 4);
    let cache_read = get_u64(&usage, 5);
    let ctx = in_tok + cache_write + cache_read;
    let max_ctx = get_u64(&ctx_meta, 4);
    let step_indices = extract_step_indices(data);
    let max_step_idx = step_indices.iter().copied().max().unwrap_or(-1);
    let origin_cascade_id = chat_bytes
        .map(|cb| extract_proto_map_string_value(cb, 20, "cascade_id").to_ascii_lowercase())
        .unwrap_or_default();
    let (ctx_breakdown, static_ctx_tok) = ctx_meta_bytes
        .map(|cb| extract_context_breakdown_and_static(cb, ctx))
        .unwrap_or((None, 0));

    let think_tok = get_u64(&usage, 9);
    let resp_tok = if has_key(&usage, 10) {
        get_u64(&usage, 10)
    } else {
        out_tok.saturating_sub(think_tok)
    };

    let ttft_opt = get_bytes(&chat, 11).and_then(parse_proto_duration_sec);
    let has_ttft = ttft_opt.is_some();
    let ttft = ttft_opt.unwrap_or(0.0);
    let stream = get_bytes(&chat, 12)
        .and_then(parse_proto_duration_sec)
        .unwrap_or(0.0);
    let tot_dur = ttft + stream;

    let mut model_name = get_trimmed_utf8(&chat, 21);
    if model_name.is_empty() {
        model_name = get_trimmed_utf8(&chat, 19);
    }
    if model_name.is_empty() {
        model_name = get_trimmed_utf8(&planner, 28);
    }

    let meta17 = get_bytes(&chat, 17).map(parse_proto);
    let err_code = meta17.as_ref().map(|m| get_u64(m, 5)).unwrap_or(0);
    let err_msg = meta17
        .as_ref()
        .map(|m| get_trimmed_utf8(m, 3))
        .unwrap_or_default();

    GenMetadataItem {
        idx,
        in_tok,
        out_tok,
        cache_write,
        cache_read,
        ctx,
        max_ctx,
        max_step_idx,
        step_indices,
        origin_cascade_id,
        static_ctx_tok,
        ctx_breakdown,
        model_name,
        think_tok,
        resp_tok,
        ttft,
        has_ttft,
        stream,
        tot_dur,
        e2e_dur: tot_dur,
        step_status: 0,
        step_tps: None,
        speed_eligible: false,
        ttft_eligible: false,
        speed_reason: "",
        err_code,
        err_msg,
    }
}

#[derive(Clone, Debug)]
pub struct StepTimingMeta {
    pub orig_step_idx: i64,
    pub origin_cascade_id: String,
    pub created_ns: Option<i128>,
    pub finished_gen_ns: Option<i128>,
    pub completed_ns: Option<i128>,
}

pub fn parse_step_timing_meta(step_idx: i64, metadata: Option<&[u8]>) -> StepTimingMeta {
    let Some(meta_bytes) = metadata else {
        return StepTimingMeta {
            orig_step_idx: step_idx,
            origin_cascade_id: String::new(),
            created_ns: None,
            finished_gen_ns: None,
            completed_ns: None,
        };
    };
    let meta = parse_proto(meta_bytes);
    let created_ns = get_bytes(&meta, 1).and_then(parse_proto_timestamp_ns);
    let finished_gen_ns = get_bytes(&meta, 7).and_then(parse_proto_timestamp_ns);
    let completed_ns = get_bytes(&meta, 8).and_then(parse_proto_timestamp_ns);

    let mut orig_step_idx = step_idx;
    let mut origin_cascade_id = String::new();
    if let Some(si_bytes) = get_bytes(&meta, 20) {
        let si = parse_proto(si_bytes);
        if let Some(ProtoField::Varint(v)) = si.get(&2) {
            orig_step_idx = *v as i64;
        }
        origin_cascade_id = get_trimmed_utf8(&si, 4).to_ascii_lowercase();
    }

    StepTimingMeta {
        orig_step_idx,
        origin_cascade_id,
        created_ns,
        finished_gen_ns,
        completed_ns,
    }
}

pub fn extract_step_origin_cascade_id(metadata: Option<&[u8]>) -> String {
    let Some(meta_bytes) = metadata else {
        return String::new();
    };
    let meta = parse_proto(meta_bytes);
    let Some(si_bytes) = get_bytes(&meta, 20) else {
        return String::new();
    };
    let si = parse_proto(si_bytes);
    get_trimmed_utf8(&si, 4).to_ascii_lowercase()
}

#[derive(Clone, Debug)]
pub struct CheckpointStepInfo {
    pub idx: i64,
    pub status: i64,
    pub cp_meta_idx: i64,
    pub origin_cascade_id: String,
    pub summary_bytes: usize,
    pub in_tok: u64,
    pub out_tok: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub think_tok: u64,
    pub resp_tok: u64,
    pub has_usage: bool,
}

pub fn parse_checkpoint_step_info(
    idx: i64,
    status: i64,
    metadata: Option<&[u8]>,
    step_payload: Option<&[u8]>,
) -> CheckpointStepInfo {
    let mut cp_meta_idx: i64 = -1;
    let mut origin_cascade_id = String::new();
    let mut in_tok: u64 = 0;
    let mut out_tok: u64 = 0;
    let mut cache_write: u64 = 0;
    let mut cache_read: u64 = 0;
    let mut think_tok: u64 = 0;
    let mut resp_tok: u64 = 0;

    if let Some(meta_bytes) = metadata {
        let meta = parse_proto(meta_bytes);
        if let Some(step_info_bytes) = get_bytes(&meta, 20) {
            let step_info = parse_proto(step_info_bytes);
            if let Some(ProtoField::Varint(v)) = step_info.get(&3) {
                cp_meta_idx = *v as i64;
            }
            origin_cascade_id = get_trimmed_utf8(&step_info, 4).to_ascii_lowercase();
        }
        if let Some(usage_bytes) = get_bytes(&meta, 9) {
            let usage = parse_proto(usage_bytes);
            in_tok = get_u64(&usage, 2);
            out_tok = get_u64(&usage, 3);
            cache_write = get_u64(&usage, 4);
            cache_read = get_u64(&usage, 5);
            think_tok = get_u64(&usage, 9);
            resp_tok = if has_key(&usage, 10) {
                get_u64(&usage, 10)
            } else {
                out_tok.saturating_sub(think_tok)
            };
        }
    }

    let mut summary_bytes: usize = 0;
    if let Some(payload_bytes) = step_payload {
        let top = parse_proto(payload_bytes);
        if let Some(cp_body_bytes) = get_bytes(&top, 30) {
            let cp_body = parse_proto(cp_body_bytes);
            if let Some(summary_buf) = get_bytes(&cp_body, 5) {
                summary_bytes = summary_buf.len();
            }
        }
    }

    let has_usage = in_tok + cache_write + cache_read + out_tok > 0;
    CheckpointStepInfo {
        idx,
        status,
        cp_meta_idx,
        origin_cascade_id,
        summary_bytes,
        in_tok,
        out_tok,
        cache_write,
        cache_read,
        think_tok,
        resp_tok,
        has_usage,
    }
}

pub fn extract_step_timestamp_parts(meta_buf: Option<&[u8]>) -> (u64, u64) {
    let Some(buf) = meta_buf else {
        return (0, 0);
    };
    let meta = parse_proto(buf);
    let Some(ts_bytes) = get_bytes(&meta, 1) else {
        return (0, 0);
    };
    let ts = parse_proto(ts_bytes);
    (get_u64(&ts, 1), get_u64(&ts, 2))
}

pub fn extract_step_start_ms(meta_buf: Option<&[u8]>) -> u64 {
    let (sec, nanos) = extract_step_timestamp_parts(meta_buf);
    if sec > 0 {
        sec * 1000 + (nanos / 1_000_000)
    } else {
        0
    }
}

pub fn extract_user_step_sig(step_idx: i64, meta_buf: Option<&[u8]>, plen: usize) -> String {
    if step_idx < 0 {
        return String::new();
    }
    let (sec, nanos) = extract_step_timestamp_parts(meta_buf);
    format!("{}:{}.{}:{}", step_idx, sec, nanos, plen)
}

pub fn is_cancel_text(msg: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(\bcontext\s+canceled\b|\bcancell?ed\s+by\s+user\b|\baborted\s+by\s+user\b|\buser\s+cancell?ed\b)")
            .unwrap()
    });
    re.is_match(msg.trim())
}

fn is_uuid_like_id(s: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^[0-9a-f-]{32,}(?:-\d+)*$").unwrap());
    re.is_match(s)
}

fn has_disallowed_ctrl(s: &str) -> bool {
    s.bytes()
        .any(|b| matches!(b, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f))
}

pub fn extract_proto_leaf_strings(buf: &[u8], depth: usize, out: &mut Vec<String>) {
    if buf.is_empty() || depth > 5 {
        return;
    }
    if buf.len() >= 6 {
        if let Ok(decoded) = std::str::from_utf8(buf) {
            let s = decoded.trim();
            if !s.is_empty() && !has_disallowed_ctrl(s) && !is_uuid_like_id(s) {
                out.push(s.to_string());
                return;
            }
        }
    }

    // Iterate wire fields in wire order (important: HashMap order is arbitrary,
    // whereas JS Map preserves insertion order; so we walk wire order directly here!)
    let mut i = 0usize;
    let n = buf.len();
    while i < n {
        let mut tag: u64 = 0;
        let mut shift: u32 = 0;
        while i < n {
            let b = buf[i];
            i += 1;
            if shift < 64 {
                tag |= ((b & 0x7f) as u64) << shift;
            }
            if (b & 0x80) == 0 {
                break;
            }
            shift += 7;
        }
        let fn_num = (tag >> 3) as u32;
        let wt = (tag & 7) as u8;
        if fn_num == 0 || fn_num > 10000 {
            break;
        }
        match wt {
            0 => {
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if (b & 0x80) == 0 {
                        break;
                    }
                }
            }
            2 => {
                let mut len: usize = 0;
                let mut s: u32 = 0;
                while i < n {
                    let b = buf[i];
                    i += 1;
                    if s < usize::BITS {
                        len |= ((b & 0x7f) as usize) << s;
                    }
                    if (b & 0x80) == 0 {
                        break;
                    }
                    s += 7;
                }
                if i.checked_add(len).map_or(true, |end| end > n) {
                    break;
                }
                let sub = &buf[i..i + len];
                i += len;
                extract_proto_leaf_strings(sub, depth + 1, out);
            }
            1 => {
                if i + 8 > n {
                    break;
                }
                extract_proto_leaf_strings(&buf[i..i + 8], depth + 1, out);
                i += 8;
            }
            5 => {
                if i + 4 > n {
                    break;
                }
                extract_proto_leaf_strings(&buf[i..i + 4], depth + 1, out);
                i += 4;
            }
            _ => break,
        }
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn extract_step17_message(step_payload: Option<&[u8]>, error_details: Option<&[u8]>) -> String {
    static ERR_KW_RE: OnceLock<Regex> = OnceLock::new();
    static ERR_KW_FALLBACK_RE: OnceLock<Regex> = OnceLock::new();

    let kw_re = ERR_KW_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:API error|request failed|stream|timeout|EOF|tls:|bad record|unavailable|503|429|ECONN|canceled|cancelled)")
            .unwrap()
    });

    let mut proto_strings = Vec::new();
    if let Some(sp) = step_payload {
        extract_proto_leaf_strings(sp, 0, &mut proto_strings);
    }
    if let Some(ed) = error_details {
        extract_proto_leaf_strings(ed, 0, &mut proto_strings);
    }

    for s in proto_strings.iter().rev() {
        if kw_re.is_match(s) {
            return truncate_chars(s, 200);
        }
    }
    if let Some(last) = proto_strings.last() {
        return truncate_chars(last, 200);
    }

    let mut chunks = Vec::new();
    if let Some(sp) = step_payload {
        chunks.push(String::from_utf8_lossy(sp).into_owned());
    }
    if let Some(ed) = error_details {
        chunks.push(String::from_utf8_lossy(ed).into_owned());
    }
    if chunks.is_empty() {
        return String::new();
    }

    let joined = chunks.join("\n");
    let mut cleaned_buf = String::with_capacity(joined.len());
    for ch in joined.chars() {
        let keep = ('\x20'..='\x7e').contains(&ch) || ('\u{4e00}'..='\u{9fff}').contains(&ch) || ch == '\n';
        cleaned_buf.push(if keep { ch } else { '\n' });
    }
    let cleaned: Vec<&str> = cleaned_buf
        .lines()
        .map(str::trim)
        .filter(|s| s.chars().count() >= 6 && !is_uuid_like_id(s))
        .collect();

    let fb_re = ERR_KW_FALLBACK_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:API error|request failed|stream|timeout|EOF|tls:|bad record|unavailable|503|429|ECONN)")
            .unwrap()
    });
    for s in cleaned.iter().rev() {
        if fb_re.is_match(s) {
            return truncate_chars(s, 200);
        }
    }
    cleaned
        .last()
        .map(|s| truncate_chars(s, 200))
        .unwrap_or_default()
}

pub fn sanitize_step7_error_details(error_details: Option<&[u8]>) -> String {
    let Some(bytes) = error_details else {
        return "执行失败".to_string();
    };
    let raw = String::from_utf8_lossy(bytes);
    let mut buf = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        let keep = ('\x20'..='\x7e').contains(&ch) || ('\u{4e00}'..='\u{9fff}').contains(&ch);
        if keep && !ch.is_whitespace() {
            buf.push(ch);
            prev_space = false;
        } else if !prev_space {
            buf.push(' ');
            prev_space = true;
        }
    }
    let trimmed = buf.trim();
    if trimmed.is_empty() {
        "执行失败".to_string()
    } else {
        truncate_chars(trimmed, 180)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enc_varint(mut v: u64) -> Vec<u8> {
        let mut out = Vec::new();
        while v >= 0x80 {
            out.push(((v & 0x7f) as u8) | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
        out
    }

    fn enc_field_varint(field: u32, val: u64) -> Vec<u8> {
        let mut out = enc_varint(((field as u64) << 3) | 0);
        out.extend(enc_varint(val));
        out
    }

    fn enc_field_bytes(field: u32, body: &[u8]) -> Vec<u8> {
        let mut out = enc_varint(((field as u64) << 3) | 2);
        out.extend(enc_varint(body.len() as u64));
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn test_parse_gen_metadata_row() {
        let mut usage = Vec::new();
        usage.extend(enc_field_varint(2, 1200));
        usage.extend(enc_field_varint(3, 450));
        usage.extend(enc_field_varint(4, 300));
        usage.extend(enc_field_varint(5, 8000));
        usage.extend(enc_field_varint(9, 150));
        usage.extend(enc_field_varint(10, 300));

        let ctx_meta = enc_field_varint(4, 1_048_576);
        let chat_start = enc_field_bytes(10, &ctx_meta);

        let mut ttft = enc_field_varint(1, 1);
        ttft.extend(enc_field_varint(2, 250_000_000));

        let mut stream = enc_field_varint(1, 4);
        stream.extend(enc_field_varint(2, 500_000_000));

        let mut chat = Vec::new();
        chat.extend(enc_field_bytes(4, &usage));
        chat.extend(enc_field_bytes(9, &chat_start));
        chat.extend(enc_field_bytes(11, &ttft));
        chat.extend(enc_field_bytes(12, &stream));
        chat.extend(enc_field_bytes(21, b"Gemini 4 Carbon (Medium)"));

        let mut packed_steps = Vec::new();
        packed_steps.extend(enc_varint(3));
        packed_steps.extend(enc_varint(9));

        let mut top = Vec::new();
        top.extend(enc_field_bytes(1, &chat));
        top.extend(enc_field_bytes(2, &packed_steps));

        let row = parse_gen_metadata_row(0, &top);
        assert_eq!(row.in_tok, 1200);
        assert_eq!(row.out_tok, 450);
        assert_eq!(row.cache_write, 300);
        assert_eq!(row.cache_read, 8000);
        assert_eq!(row.ctx, 9500);
        assert_eq!(row.max_ctx, 1_048_576);
        assert_eq!(row.max_step_idx, 9);
        assert_eq!(row.step_indices, vec![3, 9]);
        assert_eq!(row.think_tok, 150);
        assert_eq!(row.resp_tok, 300);
        assert!(row.has_ttft);
        assert!((row.ttft - 1.25).abs() < 1e-6);
        assert!((row.stream - 4.5).abs() < 1e-6);
        assert_eq!(row.model_name, "Gemini 4 Carbon (Medium)");
    }

    #[test]
    fn test_extract_extra_meta_cascade_id_and_static_context() {
        let mut g_sys = Vec::new();
        g_sys.extend(enc_field_bytes(1, b"System Prompt"));
        g_sys.extend(enc_field_varint(2, 1));
        g_sys.extend(enc_field_varint(4, 10_000));

        let mut g_tools = Vec::new();
        g_tools.extend(enc_field_bytes(1, b"Tools"));
        g_tools.extend(enc_field_varint(2, 2));
        g_tools.extend(enc_field_varint(4, 10_000));

        let mut g_msgs = Vec::new();
        g_msgs.extend(enc_field_bytes(1, b"Chat Messages"));
        g_msgs.extend(enc_field_varint(2, 7));
        g_msgs.extend(enc_field_varint(4, 80_000));

        let mut tb = Vec::new();
        tb.extend(enc_field_bytes(1, &g_sys));
        tb.extend(enc_field_bytes(1, &g_tools));
        tb.extend(enc_field_bytes(1, &g_msgs));

        let mut ctx_meta = Vec::new();
        ctx_meta.extend(enc_field_bytes(3, &tb));
        ctx_meta.extend(enc_field_varint(4, 512_000));
        let chat_start = enc_field_bytes(10, &ctx_meta);

        let mut usage = Vec::new();
        usage.extend(enc_field_varint(2, 20_000));
        usage.extend(enc_field_varint(5, 100_000)); // prompt = 120_000 vs raw 100_000 -> 1.2x scale

        let mut kv1 = Vec::new();
        kv1.extend(enc_field_bytes(1, b"cascade_id"));
        kv1.extend(enc_field_bytes(2, b"AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"));
        let mut kv2 = Vec::new();
        kv2.extend(enc_field_bytes(1, b"model_enum"));
        kv2.extend(enc_field_bytes(2, b"MODEL_PLACEHOLDER_M999"));

        let mut chat = Vec::new();
        chat.extend(enc_field_bytes(4, &usage));
        chat.extend(enc_field_bytes(9, &chat_start));
        chat.extend(enc_field_bytes(20, &kv1));
        chat.extend(enc_field_bytes(20, &kv2));

        let top = enc_field_bytes(1, &chat);
        let row = parse_gen_metadata_row(1, &top);
        assert_eq!(row.origin_cascade_id, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        // static_raw = 20_000 / 100_000 * 120_000 = 24_000
        assert_eq!(row.static_ctx_tok, 24_000);
        assert!(!row.has_ttft);
    }

    #[test]
    fn test_extract_10_category_context_breakdown() {
        let enc_child = |name: &str, tok: u64| {
            let mut c = enc_field_bytes(1, name.as_bytes());
            c.extend(enc_field_varint(3, tok));
            c
        };

        let mut g_sys = enc_field_bytes(1, b"System Prompt");
        g_sys.extend(enc_field_varint(2, 1));
        g_sys.extend(enc_field_varint(4, 10_000));
        g_sys.extend(enc_field_bytes(5, &enc_child("identity", 10_000)));

        let mut g_tools = enc_field_bytes(1, b"Tools");
        g_tools.extend(enc_field_varint(2, 2));
        g_tools.extend(enc_field_varint(4, 9_000));
        g_tools.extend(enc_field_bytes(5, &enc_child("read_file", 7_500)));
        g_tools.extend(enc_field_bytes(5, &enc_child("call_mcp_tool", 1_500)));

        let mut g_rules = enc_field_bytes(1, b"Rules");
        g_rules.extend(enc_field_varint(2, 3));
        g_rules.extend(enc_field_varint(4, 5_000));

        let mut g_mcp = enc_field_bytes(1, b"Mcp Tools");
        g_mcp.extend(enc_field_varint(2, 4));
        g_mcp.extend(enc_field_varint(4, 500));

        let mut g_skills = enc_field_bytes(1, b"Skills");
        g_skills.extend(enc_field_varint(2, 5));
        g_skills.extend(enc_field_varint(4, 3_000));

        let mut g_msgs = enc_field_bytes(1, b"Chat Messages");
        g_msgs.extend(enc_field_varint(2, 7));
        g_msgs.extend(enc_field_varint(4, 72_500));
        g_msgs.extend(enc_field_bytes(5, &enc_child("0: USER_INPUT", 2_000)));
        g_msgs.extend(enc_field_bytes(5, &enc_child("1: PLANNER_RESPONSE", 18_000)));
        g_msgs.extend(enc_field_bytes(5, &enc_child("2: GENERIC", 45_000)));
        g_msgs.extend(enc_field_bytes(5, &enc_child("3: CHECKPOINT", 5_500)));
        g_msgs.extend(enc_field_bytes(5, &enc_child("4: SYSTEM_MESSAGE", 2_000)));

        let mut tb = Vec::new();
        tb.extend(enc_field_bytes(1, &g_sys));
        tb.extend(enc_field_bytes(1, &g_tools));
        tb.extend(enc_field_bytes(1, &g_rules));
        tb.extend(enc_field_bytes(1, &g_mcp));
        tb.extend(enc_field_bytes(1, &g_skills));
        tb.extend(enc_field_bytes(1, &g_msgs));

        let mut ctx_meta = enc_field_bytes(3, &tb);
        ctx_meta.extend(enc_field_varint(4, 512_000));
        // Raw total = 100_000, API prompt_tokens = 110_000 (1.1x scale)
        let (bd_opt, static_tok) = extract_context_breakdown_and_static(&ctx_meta, 110_000);
        let bd = bd_opt.expect("breakdown should exist");
        assert_eq!(bd.total(), 110_000);
        assert_eq!(bd.tool_results, 49_500);
        assert_eq!(bd.assistant, 19_800);
        assert_eq!(bd.system_prompt, 11_000);
        assert_eq!(bd.system_tools, 8_250);
        assert_eq!(bd.user_rules, 5_500);
        assert_eq!(bd.checkpoint, 6_050);
        assert_eq!(bd.skills, 3_300);
        assert_eq!(bd.subagent, 2_200);
        assert_eq!(bd.user_input, 2_200);
        assert_eq!(bd.mcp_tools, 2_200);
        // static_raw = 10_000 + 9_000 + 5_000 + 500 + 3_000 = 27_500 -> * 1.1 = 30_250
        assert_eq!(static_tok, 30_250);
    }

    #[test]
    fn test_parse_checkpoint_usage_and_origin_cid() {
        let mut si = Vec::new();
        si.extend(enc_field_varint(3, 62));
        si.extend(enc_field_bytes(4, b"11111111-2222-3333-4444-555555555555"));

        let mut usage = Vec::new();
        usage.extend(enc_field_varint(2, 27_876));
        usage.extend(enc_field_varint(3, 5_373));
        usage.extend(enc_field_varint(5, 492_459));
        usage.extend(enc_field_varint(9, 63));
        usage.extend(enc_field_varint(10, 5_310));

        let mut meta = Vec::new();
        meta.extend(enc_field_bytes(9, &usage));
        meta.extend(enc_field_bytes(20, &si));

        let summary_payload = enc_field_bytes(30, &enc_field_bytes(5, b"compaction summary bytes"));
        let cp = parse_checkpoint_step_info(184, STEP_STATUS_DONE, Some(&meta), Some(&summary_payload));
        assert_eq!(cp.idx, 184);
        assert_eq!(cp.cp_meta_idx, 62);
        assert_eq!(cp.origin_cascade_id, "11111111-2222-3333-4444-555555555555");
        assert!(cp.has_usage);
        assert_eq!(cp.in_tok, 27_876);
        assert_eq!(cp.cache_read, 492_459);
        assert_eq!(cp.out_tok, 5_373);
        assert_eq!(cp.think_tok, 63);
        assert_eq!(cp.resp_tok, 5_310);
        assert_eq!(cp.summary_bytes, 24);
    }

    #[test]
    fn test_cancel_and_step17_leaf_extraction() {
        assert!(is_cancel_text("Request context canceled"));
        assert!(is_cancel_text("Aborted by user"));
        assert!(!is_cancel_text("API error 503: service unavailable"));

        let inner_err = enc_field_bytes(3, b"API error 503: Model temporarily unavailable");
        let outer = enc_field_bytes(1, &inner_err);
        let msg = extract_step17_message(Some(&outer), None);
        assert_eq!(msg, "API error 503: Model temporarily unavailable");
    }
}
