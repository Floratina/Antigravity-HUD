#![cfg_attr(windows, windows_subsystem = "windows")]

use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn is_sensitive_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    ["TOKEN", "SECRET", "KEY", "AUTH", "PASS", "COOKIE", "CREDENTIAL"]
        .iter()
        .any(|needle| upper.contains(needle))
}

struct ProbeLogger {
    log_paths: Vec<PathBuf>,
    heartbeat_paths: Vec<PathBuf>,
}

impl ProbeLogger {
    fn new() -> Self {
        let mut log_paths = Vec::new();
        let mut heartbeat_paths = Vec::new();

        if let Ok(exe) = env::current_exe() {
            if let Some(dir) = exe.parent() {
                log_paths.push(dir.join("probe.log"));
                heartbeat_paths.push(dir.join("heartbeat.txt"));
            }
        }

        if let Ok(data_dir) = env::var("ANTIGRAVITY_EXECUTABLE_DATA_DIR") {
            let dir = PathBuf::from(data_dir);
            let _ = fs::create_dir_all(&dir);
            let p = dir.join("probe.log");
            if !log_paths.contains(&p) {
                log_paths.push(p);
                heartbeat_paths.push(dir.join("heartbeat.txt"));
            }
        }

        Self {
            log_paths,
            heartbeat_paths,
        }
    }

    fn log(&self, line: &str) {
        let formatted = format!("[t={}] {}\n", epoch_secs(), line);
        let _ = std::io::stdout().write_all(formatted.as_bytes());
        let _ = std::io::stdout().flush();

        for path in &self.log_paths {
            if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
                let _ = f.write_all(formatted.as_bytes());
                let _ = f.flush();
            }
        }
    }

    fn write_heartbeat(&self, pid: u32, tick: u64) {
        let content = format!("pid={}\nt={}\ntick={}\n", pid, epoch_secs(), tick);
        for path in &self.heartbeat_paths {
            let _ = fs::write(path, &content);
        }
    }
}

fn probe_cdp() -> String {
    let appdata = match env::var("APPDATA") {
        Ok(v) if !v.is_empty() => v,
        _ => return "FAIL: APPDATA env missing".to_string(),
    };
    let port_file = Path::new(&appdata)
        .join("Antigravity")
        .join("DevToolsActivePort");
    let raw = match fs::read_to_string(&port_file) {
        Ok(s) => s,
        Err(e) => return format!("FAIL: cannot read {:?} ({})", port_file, e),
    };
    let mut lines = raw.lines();
    let port_str = lines.next().unwrap_or("").trim();
    let port: u16 = match port_str.parse() {
        Ok(p) if p > 0 => p,
        _ => return format!("FAIL: invalid port '{}' in {:?}", port_str, port_file),
    };

    let addr: SocketAddr = format!("127.0.0.1:{}", port).parse().unwrap();
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(1500)) {
        Ok(s) => s,
        Err(e) => return format!("FAIL: port={} TCP connect error ({})", port, e),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1500)));

    let req = format!(
        "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        port
    );
    if let Err(e) = stream.write_all(req.as_bytes()) {
        return format!("FAIL: port={} HTTP write error ({})", port, e);
    }

    let mut resp = String::new();
    let _ = stream.read_to_string(&mut resp);
    let status_line = resp.lines().next().unwrap_or("(empty)");
    let target_count = resp.matches("webSocketDebuggerUrl").count();
    format!(
        "OK: port={} status='{}' cdp_targets={}",
        port, status_line, target_count
    )
}

fn probe_conversations_db() -> String {
    let profile = match env::var("USERPROFILE") {
        Ok(v) if !v.is_empty() => v,
        _ => return "FAIL: USERPROFILE env missing".to_string(),
    };
    let conv_dir = Path::new(&profile)
        .join(".gemini")
        .join("antigravity")
        .join("conversations");
    let entries = match fs::read_dir(&conv_dir) {
        Ok(e) => e,
        Err(e) => return format!("FAIL: cannot list {:?} ({})", conv_dir, e),
    };

    let mut db_count = 0usize;
    let mut latest: Option<(SystemTime, PathBuf)> = None;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) == Some("db") {
            db_count += 1;
            if let Ok(meta) = entry.metadata() {
                if let Ok(mtime) = meta.modified() {
                    if latest.as_ref().map(|(t, _)| mtime > *t).unwrap_or(true) {
                        latest = Some((mtime, p));
                    }
                }
            }
        }
    }

    let Some((_, latest_path)) = latest else {
        return format!("OK(empty): dir readable, db_count={}", db_count);
    };

    let mut header = [0u8; 16];
    match File::open(&latest_path).and_then(|mut f| f.read_exact(&mut header)) {
        Ok(()) => {
            let valid_sqlite = &header == b"SQLite format 3\0";
            let fname = latest_path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("?");
            format!(
                "OK: db_count={} latest='{}' sqlite_header_valid={}",
                db_count, fname, valid_sqlite
            )
        }
        Err(e) => format!("FAIL: db_count={} cannot read {:?} ({})", db_count, latest_path, e),
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let run_once = args.iter().any(|a| a == "--once");
    let pid = std::process::id();
    let logger = Arc::new(ProbeLogger::new());

    logger.log(&format!(
        "=== SIDECAR PROBE STARTED pid={} run_once={} ===",
        pid, run_once
    ));
    logger.log(&format!(
        "exe={:?} cwd={:?}",
        env::current_exe().ok(),
        env::current_dir().ok()
    ));

    let mut agy_env_summary = Vec::new();
    for (k, v) in env::vars() {
        if k.to_ascii_uppercase().starts_with("ANTIGRAVITY") {
            if is_sensitive_key(&k) {
                agy_env_summary.push(format!("{}=<redacted>", k));
            } else {
                agy_env_summary.push(format!("{}={}", k, v));
            }
        }
    }
    agy_env_summary.sort();
    logger.log(&format!("antigravity_env={:?}", agy_env_summary));

    logger.log(&format!("probe_cdp => {}", probe_cdp()));
    logger.log(&format!("probe_db  => {}", probe_conversations_db()));
    logger.write_heartbeat(pid, 0);

    if run_once {
        logger.log("=== SIDECAR PROBE FINISHED (--once) ===");
        return;
    }

    let stop_flag = Arc::new(AtomicBool::new(false));
    {
        let logger_stdin = Arc::clone(&logger);
        thread::spawn(move || {
            let mut buf = [0u8; 64];
            let mut stdin = std::io::stdin();
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) => {
                        logger_stdin.log("INFO: stdin reached EOF (normal for Sidecar; staying alive)");
                        break;
                    }
                    Ok(_) => {}
                    Err(e) => {
                        logger_stdin.log(&format!("INFO: stdin read error ({})", e));
                        break;
                    }
                }
            }
        });
    }

    let mut tick: u64 = 0;
    while !stop_flag.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_secs(3));
        tick += 1;
        logger.write_heartbeat(pid, tick);
    }

    logger.log(&format!(
        "=== SIDECAR PROBE EXITING CLEANLY pid={} tick={} ===",
        pid, tick
    ));
}
