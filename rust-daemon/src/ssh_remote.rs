//! Opt-In In-Memory SSH Remote Telemetry Reader (1:1 port of `core/daemon/ssh-remote.mjs`)
//!
//! Queries remote `~/.gemini/antigravity/conversations/<cid>.db` in read-only mode over SSH,
//! stripping all prompt/response/checkpoint text on the remote host before transmission.
//! Uses `CREATE_NO_WINDOW` on Windows so background `ssh.exe` calls never flash a console window.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64_STD;
use regex_lite::Regex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const SYNC_INTERVAL_MS: u128 = 4_000;
const NOT_FOUND_COOLDOWN_MS: u128 = 25_000;
const MAX_REMOTE_SESSIONS: usize = 24;
const MAX_SYNTH_CHECKPOINT_BYTES: usize = 4 * 1024 * 1024;

const REMOTE_PY_EXTRACTOR: &str = r#"import base64, json, os, sqlite3, sys, urllib.parse

def read_varint(buf, i):
    val = shift = 0
    n = len(buf)
    while i < n:
        b = buf[i]; i += 1
        val |= (b & 0x7f) << shift
        if not (b & 0x80): break
        shift += 7
    return val, i

def enc_varint(out, v):
    while v >= 0x80:
        out.append((v & 0x7f) | 0x80)
        v >>= 7
    out.append(v)

def filter_proto(buf, keep):
    if not buf: return b""
    out = bytearray()
    i, n = 0, len(buf)
    while i < n:
        start = i
        tag, i = read_varint(buf, i)
        fn, wt = tag >> 3, tag & 7
        if fn <= 0 or fn > 10000: break
        if wt == 0:
            _, i = read_varint(buf, i)
            if fn in keep: out.extend(buf[start:i])
        elif wt == 2:
            ln, val_start = read_varint(buf, i)
            i = val_start + ln
            if ln < 0 or i > n: break
            if fn in keep:
                sub = keep[fn]
                if isinstance(sub, dict):
                    f_sub = filter_proto(buf[val_start:i], sub)
                    enc_varint(out, tag)
                    enc_varint(out, len(f_sub))
                    out.extend(f_sub)
                else:
                    out.extend(buf[start:i])
        elif wt == 1:
            i += 8
            if i <= n and fn in keep: out.extend(buf[start:i])
        elif wt == 5:
            i += 4
            if i <= n and fn in keep: out.extend(buf[start:i])
        else:
            break
    return bytes(out)

def extract_cp_summary_len(buf):
    if not buf: return 0
    i, n = 0, len(buf)
    while i < n:
        tag, i = read_varint(buf, i)
        fn, wt = tag >> 3, tag & 7
        if fn <= 0 or fn > 10000: break
        if wt == 0:
            _, i = read_varint(buf, i)
        elif wt == 2:
            ln, val_start = read_varint(buf, i)
            i = val_start + ln
            if ln < 0 or i > n: break
            if fn == 30:
                j, m = val_start, i
                while j < m:
                    t2, j = read_varint(buf, j)
                    fn2, wt2 = t2 >> 3, t2 & 7
                    if wt2 == 0: _, j = read_varint(buf, j)
                    elif wt2 == 2:
                        ln2, vs2 = read_varint(buf, j)
                        j = vs2 + ln2
                        if ln2 < 0 or j > m: break
                        if fn2 == 5: return ln2
                    elif wt2 == 1: j += 8
                    elif wt2 == 5: j += 4
                    else: break
        elif wt == 1: i += 8
        elif wt == 5: i += 4
        else: break
    return 0

GEN_KEEP = {
    1: {
        4: {2: 1, 3: 1, 4: 1, 5: 1, 9: 1, 10: 1},
        9: {10: {3: {1: {1: 1, 2: 1, 4: 1}}, 4: 1}},
        11: {1: 1, 2: 1},
        12: {1: 1, 2: 1},
        17: {3: 1, 5: 1},
        19: 1,
        20: {1: 1, 2: 1},
        21: 1
    },
    2: 1,
    3: {28: 1}
}
META_KEEP = {
    1: {1: 1, 2: 1},
    7: {1: 1, 2: 1},
    8: {1: 1, 2: 1},
    9: {2: 1, 3: 1, 4: 1, 5: 1, 9: 1, 10: 1},
    20: {2: 1, 3: 1, 4: 1}
}

def extract_origin_cid(meta_buf):
    if not meta_buf: return ""
    i, n = 0, len(meta_buf)
    while i < n:
        tag, i = read_varint(meta_buf, i)
        fn, wt = tag >> 3, tag & 7
        if fn <= 0 or fn > 10000: break
        if wt == 0: _, i = read_varint(meta_buf, i)
        elif wt == 2:
            ln, vs = read_varint(meta_buf, i)
            i = vs + ln
            if ln < 0 or i > n: break
            if fn == 20:
                j, m = vs, i
                while j < m:
                    t2, j = read_varint(meta_buf, j)
                    fn2, wt2 = t2 >> 3, t2 & 7
                    if wt2 == 0: _, j = read_varint(meta_buf, j)
                    elif wt2 == 2:
                        ln2, vs2 = read_varint(meta_buf, j)
                        j = vs2 + ln2
                        if ln2 < 0 or j > m: break
                        if fn2 == 4:
                            return meta_buf[vs2:j].decode("utf-8", "ignore").strip().lower()
                    elif wt2 == 1: j += 8
                    elif wt2 == 5: j += 4
                    else: break
        elif wt == 1: i += 8
        elif wt == 5: i += 4
        else: break
    return ""

cid, prev_sig, start_idx = sys.argv[2], sys.argv[3], int(sys.argv[4])
norm_cid = cid.strip().lower()
is_own = lambda mb: (not extract_origin_cid(mb)) or (extract_origin_cid(mb) == norm_cid)
p = os.path.expanduser(f"~/.gemini/antigravity/conversations/{cid}.db")
if not os.path.isfile(p):
    print(json.dumps({"found": False}))
    sys.exit(0)
st = os.stat(p)
wp = p + "-wal"
wst = os.stat(wp) if os.path.isfile(wp) else None
sig = f"{int(st.st_mtime*1000)}:{st.st_size}|" + (f"{int(wst.st_mtime*1000)}:{wst.st_size}" if wst else "0:0")
if sig == prev_sig:
    print(json.dumps({"found": True, "unchanged": True, "sig": sig}))
    sys.exit(0)
b64 = lambda b: base64.b64encode(b).decode("ascii") if b else None
uri = "file:" + urllib.parse.quote(p, safe="/:") + "?mode=ro"
con = sqlite3.connect(uri, uri=True, timeout=0.5)
try:
    cur = con.cursor()
    cnt, max_idx = cur.execute("SELECT COUNT(*), COALESCE(MAX(idx), -1) FROM gen_metadata").fetchone()
    if cnt == 0 or max_idx < 0:
        print(json.dumps({"found": True, "sig": sig, "metaStat": {"cnt": 0, "maxIdx": -1}}))
        sys.exit(0)
    u_idxs = [r[0] for r in cur.execute("SELECT idx, metadata FROM steps WHERE step_type = 14 ORDER BY idx ASC").fetchall() if is_own(r[1])]
    last_u = u_idxs[-1] if u_idxs else -1
    u_meta = None
    if last_u >= 0:
        r = cur.execute("SELECT metadata, length(step_payload) FROM steps WHERE idx = ?", (last_u,)).fetchone()
        if r: u_meta = {"metadata": b64(filter_proto(r[0], META_KEEP)), "plen": r[1] or 0}
    s_cnt, s_max = cur.execute("SELECT COUNT(*), COALESCE(MAX(idx), -1) FROM steps").fetchone()
    cp_rows = [{"idx": r[0], "status": r[1], "metadata": b64(filter_proto(r[2], META_KEEP)), "summaryLen": extract_cp_summary_len(r[3])} for r in cur.execute("SELECT idx, status, metadata, step_payload FROM steps WHERE step_type = 23 ORDER BY idx ASC").fetchall() if is_own(r[2])]
    cp_row = next((c for c in reversed(cp_rows) if c["status"] == 3), None)
    act = [{"idx": r[0], "step_type": r[1], "status": r[2], "metadata": b64(filter_proto(r[3], META_KEEP)), "plen": r[4] or 0} for r in cur.execute("SELECT idx, step_type, status, metadata, length(step_payload) FROM steps WHERE status IN (1, 2, 8, 9, 11) ORDER BY idx DESC LIMIT 20").fetchall() if is_own(r[3])][:10]
    def pack_step(r):
        if not r: return None
        err = r[3][:240] if isinstance(r[3], (bytes, bytearray)) else (r[3].encode("utf-8")[:240] if isinstance(r[3], str) else None)
        sp = r[4][:1024] if (r[1] == 17 and isinstance(r[4], (bytes, bytearray))) else None
        return {"idx": r[0], "step_type": r[1], "status": r[2], "error_details": b64(err), "step_payload": b64(sp), "metadata": b64(filter_proto(r[5], META_KEEP))}
    m_row = next((pack_step(r) for r in cur.execute("SELECT idx, step_type, status, error_details, CASE WHEN step_type = 17 THEN step_payload ELSE NULL END, metadata FROM steps WHERE step_type IN (15, 17, 23) ORDER BY idx DESC LIMIT 32").fetchall() if is_own(r[5])), None)
    nu_row = next((pack_step(r) for r in cur.execute("SELECT idx, step_type, status, error_details, CASE WHEN step_type = 17 THEN step_payload ELSE NULL END, metadata FROM steps WHERE step_type != 14 ORDER BY idx DESC LIMIT 32").fetchall() if is_own(r[5])), None)
    step15_rows = [{"idx": r[0], "step_type": 15, "status": r[1], "metadata": b64(filter_proto(r[2], META_KEEP)), "plen": 0} for r in cur.execute("SELECT idx, status, metadata FROM steps WHERE step_type = 15 ORDER BY idx ASC").fetchall() if is_own(r[2])]
    lg = cur.execute("SELECT size, length(data) FROM gen_metadata WHERE idx = ?", (max_idx,)).fetchone()
    lg_row = {"size": lg[0], "dlen": lg[1] or 0} if lg else None
    t_cnt = sum(1 for r in cur.execute("SELECT metadata FROM steps WHERE step_type = 15 AND idx > ?", (last_u,)).fetchall() if is_own(r[0]))
    g_rows = [{"idx": r[0], "data": b64(filter_proto(r[1], GEN_KEEP))} for r in cur.execute("SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC", (start_idx,)).fetchall()]
    print(json.dumps({"found": True, "sig": sig, "metaStat": {"cnt": cnt, "maxIdx": max_idx}, "userStepIdxs": u_idxs, "lastUserMetaRow": u_meta, "stepStat": {"cnt": s_cnt, "maxIdx": s_max}, "lastCpRow": cp_row, "cpRows": cp_rows, "step15Rows": step15_rows, "activeStepRows": act, "lastModelStepRow": m_row, "latestNonUserStep": nu_row, "lastGenMetaRow": lg_row, "turnStat": {"cnt": t_cnt}, "startIdx": start_idx, "genRows": g_rows}))
finally:
    con.close()"#;

pub fn validate_ssh_host(host: &str) -> bool {
    static HOST_RE: OnceLock<Regex> = OnceLock::new();
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    let re = HOST_RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9_@][a-zA-Z0-9._:@-]{0,127}$").unwrap());
    re.is_match(trimmed)
}

pub fn validate_cid(cid: &str) -> bool {
    static CID_RE: OnceLock<Regex> = OnceLock::new();
    let re = CID_RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9_-]{8,128}$").unwrap());
    re.is_match(cid.trim())
}

pub fn normalize_ssh_hosts(hosts: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in hosts {
        let t = raw.trim();
        if validate_ssh_host(t) && seen.insert(t.to_string()) {
            out.push(t.to_string());
        }
    }
    out
}

fn encode_varint_bytes(mut n: usize) -> Vec<u8> {
    let mut out = Vec::new();
    while n >= 0x80 {
        out.push(((n & 0x7f) as u8) | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
    out
}

pub fn synthesize_checkpoint_payload(summary_len: usize) -> Option<Vec<u8>> {
    let len = summary_len.min(MAX_SYNTH_CHECKPOINT_BYTES);
    if len == 0 {
        return None;
    }
    let inner_tag = encode_varint_bytes((5 << 3) | 2);
    let inner_len = encode_varint_bytes(len);
    let mut inner = Vec::with_capacity(inner_tag.len() + inner_len.len() + len);
    inner.extend_from_slice(&inner_tag);
    inner.extend_from_slice(&inner_len);
    inner.resize(inner.len() + len, 0u8);

    let outer_tag = encode_varint_bytes((30 << 3) | 2);
    let outer_len = encode_varint_bytes(inner.len());
    let mut outer = Vec::with_capacity(outer_tag.len() + outer_len.len() + inner.len());
    outer.extend_from_slice(&outer_tag);
    outer.extend_from_slice(&outer_len);
    outer.extend_from_slice(&inner);
    Some(outer)
}

fn from_b64(opt: Option<&str>) -> Option<Vec<u8>> {
    let s = opt?.trim();
    if s.is_empty() {
        return None;
    }
    B64_STD.decode(s).ok()
}

#[derive(Clone, Debug)]
pub struct StepRowData {
    pub idx: i64,
    pub step_type: i64,
    pub status: i64,
    pub error_details: Option<Vec<u8>>,
    pub step_payload: Option<Vec<u8>>,
    pub metadata: Option<Vec<u8>>,
    pub plen: usize,
}

#[derive(Clone, Debug)]
pub struct RemoteSessionState {
    pub host: String,
    pub sig: String,
    pub meta_cnt: usize,
    pub meta_max_idx: i64,
    pub user_step_idxs: Vec<i64>,
    pub last_user_meta: Option<(Option<Vec<u8>>, usize)>,
    pub step_cnt: usize,
    pub step_max_idx: i64,
    pub last_cp_row: Option<StepRowData>,
    pub cp_rows: Vec<StepRowData>,
    pub step15_rows: Vec<StepRowData>,
    pub active_step_rows: Vec<StepRowData>,
    pub last_model_step_row: Option<StepRowData>,
    pub latest_non_user_step: Option<StepRowData>,
    pub last_gen_sig: String,
    pub raw_turn_steps: usize,
    pub all_gen_rows: Vec<(i64, Vec<u8>)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRemoteJson {
    found: bool,
    #[serde(default)]
    unchanged: bool,
    #[serde(default)]
    sig: String,
    meta_stat: Option<RawStat>,
    #[serde(default)]
    user_step_idxs: Vec<i64>,
    last_user_meta_row: Option<RawUserMeta>,
    step_stat: Option<RawStat>,
    last_cp_row: Option<RawCpRow>,
    #[serde(default)]
    cp_rows: Vec<RawCpRow>,
    #[serde(default)]
    step15_rows: Vec<RawActiveRow>,
    #[serde(default)]
    active_step_rows: Vec<RawActiveRow>,
    last_model_step_row: Option<RawStepRow>,
    latest_non_user_step: Option<RawStepRow>,
    last_gen_meta_row: Option<RawGenMeta>,
    turn_stat: Option<RawTurnStat>,
    #[serde(default)]
    start_idx: i64,
    #[serde(default)]
    gen_rows: Vec<RawGenRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStat {
    cnt: usize,
    max_idx: i64,
}

#[derive(Deserialize)]
struct RawUserMeta {
    metadata: Option<String>,
    #[serde(default)]
    plen: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCpRow {
    idx: i64,
    status: i64,
    metadata: Option<String>,
    #[serde(default)]
    summary_len: usize,
}

#[derive(Deserialize)]
struct RawActiveRow {
    idx: i64,
    step_type: i64,
    status: i64,
    metadata: Option<String>,
    #[serde(default)]
    plen: usize,
}

#[derive(Deserialize)]
struct RawStepRow {
    idx: i64,
    step_type: i64,
    status: i64,
    error_details: Option<String>,
    step_payload: Option<String>,
    metadata: Option<String>,
}

#[derive(Deserialize)]
struct RawGenMeta {
    #[serde(default)]
    size: i64,
    #[serde(default)]
    dlen: usize,
}

#[derive(Deserialize)]
struct RawTurnStat {
    #[serde(default)]
    cnt: usize,
}

#[derive(Deserialize)]
struct RawGenRow {
    idx: i64,
    data: Option<String>,
}

fn decode_step_row(r: Option<RawStepRow>) -> Option<StepRowData> {
    let r = r?;
    Some(StepRowData {
        idx: r.idx,
        step_type: r.step_type,
        status: r.status,
        error_details: from_b64(r.error_details.as_deref()),
        step_payload: from_b64(r.step_payload.as_deref()),
        metadata: from_b64(r.metadata.as_deref()),
        plen: 0,
    })
}

fn merge_remote_snapshot(
    host: &str,
    prev: Option<&RemoteSessionState>,
    raw: RawRemoteJson,
) -> RemoteSessionState {
    let (meta_cnt, meta_max_idx) = raw
        .meta_stat
        .map(|s| (s.cnt, s.max_idx))
        .unwrap_or((0, -1));
    if meta_cnt == 0 || meta_max_idx < 0 {
        return RemoteSessionState {
            host: host.to_string(),
            sig: raw.sig,
            meta_cnt: 0,
            meta_max_idx: -1,
            user_step_idxs: Vec::new(),
            last_user_meta: None,
            step_cnt: 0,
            step_max_idx: -1,
            last_cp_row: None,
            cp_rows: Vec::new(),
            step15_rows: Vec::new(),
            active_step_rows: Vec::new(),
            last_model_step_row: None,
            latest_non_user_step: None,
            last_gen_sig: String::new(),
            raw_turn_steps: 0,
            all_gen_rows: Vec::new(),
        };
    }

    let mut all_gen_rows = Vec::new();
    if let Some(p) = prev {
        if raw.start_idx > 0 {
            for (idx, data) in &p.all_gen_rows {
                if *idx < raw.start_idx {
                    all_gen_rows.push((*idx, data.clone()));
                }
            }
        }
    }
    for gr in raw.gen_rows {
        let bytes = from_b64(gr.data.as_deref()).unwrap_or_default();
        all_gen_rows.push((gr.idx, bytes));
    }

    let (step_cnt, step_max_idx) = raw
        .step_stat
        .map(|s| (s.cnt, s.max_idx))
        .unwrap_or((0, -1));

    let last_user_meta = raw
        .last_user_meta_row
        .map(|u| (from_b64(u.metadata.as_deref()), u.plen));

    let map_cp_row = |cp: RawCpRow| StepRowData {
        idx: cp.idx,
        step_type: 23,
        status: cp.status,
        error_details: None,
        step_payload: synthesize_checkpoint_payload(cp.summary_len),
        metadata: from_b64(cp.metadata.as_deref()),
        plen: 0,
    };
    let last_cp_row = raw.last_cp_row.map(map_cp_row);
    let cp_rows: Vec<StepRowData> = raw.cp_rows.into_iter().map(map_cp_row).collect();
    let step15_rows: Vec<StepRowData> = raw
        .step15_rows
        .into_iter()
        .map(|r| StepRowData {
            idx: r.idx,
            step_type: r.step_type,
            status: r.status,
            error_details: None,
            step_payload: None,
            metadata: from_b64(r.metadata.as_deref()),
            plen: r.plen,
        })
        .collect();

    let active_step_rows = raw
        .active_step_rows
        .into_iter()
        .map(|r| StepRowData {
            idx: r.idx,
            step_type: r.step_type,
            status: r.status,
            error_details: None,
            step_payload: None,
            metadata: from_b64(r.metadata.as_deref()),
            plen: r.plen,
        })
        .collect();

    let last_gen_sig = raw
        .last_gen_meta_row
        .map(|lg| format!("{}:{}:{}", meta_max_idx, lg.size, lg.dlen))
        .unwrap_or_default();

    RemoteSessionState {
        host: host.to_string(),
        sig: raw.sig,
        meta_cnt,
        meta_max_idx,
        user_step_idxs: raw.user_step_idxs,
        last_user_meta,
        step_cnt,
        step_max_idx,
        last_cp_row,
        cp_rows,
        step15_rows,
        active_step_rows,
        last_model_step_row: decode_step_row(raw.last_model_step_row),
        latest_non_user_step: decode_step_row(raw.latest_non_user_step),
        last_gen_sig,
        raw_turn_steps: raw.turn_stat.map(|t| t.cnt).unwrap_or(0),
        all_gen_rows,
    }
}

fn query_remote_host(host: &str, cid: &str, prev_sig: &str, start_idx: i64) -> Option<RawRemoteJson> {
    if !validate_ssh_host(host) || !validate_cid(cid) {
        return None;
    }
    let safe_sig = if prev_sig.bytes().all(|b| b.is_ascii_digit() || b == b':' || b == b'|') {
        prev_sig
    } else {
        ""
    };
    let safe_start = start_idx.max(0);
    let py_b64 = B64_STD.encode(REMOTE_PY_EXTRACTOR.as_bytes());
    let remote_cmd = format!(
        "python3 -c 'import base64,sys;exec(base64.b64decode(sys.argv[1]))' {} {} '{}' {}",
        py_b64, cid, safe_sig, safe_start
    );

    let mut cmd = Command::new("ssh");
    cmd.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=3",
        "--",
        host,
        &remote_cmd,
    ]);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return None;
    }
    serde_json::from_str::<RawRemoteJson>(trimmed).ok()
}

struct SshInner {
    cid_host_map: HashMap<String, String>,
    not_found_until: HashMap<String, Instant>,
    session_order: VecDeque<String>,
    session_map: HashMap<String, RemoteSessionState>,
    last_sync_at: HashMap<String, Instant>,
    in_flight: HashSet<String>,
}

impl SshInner {
    fn put_session(&mut self, cid: String, state: RemoteSessionState) {
        self.session_order.retain(|k| k != &cid);
        self.session_order.push_back(cid.clone());
        self.session_map.insert(cid, state);
        while self.session_order.len() > MAX_REMOTE_SESSIONS {
            if let Some(oldest) = self.session_order.pop_front() {
                self.session_map.remove(&oldest);
            }
        }
    }
}

#[derive(Clone)]
pub struct SshRemoteController {
    inner: Arc<Mutex<SshInner>>,
}

impl SshRemoteController {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(SshInner {
                cid_host_map: HashMap::new(),
                not_found_until: HashMap::new(),
                session_order: VecDeque::new(),
                session_map: HashMap::new(),
                last_sync_at: HashMap::new(),
                in_flight: HashSet::new(),
            })),
        }
    }

    pub fn get_remote_snapshot(&self, cid: &str, ssh_hosts: &[String], force: bool) -> Option<RemoteSessionState> {
        if !validate_cid(cid) {
            return None;
        }
        let hosts = normalize_ssh_hosts(ssh_hosts);
        if hosts.is_empty() {
            return None;
        }

        let now = Instant::now();
        let mut should_spawn = false;
        let mut prev_clone: Option<RemoteSessionState> = None;
        let mut target_hosts = hosts.clone();

        {
            let mut guard = self.inner.lock().ok()?;
            let in_cooldown = guard
                .not_found_until
                .get(cid)
                .map_or(false, |until| now < *until);
            let due = force
                || guard
                    .last_sync_at
                    .get(cid)
                    .map_or(true, |last| now.duration_since(*last).as_millis() >= SYNC_INTERVAL_MS);

            if due && !in_cooldown && !guard.in_flight.contains(cid) {
                guard.in_flight.insert(cid.to_string());
                prev_clone = guard.session_map.get(cid).cloned();
                if let Some(known) = guard.cid_host_map.get(cid) {
                    if hosts.contains(known) {
                        target_hosts = vec![known.clone()];
                    }
                }
                should_spawn = true;
            }
        }

        if should_spawn {
            let inner_ref = Arc::clone(&self.inner);
            let cid_owned = cid.to_string();
            thread::spawn(move || {
                let prev_sig = prev_clone.as_ref().map(|s| s.sig.as_str()).unwrap_or("");
                let start_idx = prev_clone
                    .as_ref()
                    .filter(|s| s.meta_max_idx >= 0)
                    .map(|s| s.meta_max_idx)
                    .unwrap_or(0);

                let mut hit: Option<(String, RawRemoteJson)> = None;
                for h in &target_hosts {
                    if let Some(res) = query_remote_host(h, &cid_owned, prev_sig, start_idx) {
                        if res.found {
                            hit = Some((h.clone(), res));
                            break;
                        }
                    }
                }

                let mut merged_opt: Option<(String, RemoteSessionState)> = None;
                let mut found_unchanged = false;

                if let Some((hit_host, hit_data)) = hit {
                    if hit_data.unchanged && prev_clone.is_some() {
                        found_unchanged = true;
                        if let Ok(mut g) = inner_ref.lock() {
                            g.cid_host_map.insert(cid_owned.clone(), hit_host);
                            g.not_found_until.remove(&cid_owned);
                        }
                    } else {
                        let mut merged = merge_remote_snapshot(&hit_host, prev_clone.as_ref(), hit_data);
                        if start_idx > 0 && merged.meta_cnt > 0 && merged.all_gen_rows.len() != merged.meta_cnt {
                            if let Some(full_res) = query_remote_host(&hit_host, &cid_owned, "", 0) {
                                if full_res.found && !full_res.unchanged {
                                    merged = merge_remote_snapshot(&hit_host, None, full_res);
                                }
                            }
                        }
                        merged_opt = Some((hit_host, merged));
                    }
                }

                if let Ok(mut g) = inner_ref.lock() {
                    if let Some((h, merged)) = merged_opt {
                        g.cid_host_map.insert(cid_owned.clone(), h);
                        g.not_found_until.remove(&cid_owned);
                        g.put_session(cid_owned.clone(), merged);
                    } else if !found_unchanged {
                        g.not_found_until.insert(
                            cid_owned.clone(),
                            Instant::now() + Duration::from_millis(NOT_FOUND_COOLDOWN_MS as u64),
                        );
                    }
                    g.last_sync_at.insert(cid_owned.clone(), Instant::now());
                    g.in_flight.remove(&cid_owned);
                }
            });
        }

        let guard = self.inner.lock().ok()?;
        guard.session_map.get(cid).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_ssh_host() {
        assert!(validate_ssh_host("dev@192.168.1.10"));
        assert!(validate_ssh_host("gpu-box.internal"));
        assert!(!validate_ssh_host("-oProxyCommand=evil"));
        assert!(!validate_ssh_host("bad host space"));
    }
}
