#![cfg_attr(windows, windows_subsystem = "windows")]
#![recursion_limit = "512"]

mod cdp;
mod config;
mod ls_log;
mod protobuf;
mod sqlite_metrics;
mod ssh_remote;

use cdp::{CdpManager, DaemonEvent};
use config::{BundleController, parse_cli_args, resolve_root_dir};
use sqlite_metrics::{MetricsParseOutcome, MetricsReader};
use std::env;
use std::io::{Read, Write};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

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
    let mut cdp_mgr = CdpManager::new(event_tx, cli.run_once);

    cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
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
                    DaemonEvent::SyncHostThemeMode {
                        target_id,
                        channel,
                        mode,
                    } => {
                        cdp_mgr.on_sync_host_theme_mode(&target_id, &channel, mode, &bundle);
                    }
                    DaemonEvent::UpdateConfig { raw_patch } => {
                        match bundle.apply_user_config_patch(&raw_patch) {
                            Ok(()) => {
                                cdp_mgr.on_config_updated(&mut bundle, &mut metrics_reader);
                            }
                            Err(err) => {
                                eprintln!("[Sidecar] Failed to apply config patch: {}", err);
                            }
                        }
                    }
                    DaemonEvent::FrameNavigated { target_id } => {
                        cdp_mgr.on_frame_navigated(&target_id, &bundle, &mut metrics_reader);
                    }
                    DaemonEvent::TargetDisconnected { target_id } => {
                        cdp_mgr.on_target_disconnected(&target_id);
                    }
                }
                let _ = std::io::stdout().flush();
            }
            Err(RecvTimeoutError::Timeout) => {
                cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
                let _ = std::io::stdout().flush();
                next_tick = Instant::now() + tick_interval;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }

        if Instant::now() >= next_tick {
            cdp_mgr.sync_tick(&mut bundle, &mut metrics_reader);
            let _ = std::io::stdout().flush();
            next_tick = Instant::now() + tick_interval;
        }
    }
}
