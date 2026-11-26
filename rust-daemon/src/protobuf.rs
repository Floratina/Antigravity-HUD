//! Zero-dependency Wire Protobuf & Step Metadata Parser (1:1 port of `core/daemon/protobuf.mjs`)

use regex_lite::Regex;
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

fn get_u64(map: &ProtoMap<'_>, key: u32) -> u64 {
    match map.get(&key) {
        Some(ProtoField::Varint(v)) => *v,
        _ => 0,
    }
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

pub fn extract_max_step_idx(field: Option<&ProtoField<'_>>) -> i64 {
    match field {
        Some(ProtoField::Varint(v)) => *v as i64,
        Some(ProtoField::Bytes(raw)) => {
            if raw.is_empty() {
                return -1;
            }
            let mut i = 0usize;
            let mut max_val: i64 = -1;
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
                let signed_val = val as i64;
                if signed_val > max_val {
                    max_val = signed_val;
                }
            }
            max_val
        }
        None => -1,
    }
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
    pub model_name: String,
    pub think_tok: u64,
    pub resp_tok: u64,
    pub ttft: f64,
    pub stream: f64,
    pub tot_dur: f64,
    pub err_code: u64,
    pub err_msg: String,
}

pub fn parse_gen_metadata_row(idx: i64, data: &[u8]) -> GenMetadataItem {
    let top = parse_proto(data);
    let chat = get_bytes(&top, 1).map(parse_proto).unwrap_or_default();
    let usage = get_bytes(&chat, 4).map(parse_proto).unwrap_or_default();
    let chat_start = get_bytes(&chat, 9).map(parse_proto).unwrap_or_default();
    let ctx_meta = get_bytes(&chat_start, 10).map(parse_proto).unwrap_or_default();
    let ttft_map = get_bytes(&chat, 11).map(parse_proto).unwrap_or_default();
    let stream_map = get_bytes(&chat, 12).map(parse_proto).unwrap_or_default();
    let planner = get_bytes(&top, 3).map(parse_proto).unwrap_or_default();

    let in_tok = get_u64(&usage, 2);
    let out_tok = get_u64(&usage, 3);
    let cache_write = get_u64(&usage, 4);
    let cache_read = get_u64(&usage, 5);
    let max_ctx = get_u64(&ctx_meta, 4);
    let max_step_idx = extract_max_step_idx(top.get(&2));
    let think_tok = get_u64(&usage, 9);
    let resp_tok = get_u64(&usage, 10);
    let ttft = (get_u64(&ttft_map, 1) as f64) + (get_u64(&ttft_map, 2) as f64) / 1e9;
    let stream = (get_u64(&stream_map, 1) as f64) + (get_u64(&stream_map, 2) as f64) / 1e9;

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
        ctx: in_tok + cache_write + cache_read,
        max_ctx,
        max_step_idx,
        model_name,
        think_tok,
        resp_tok,
        ttft,
        stream,
        tot_dur: ttft + stream,
        err_code,
        err_msg,
    }
}

#[derive(Clone, Debug)]
pub struct CheckpointStepInfo {
    pub idx: i64,
    pub cp_meta_idx: i64,
    pub summary_bytes: usize,
}

pub fn parse_checkpoint_step_info(
    idx: i64,
    _status: i64,
    metadata: Option<&[u8]>,
    step_payload: Option<&[u8]>,
) -> CheckpointStepInfo {
    let mut cp_meta_idx: i64 = -1;
    if let Some(meta_bytes) = metadata {
        let meta = parse_proto(meta_bytes);
        if let Some(step_info_bytes) = get_bytes(&meta, 20) {
            let step_info = parse_proto(step_info_bytes);
            if let Some(ProtoField::Varint(v)) = step_info.get(&3) {
                cp_meta_idx = *v as i64;
            }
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

    CheckpointStepInfo {
        idx,
        cp_meta_idx,
        summary_bytes,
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
        assert_eq!(row.think_tok, 150);
        assert_eq!(row.resp_tok, 300);
        assert!((row.ttft - 1.25).abs() < 1e-6);
        assert!((row.stream - 4.5).abs() < 1e-6);
        assert_eq!(row.model_name, "Gemini 4 Carbon (Medium)");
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
