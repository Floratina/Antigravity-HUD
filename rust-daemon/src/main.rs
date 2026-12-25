#![cfg_attr(windows, windows_subsystem = "windows")]
#![recursion_limit = "512"]

mod cdp;
mod config;
mod launcher;
mod ls_log;
mod protobuf;
mod quota;
mod sqlite_metrics;
mod ssh_remote;
mod web_ui;

use cdp::{CdpManager, DaemonEvent};
use config::{BASE_VERSION, BundleController, parse_cli_args, resolve_root_dir};
use sqlite_metrics::{MetricsParseOutcome, MetricsReader};
use std::{env, fs};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};
use web_ui::{HudLiveStatus, SharedHudState};

fn spawn_stdin_eof_guard() {
    // Antigravity immediately closes `stdin` when spawning a Sidecar.
    // We intentionally ignore EOF on `stdin` and never treat it as an exit signal.
    thread::spawn(|| {
        let mut buf = [0u8; 64];
        let mut stdin = std::io::stdin();
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => {
                    println!("[Sidecar] stdin reached EOF (normal for Antigravity Sidecar; staying alive)");
                    let _ = std::io::stdout().flush();
                    break;
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    });
}

fn run_dump_metrics(cli: &config::CliArgs, cid: &str) -> i32 {
    let root_dir = resolve_root_dir(cli);
    let mut bundle = BundleController::new(root_dir, cli.clone());
    bundle.rebuild_if_needed();

    let ep = bundle
        .active_config
        .endpoints
        .first()
        .cloned()
        .unwrap_or_else(|| {
            config::resolve_channel_paths("stable", &serde_json::json!({}), cli)
        });
    let conv_dir = cli
        .conversations_dir
        .clone()
        .unwrap_or(ep.conversations_dir);
    let ls_sig = ls_log::get_ls_log_sig(&ep.ls_log_file);

    let mut reader = MetricsReader::new();
    match reader.parse_local_conversation(
        cid,
        &conv_dir,
        &bundle.active_config,
        Some(&ep.ls_log_file),
        &ls_sig,
    ) {
        Some(MetricsParseOutcome::Ready(val)) => {
            println!("{}", serde_json::to_string(&val).unwrap_or_else(|_| "null".to_string()));
            let _ = std::io::stdout().flush();
            0
        }
        Some(MetricsParseOutcome::TransientError { cached }) => {
            let out = serde_json::json!({
                "cid": cid,
                "cascadeId": cid,
                "transientError": true,
                "cachedPayload": cached,
            });
            println!("{}", out);
            let _ = std::io::stdout().flush();
            0
        }
        None => {
            println!("null");
            let _ = std::io::stdout().flush();
            1
        }
    }
}

fn sync_shared_hud_state(
    shared: &SharedHudState,
    bundle: &BundleController,
    cdp_mgr: &CdpManager,
) {
    let (attached_targets, active_ch) = cdp_mgr.status_snapshot();
    let port_files = bundle
        .active_config
        .endpoints
        .iter()
        .map(|e| e.port_file.clone())
        .collect();
    if let Ok(mut st) = shared.lock() {
        st.version = BASE_VERSION.to_string();
        let patch_changed = st.patch_version != bundle.cached_patch_version;
        st.patch_version = bundle.cached_patch_version.clone();
        st.enabled = bundle.active_config.enabled;
        st.language = bundle.active_config.language.clone();
        st.language_preference = bundle.active_config.language_preference.clone();
        st.app_language = bundle.active_config.app_language.clone();
        st.cdp_connected = attached_targets > 0;
        st.attached_targets = attached_targets;
        st.active_channel = active_ch.unwrap_or_else(|| bundle.active_config.channel.clone());
        st.i18n_enabled = bundle.active_config.modules.i18n;
        st.metrics_enabled = bundle.active_config.modules.metrics;
        if patch_changed {
            st.hud_i18n = bundle.cached_hud_i18n_map.clone();
        }
        st.port_files = port_files;
    }
}

fn spawn_startup_launcher_provision(shared: SharedHudState) {
    thread::spawn(move || {
        let status = launcher::ensure_launch_entries_configured();
        println!(
            "[Sidecar] Launch entries checked (platform={}): configured={} updated={} read_only={}",
            status.platform,
            status.configured_paths.len(),
            status.updated_paths.len(),
            status.read_only_paths.len()
        );
        let _ = std::io::stdout().flush();
        if let Ok(mut st) = shared.lock() {
            st.launcher = status;
        }
    });
}

fn cleanup_legacy_quota_ledger_files(user_dir: &Path) {
    if !fs::symlink_metadata(user_dir).is_ok_and(|meta| meta.file_type().is_dir()) {
        return;
    }
    for name in ["quota-ledger.json", "quota-ledger.json.bak"] {
        let path = user_dir.join(name);
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = fs::remove_file(path);
        }
    }
}

fn main() {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let cli = parse_cli_args(&raw_args);

    if let Some(ref cid) = cli.dump_metrics_cid {
        std::process::exit(run_dump_metrics(&cli, cid));
    }

    let root_dir = resolve_root_dir(&cli);
    let mut bundle = BundleController::new(root_dir, cli.clone());
    cleanup_legacy_quota_ledger_files(bundle.user_dir());
    bundle.rebuild_if_needed();

    println!(
        "[Antigravity-HUD Sidecar] Started ({}) | pid={} | root={:?} | channel={} | once={}",
        bundle.cached_patch_version,
        std::process::id(),
        bundle.root_dir(),
        bundle.active_config.channel,
        cli.run_once
    );
    let _ = std::io::stdout().flush();

    let (event_tx, event_rx) = mpsc::channel::<DaemonEvent>();
    let mut metrics_reader = MetricsReader::new();
    let mut cdp_mgr = CdpManager::new(event_tx.clone(), cli.run_once);

    let shared_state: SharedHudState = Arc::new(Mutex::new(HudLiveStatus::default()));
    sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);

    let quota_enabled = |b: &BundleController| b.active_config.enabled && b.active_config.modules.quota;
    let mut last_quota_enabled = quota_enabled(&bundle);

    let quota_worker = if !cli.run_once {
        let _ = web_ui::start_if_configured(Arc::clone(&shared_state), event_tx.clone());
        if bundle.active_config.enabled {
            spawn_startup_launcher_provision(Arc::clone(&shared_state));
        }
        let tx_quota = event_tx.clone();
        Some(quota::spawn_quota_worker(last_quota_enabled, move |payload| {
            let _ = tx_quota.send(DaemonEvent::QuotaUpdated(payload));
        }))
    } else {
        None
    };

    cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
    sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
    let _ = std::io::stdout().flush();

    let Some(quota_worker) = quota_worker else {
        cdp_mgr.close_all();
        return;
    };

    spawn_stdin_eof_guard();

    let tick_interval = Duration::from_millis(1000);
    let mut next_tick = Instant::now() + tick_interval;

    loop {
        let enabled = quota_enabled(&bundle);
        if enabled != last_quota_enabled {
            quota_worker.set_enabled(enabled);
            last_quota_enabled = enabled;
        }
        let now = Instant::now();
        let wait_dur = next_tick.saturating_duration_since(now);

        match event_rx.recv_timeout(wait_dur) {
            Ok(event) => {
                match event {
                    DaemonEvent::RequestMetrics {
                        target_id,
                        cascade_ids,
                    } => {
                        cdp_mgr.on_request_metrics(
                            &target_id,
                            cascade_ids,
                            &bundle,
                            &mut metrics_reader,
                        );
                    }
                    DaemonEvent::RequestQuotaRefresh => {
                        quota_worker.request_refresh();
                    }
                    DaemonEvent::QuotaUpdated(payload) => {
                        cdp_mgr.on_quota_updated(payload, &bundle);
                    }
                    DaemonEvent::SyncHostThemeMode {
                        target_id,
                        channel,
                        mode,
                    } => {
                        cdp_mgr.on_sync_host_theme_mode(&target_id, &channel, mode, &bundle);
                    }
                    DaemonEvent::UpdateConfig { raw_patch } => {
                        match bundle.apply_user_config_patch(&raw_patch) {
                            Ok(applied_seq) => {
                                cdp_mgr.on_config_updated(&mut bundle, &mut metrics_reader, applied_seq);
                                sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
                            }
                            Err(err) => {
                                eprintln!("[Sidecar] Failed to apply config patch: {}", err);
                            }
                        }
                    }
                    DaemonEvent::OpenSettings => {
                        cdp_mgr.open_hud_settings();
                    }
                    DaemonEvent::FrameNavigated { target_id } => {
                        cdp_mgr.on_frame_navigated(&target_id, &bundle, &mut metrics_reader);
                    }
                    DaemonEvent::TargetDisconnected { target_id } => {
                        cdp_mgr.on_target_disconnected(&target_id);
                        sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
                    }
                }
                let _ = std::io::stdout().flush();
            }
            Err(RecvTimeoutError::Timeout) => {
                cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
                sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
                let _ = std::io::stdout().flush();
                next_tick = Instant::now() + tick_interval;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }

        if Instant::now() >= next_tick {
            cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
            sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
            let _ = std::io::stdout().flush();
            next_tick = Instant::now() + tick_interval;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn cleanup_only_removes_regular_legacy_quota_files() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = env::temp_dir().join(format!("agy_hud_quota_cleanup_{}_{nonce}", std::process::id()));
        cleanup_legacy_quota_ledger_files(&dir);
        assert!(!dir.exists());
        fs::create_dir(&dir).unwrap();
        let ledger = dir.join("quota-ledger.json");
        let backup = dir.join("quota-ledger.json.bak");
        let config_backup = dir.join("config.json.bak");
        fs::write(&config_backup, b"preserve").unwrap();

        fs::write(&ledger, b"ledger").unwrap();
        fs::write(&backup, b"backup").unwrap();
        #[cfg(unix)]
        {
            let linked_dir = dir.join("linked-user");
            std::os::unix::fs::symlink(&dir, &linked_dir).unwrap();
            cleanup_legacy_quota_ledger_files(&linked_dir);
            assert!(ledger.is_file() && backup.is_file());
        }
        cleanup_legacy_quota_ledger_files(&dir);
        assert!(!ledger.exists() && !backup.exists());

        fs::write(&backup, b"backup only").unwrap();
        cleanup_legacy_quota_ledger_files(&dir);
        cleanup_legacy_quota_ledger_files(&dir);
        assert!(!ledger.exists() && !backup.exists());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&config_backup, &ledger).unwrap();
            cleanup_legacy_quota_ledger_files(&dir);
            assert!(ledger.is_symlink());
            fs::remove_file(&ledger).unwrap();
        }
        fs::create_dir(&ledger).unwrap();
        fs::create_dir(&backup).unwrap();
        cleanup_legacy_quota_ledger_files(&dir);
        assert!(ledger.is_dir() && backup.is_dir());
        assert_eq!(fs::read(config_backup).unwrap(), b"preserve");
        fs::remove_dir_all(dir).unwrap();
    }
}
