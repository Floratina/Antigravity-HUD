//! Antigravity `language_server.log` Retry Tail Parser (1:1 port of `core/daemon/ls-log.mjs`)

use chrono::{Datelike, Local, TimeZone};
use regex_lite::Regex;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LsRetryInfo {
    pub attempt: u32,
    pub reason: String,
    pub delay: String,
    pub ts_ms: u64,
}

pub fn file_mtime_ms_and_size(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((mtime_ms, meta.len()))
}

pub fn get_ls_log_sig(ls_log_file: &Path) -> String {
    match file_mtime_ms_and_size(ls_log_file) {
        Some((mtime_ms, size)) => format!("{}:{}", mtime_ms, size),
        None => String::new(),
    }
}

pub fn read_recent_ls_retry_info(ls_log_file: &Path, since_ms: u64, now_ms: u64) -> Option<LsRetryInfo> {
    let (mtime_ms, size) = file_mtime_ms_and_size(ls_log_file)?;
    if size == 0 {
        return None;
    }
    if since_ms > 0 && mtime_ms + 2000 < since_ms {
        return None;
    }

    let read_bytes = size.min(16384);
    let mut f = File::open(ls_log_file).ok()?;
    f.seek(SeekFrom::Start(size - read_bytes)).ok()?;
    let mut buf = vec![0u8; read_bytes as usize];
    f.read_exact(&mut buf).ok()?;

    let text = String::from_utf8_lossy(&buf);
    parse_recent_ls_retry_from_text(&text, since_ms, now_ms)
}

pub fn parse_recent_ls_retry_from_text(text: &str, since_ms: u64, now_ms: u64) -> Option<LsRetryInfo> {
    static NOISE_RE: OnceLock<Regex> = OnceLock::new();
    static RETRY_RE: OnceLock<Regex> = OnceLock::new();

    let noise_re = NOISE_RE
        .get_or_init(|| Regex::new(r"(?i)play\.googleapis\.com/log|llm_monitor\.go|sir_flash_lite").unwrap());
    let retry_re = RETRY_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:^|\s)[IWE](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.\d+.*?(?:CallWithRetry|Run):\s*attempt\s*(\d+)\s*failed\s*\((.+)\)(?:,\s*retrying\s+in\s+(\S+))?\s*$",
        )
        .unwrap()
    });

    let min_ts = (since_ms.saturating_sub(2000)).max(now_ms.saturating_sub(300_000));
    let now_local = Local.timestamp_millis_opt(now_ms as i64).single().unwrap_or_else(Local::now);
    let cur_year = now_local.year();

    for raw_line in text.split('\n').rev() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() || noise_re.is_match(line) {
            continue;
        }
        let Some(caps) = retry_re.captures(line) else {
            continue;
        };

        let month: u32 = caps.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(1);
        let day: u32 = caps.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(1);
        let hour: u32 = caps.get(3).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
        let min: u32 = caps.get(4).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
        let sec: u32 = caps.get(5).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);

        let Some(mut dt) = Local
            .with_ymd_and_hms(cur_year, month, day, hour, min, sec)
            .earliest()
        else {
            continue;
        };

        let mut ts_ms = dt.timestamp_millis().max(0) as u64;
        if ts_ms > now_ms + 86_400_000 * 30 {
            if let Some(prev_year_dt) = Local
                .with_ymd_and_hms(cur_year - 1, month, day, hour, min, sec)
                .earliest()
            {
                dt = prev_year_dt;
                ts_ms = dt.timestamp_millis().max(0) as u64;
            }
        }
        let _ = dt;

        if ts_ms < min_ts {
            break;
        }

        let attempt: u32 = caps
            .get(6)
            .and_then(|m| m.as_str().parse().ok())
            .unwrap_or(1)
            .max(1);
        let mut reason = caps.get(7).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
        let mut delay = caps.get(8).map(|m| m.as_str().trim().to_string()).unwrap_or_default();

        // Handle greedy (.+) when `, retrying in <delay>` is absent vs present
        if delay.is_empty() {
            if let Some(idx) = reason.rfind("), retrying in ") {
                delay = reason[idx + "), retrying in ".len()..].trim().to_string();
                reason.truncate(idx);
            }
        }

        return Some(LsRetryInfo {
            attempt,
            reason,
            delay,
            ts_ms,
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_ls_retry_line() {
        let now = Local.with_ymd_and_hms(2026, 11, 26, 16, 55, 10).unwrap();
        let now_ms = now.timestamp_millis() as u64;
        let sample = concat!(
            "I1126 16:54:50.123456 1234 llm_monitor.go:88] CallWithRetry: attempt 1 failed (ignored), retrying in 1s\n",
            "W1126 16:55:02.654321 1234 client.go:142] CallWithRetry: attempt 2 failed (503 Service Unavailable), retrying in 4s\n"
        );
        let res = parse_recent_ls_retry_from_text(sample, now_ms - 30_000, now_ms).unwrap();
        assert_eq!(res.attempt, 2);
        assert_eq!(res.reason, "503 Service Unavailable");
        assert_eq!(res.delay, "4s");
    }
}
