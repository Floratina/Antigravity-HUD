#![cfg_attr(windows, windows_subsystem = "windows")]
#![recursion_limit = "512"]

mod cdp;
mod config;
mod launcher;
mod ls_log;
mod protobuf;
mod quota;
mod quota_ledger;
mod sqlite_metrics;
mod ssh_remote;
mod web_ui;

use cdp::{CdpManager, DaemonEvent};
use config::{BASE_VERSION, BundleController, parse_cli_args, resolve_root_dir};
use quota::QuotaWorkerHandle;
use sqlite_metrics::{MetricsParseOutcome, MetricsReader};
use std::env;
use std::io::{Read, Write};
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
        st.patch_version = bundle.cached_patch_version.clone();
        st.enabled = bundle.active_config.enabled;
        st.language = bundle.active_config.language.clone();
        st.cdp_connected = attached_targets > 0;
        st.attached_targets = attached_targets;
        st.active_channel = active_ch.unwrap_or_else(|| bundle.active_config.channel.clone());
        st.i18n_enabled = bundle.active_config.modules.i18n;
        st.metrics_enabled = bundle.active_config.modules.metrics;
        st.hud_i18n = bundle.cached_hud_i18n_map.clone();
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

fn main() {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let cli = parse_cli_args(&raw_args);

    if let Some(ref cid) = cli.dump_metrics_cid {
        std::process::exit(run_dump_metrics(&cli, cid));
    }

    let root_dir = resolve_root_dir(&cli);
    let mut bundle = BundleController::new(root_dir, cli.clone());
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

    let collect_conv_dirs = |b: &BundleController| -> Vec<std::path::PathBuf> {
        b.active_config
            .endpoints
            .iter()
            .map(|e| e.conversations_dir.clone())
            .collect()
    };

    let quota_worker: Option<QuotaWorkerHandle> = if !cli.run_once {
        let _ = web_ui::start_if_configured(Arc::clone(&shared_state), event_tx.clone());
        if bundle.active_config.enabled {
            spawn_startup_launcher_provision(Arc::clone(&shared_state));
        }
        let tx_quota = event_tx.clone();
        let ledger_path = bundle.user_dir().join("quota-ledger.json");
        Some(quota::spawn_quota_worker(
            ledger_path,
            bundle.active_config.enabled && bundle.active_config.modules.quota,
            bundle.active_config.quota.track_account_usage,
            collect_conv_dirs(&bundle),
            move |payload| {
                let _ = tx_quota.send(DaemonEvent::QuotaUpdated(payload));
            },
        ))
    } else {
        None
    };

    cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
    sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
    let _ = std::io::stdout().flush();

    if cli.run_once {
        cdp_mgr.close_all();
        return;
    }

    spawn_stdin_eof_guard();

    let tick_interval = Duration::from_millis(1000);
    let mut next_tick = Instant::now() + tick_interval;

    loop {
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
                        if let Some(ref qw) = quota_worker {
                            qw.request_refresh();
                        }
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
                                if let Some(ref qw) = quota_worker {
                                    qw.update_settings(
                                        bundle.active_config.enabled && bundle.active_config.modules.quota,
                                        bundle.active_config.quota.track_account_usage,
                                        collect_conv_dirs(&bundle),
                                    );
                                }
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
                if let Some(ref qw) = quota_worker {
                    qw.update_settings(
                        bundle.active_config.enabled && bundle.active_config.modules.quota,
                        bundle.active_config.quota.track_account_usage,
                        collect_conv_dirs(&bundle),
                    );
                }
                sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
                let _ = std::io::stdout().flush();
                next_tick = Instant::now() + tick_interval;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }

        if Instant::now() >= next_tick {
            cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
            if let Some(ref qw) = quota_worker {
                qw.update_settings(
                    bundle.active_config.enabled && bundle.active_config.modules.quota,
                    bundle.active_config.quota.track_account_usage,
                    collect_conv_dirs(&bundle),
                );
            }
            sync_shared_hud_state(&shared_state, &bundle, &cdp_mgr);
            let _ = std::io::stdout().flush();
            next_tick = Instant::now() + tick_interval;
        }
    }
}
