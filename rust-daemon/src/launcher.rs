//! Automatic `--remote-debugging-port=0` Launch Entry Provisioning & Safe One-Click Host Relaunch
//!
//! Enables zero-installer ZIP plugin distribution for Antigravity Desktop 2.33.0+:
//! 1. Background silent provisioning (no popup console windows):
//!    - Windows: patches user Desktop (including OneDrive / Chinese Desktop), Start Menu,
//!      Startup, Taskbar `.lnk` shortcuts, `HKCU\...\Run`, and `HKCU\Software\Classes` protocol
//!      handlers for `Antigravity.exe` / `Antigravity - Insiders.exe`, while reporting read-only
//!      All-Users shortcuts or `HKLM` keys for optional on-click UAC patching.
//!    - Linux: patches `~/.local/share/applications/*.desktop` and `~/.config/autostart/*.desktop`.
//!    - macOS: leaves code-signed `.app` bundles untouched and relies on one-click relaunch.
//! 2. Explicit user-triggered host relaunch (invoked only from the Aux Pane UI button):
//!    - Dispatches an out-of-Job-Object script on Windows (via `Shell.Application` / WMI) so closing
//!      Antigravity does not terminate the relaunch helper, optionally elevates via UAC for read-only
//!      All-Users shortcuts, clears stale `DevToolsActivePort`, and relaunches with
//!      `--remote-debugging-port=0`.

#[cfg(any(windows, test))]
use base64::Engine;
#[cfg(any(windows, test))]
use base64::engine::general_purpose::STANDARD as B64_STD;
use serde::{Deserialize, Serialize};
#[cfg(target_os = "linux")]
use std::collections::HashSet;
use std::env;
#[cfg(any(windows, target_os = "linux"))]
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(windows)]
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const REMOTE_DEBUG_FLAG: &str = "--remote-debugging-port=0";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherStatus {
    pub platform: String,
    pub checked: bool,
    pub configured: bool,
    pub updated: bool,
    pub has_read_only_shortcuts: bool,
    pub updated_paths: Vec<String>,
    pub configured_paths: Vec<String>,
    pub read_only_paths: Vec<String>,
    pub can_relaunch: bool,
    pub host_executable: String,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct HostExecutableInfo {
    pub found: bool,
    pub is_insiders: bool,
    pub executable_path: String,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub app_bundle_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelaunchResult {
    pub ok: bool,
    pub method: String,
    pub host_executable: String,
    pub error: Option<String>,
}

pub fn platform_name() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn has_remote_debug_flag(args: &str) -> bool {
    for tok in args.split_whitespace() {
        let lower = tok.to_ascii_lowercase();
        if lower == "--remote-debugging-port" || lower.starts_with("--remote-debugging-port=") {
            return true;
        }
    }
    false
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn ensure_remote_debug_flag_in_args(args: &str) -> (String, bool) {
    let trimmed = args.trim();
    if has_remote_debug_flag(trimmed) {
        return (trimmed.to_string(), false);
    }
    if trimmed.is_empty() {
        (REMOTE_DEBUG_FLAG.to_string(), true)
    } else {
        (format!("{} {}", trimmed, REMOTE_DEBUG_FLAG), true)
    }
}

/// Fast pure-memory inspection of a Windows `.lnk` file buffer (both Latin-1 and UTF-16LE).
/// Matches `Antigravity.exe` / `Antigravity - Insiders.exe` and strictly excludes `Antigravity IDE.exe`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn inspect_windows_lnk_bytes(bytes: &[u8]) -> (bool, bool) {
    if bytes.len() < 32 || bytes.len() > 65_536 {
        return (false, false);
    }
    let latin1: String = bytes
        .iter()
        .map(|&b| (b as char).to_ascii_lowercase())
        .collect();
    let utf16: String = bytes
        .chunks_exact(2)
        .map(|c| {
            let v = u16::from_le_bytes([c[0], c[1]]);
            if v < 128 {
                (v as u8 as char).to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect();

    let contains_any = |needle: &str| latin1.contains(needle) || utf16.contains(needle);
    if contains_any("antigravity ide.exe") {
        return (false, false);
    }
    let matched = contains_any("\\antigravity.exe")
        || contains_any("/antigravity.exe")
        || contains_any("\\antigravity - insiders.exe")
        || contains_any("/antigravity - insiders.exe");
    if !matched {
        return (false, false);
    }
    let has_port = contains_any("--remote-debugging-port");
    (true, has_port)
}

pub fn resolve_host_executable() -> HostExecutableInfo {
    let home = crate::config::home_dir();

    // 1. Derive from `ANTIGRAVITY_AGENTAPI_EXE` (injected by Antigravity into Sidecars)
    if let Ok(hint) = env::var("ANTIGRAVITY_AGENTAPI_EXE") {
        let trimmed = hint.trim();
        if !trimmed.is_empty() {
            let hint_path = PathBuf::from(trimmed);
            #[cfg(target_os = "macos")]
            {
                let lower = trimmed.to_ascii_lowercase();
                if let Some(idx) = lower.find(".app/") {
                    let bundle = &trimmed[..idx + 4];
                    if Path::new(bundle).exists() && !lower[..idx + 4].ends_with("ide.app") {
                        let is_ins = lower.contains("insiders");
                        let bin_name = if is_ins {
                            "Antigravity - Insiders"
                        } else {
                            "Antigravity"
                        };
                        let bin = Path::new(bundle)
                            .join("Contents")
                            .join("MacOS")
                            .join(bin_name);
                        return HostExecutableInfo {
                            found: true,
                            is_insiders: is_ins,
                            executable_path: if bin.exists() {
                                bin.to_string_lossy().to_string()
                            } else {
                                bundle.to_string()
                            },
                            app_bundle_path: bundle.to_string(),
                        };
                    }
                }
            }

            let mut cur = hint_path.as_path();
            for _ in 0..8 {
                if let Some(name) = cur.file_name().and_then(|s| s.to_str()) {
                    if name.eq_ignore_ascii_case("resources") {
                        if let Some(install_root) = cur.parent() {
                            #[cfg(windows)]
                            {
                                for (exe_name, is_ins) in [
                                    ("Antigravity.exe", false),
                                    ("Antigravity - Insiders.exe", true),
                                ] {
                                    let cand = install_root.join(exe_name);
                                    if cand.is_file() {
                                        return HostExecutableInfo {
                                            found: true,
                                            is_insiders: is_ins,
                                            executable_path: cand.to_string_lossy().to_string(),
                                            app_bundle_path: String::new(),
                                        };
                                    }
                                }
                            }
                            #[cfg(target_os = "linux")]
                            {
                                let root_str = install_root.to_string_lossy();
                                if !root_str.starts_with("/tmp/.mount_") {
                                    for (bin_name, is_ins) in [
                                        ("antigravity", false),
                                        ("Antigravity", false),
                                        ("antigravity-insiders", true),
                                    ] {
                                        let cand = install_root.join(bin_name);
                                        if cand.is_file() {
                                            return HostExecutableInfo {
                                                found: true,
                                                is_insiders: is_ins,
                                                executable_path: cand.to_string_lossy().to_string(),
                                                app_bundle_path: String::new(),
                                            };
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                match cur.parent() {
                    Some(p) if p != cur => cur = p,
                    _ => break,
                }
            }
        }
    }

    // 2. Linux AppImage hint
    #[cfg(target_os = "linux")]
    if let Ok(app_img) = env::var("APPIMAGE") {
        let trimmed = app_img.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            let leaf = Path::new(trimmed)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if leaf.contains("antigravity") && !leaf.contains("ide") {
                return HostExecutableInfo {
                    found: true,
                    is_insiders: leaf.contains("insiders"),
                    executable_path: trimmed.to_string(),
                    app_bundle_path: String::new(),
                };
            }
        }
    }

    // 3. Standard installation locations
    #[cfg(windows)]
    {
        let local_app_data = env::var("LOCALAPPDATA")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        let prog_files = env::var("ProgramFiles")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));

        let candidates = [
            (
                local_app_data
                    .join("Programs")
                    .join("Antigravity")
                    .join("Antigravity.exe"),
                false,
            ),
            (prog_files.join("Antigravity").join("Antigravity.exe"), false),
            (
                local_app_data.join("Antigravity").join("Antigravity.exe"),
                false,
            ),
            (
                local_app_data
                    .join("Programs")
                    .join("Antigravity - Insiders")
                    .join("Antigravity - Insiders.exe"),
                true,
            ),
            (
                prog_files
                    .join("Antigravity - Insiders")
                    .join("Antigravity - Insiders.exe"),
                true,
            ),
        ];
        for (cand, is_ins) in candidates {
            if cand.is_file() {
                return HostExecutableInfo {
                    found: true,
                    is_insiders: is_ins,
                    executable_path: cand.to_string_lossy().to_string(),
                    app_bundle_path: String::new(),
                };
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let bundles = [
            (PathBuf::from("/Applications/Antigravity.app"), false),
            (home.join("Applications").join("Antigravity.app"), false),
            (
                PathBuf::from("/Applications/Antigravity - Insiders.app"),
                true,
            ),
            (
                home.join("Applications")
                    .join("Antigravity - Insiders.app"),
                true,
            ),
        ];
        for (bundle, is_ins) in bundles {
            if bundle.exists() {
                let bin_name = if is_ins {
                    "Antigravity - Insiders"
                } else {
                    "Antigravity"
                };
                let bin = bundle.join("Contents").join("MacOS").join(bin_name);
                return HostExecutableInfo {
                    found: true,
                    is_insiders: is_ins,
                    executable_path: if bin.exists() {
                        bin.to_string_lossy().to_string()
                    } else {
                        bundle.to_string_lossy().to_string()
                    },
                    app_bundle_path: bundle.to_string_lossy().to_string(),
                };
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        let candidates = [
            "/opt/Antigravity/antigravity",
            "/opt/Antigravity/Antigravity",
            "/opt/antigravity/antigravity",
            "/usr/share/antigravity/antigravity",
            "/usr/bin/antigravity",
            "/usr/bin/google-antigravity",
            "/usr/local/bin/antigravity",
        ];
        for cand in candidates {
            if Path::new(cand).is_file() {
                return HostExecutableInfo {
                    found: true,
                    is_insiders: false,
                    executable_path: cand.to_string(),
                    app_bundle_path: String::new(),
                };
            }
        }
        let local_bin = home.join(".local").join("bin").join("antigravity");
        if local_bin.is_file() {
            return HostExecutableInfo {
                found: true,
                is_insiders: false,
                executable_path: local_bin.to_string_lossy().to_string(),
                app_bundle_path: String::new(),
            };
        }
    }

    let _ = home;
    HostExecutableInfo::default()
}

#[cfg(windows)]
fn resolve_powershell_exe() -> String {
    let sys_root = env::var("SystemRoot")
        .or_else(|_| env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());
    let cand = Path::new(sys_root.trim())
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    if cand.is_file() {
        cand.to_string_lossy().to_string()
    } else {
        "powershell.exe".to_string()
    }
}

#[cfg(any(windows, test))]
fn encode_powershell_utf16_b64(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for u in script.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    B64_STD.encode(bytes)
}

#[cfg(any(windows, test))]
fn ps_single_quote(val: &str) -> String {
    format!("'{}'", val.replace('\'', "''"))
}

#[cfg(windows)]
fn run_hidden_powershell(script: &str, envs: &[(&str, &str)]) -> Result<String, String> {
    let ps_exe = resolve_powershell_exe();
    let encoded = encode_powershell_utf16_b64(script);
    let mut cmd = Command::new(&ps_exe);
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        &encoded,
    ]);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.creation_flags(CREATE_NO_WINDOW);
    let output = cmd
        .output()
        .map_err(|e| format!("failed to launch powershell: {}", e))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    if output.status.success() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !stdout.trim().is_empty() {
            Ok(stdout)
        } else {
            Err(if stderr.is_empty() {
                format!("powershell exited with {}", output.status)
            } else {
                stderr
            })
        }
    }
}

#[cfg(windows)]
const WIN_SHORTCUT_PROVISION_PS: &str = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$enableFlag = $env:AGY_LAUNCH_ENABLED -eq '1'
$updated = New-Object System.Collections.Generic.List[string]
$configured = New-Object System.Collections.Generic.List[string]
$readOnly = New-Object System.Collections.Generic.List[string]
$ws = $null
$userDesktopDir = [Environment]::GetFolderPath('Desktop')
$commonDesktopDir = [Environment]::GetFolderPath('CommonDesktopDirectory')
$userProgramsDir = [Environment]::GetFolderPath('Programs')
$commonProgramsDir = [Environment]::GetFolderPath('CommonPrograms')
$userStartupDir = [Environment]::GetFolderPath('Startup')
$zhDesktop = ([string][char]0x684C + [string][char]0x9762)

$flatSpecs = New-Object System.Collections.Generic.List[object]
$seenScanDir = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

function Add-ScanDir([string]$dirPath, [bool]$isCommon, [string]$kind, [bool]$expandVendorSubdir) {
  if (-not $dirPath) { return }
  if (-not $seenScanDir.Add($dirPath)) { return }
  $exists = $false
  try { $exists = [bool](Test-Path -LiteralPath $dirPath -ErrorAction SilentlyContinue) } catch { $exists = $false }
  if (-not $exists) { return }
  $flatSpecs.Add(@{ Dir = $dirPath; IsCommon = $isCommon; Kind = $kind })
  if ($expandVendorSubdir) {
    try {
      foreach ($sub in @(Get-ChildItem -LiteralPath $dirPath -Directory -ErrorAction SilentlyContinue)) {
        if ($sub -and $sub.Name -and ($sub.Name -match '(?i)antigravity|^google(?:\b|[\s_-]|$)') -and $sub.FullName -and $seenScanDir.Add([string]$sub.FullName)) {
          $flatSpecs.Add(@{ Dir = [string]$sub.FullName; IsCommon = $isCommon; Kind = $kind })
        }
      }
    } catch {}
  }
}

function Test-IsAntigravityDesktopExe([string]$exePath) {
  if (-not $exePath) { return $false }
  $leaf = [System.IO.Path]::GetFileName($exePath)
  return ($leaf -ieq 'Antigravity.exe') -or ($leaf -ieq 'Antigravity - Insiders.exe')
}

Add-ScanDir $userDesktopDir $false 'desktop' $false
foreach ($d in @(
  $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE 'Desktop' } else { '' }),
  $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE $zhDesktop } else { '' })
)) {
  Add-ScanDir $d $false 'desktop' $false
}
foreach ($od in @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial)) {
  if ($od) {
    Add-ScanDir (Join-Path $od 'Desktop') $false 'desktop' $false
    Add-ScanDir (Join-Path $od $zhDesktop) $false 'desktop' $false
  }
}
Add-ScanDir $userProgramsDir $false 'programs' $true
Add-ScanDir ([Environment]::GetFolderPath('StartMenu')) $false 'startmenu' $false
Add-ScanDir $userStartupDir $false 'startup' $false
if ($env:APPDATA) {
  Add-ScanDir (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar') $false 'taskbar' $false
}
Add-ScanDir $commonDesktopDir $true 'desktop' $false
Add-ScanDir $commonProgramsDir $true 'programs' $true

$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
foreach ($spec in $flatSpecs) {
  $dir = [string]$spec.Dir
  $items = @()
  try {
    $items = @(Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -File -ErrorAction SilentlyContinue)
  } catch { continue }

  foreach ($item in $items) {
    if ($item.Length -lt 32 -or $item.Length -gt 65536) { continue }
    $lnkPath = [string]$item.FullName
    if (-not $seen.Add($lnkPath)) { continue }
    try {
      $rawBytes = [System.IO.File]::ReadAllBytes($lnkPath)
      $u16 = [System.Text.Encoding]::Unicode.GetString($rawBytes)
      $lat = [System.Text.Encoding]::GetEncoding(28591).GetString($rawBytes)
      if ($u16.IndexOf('antigravity', [System.StringComparison]::OrdinalIgnoreCase) -lt 0 -and
          $lat.IndexOf('antigravity', [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
        continue
      }
      if (-not $ws) { $ws = New-Object -ComObject WScript.Shell }
      $sc = $ws.CreateShortcut($lnkPath)
      $target = [string]$sc.TargetPath
      if (-not (Test-IsAntigravityDesktopExe $target)) { continue }
      $curArgs = [string]$sc.Arguments
      if ($enableFlag) {
        if ($curArgs -match '(?:^|\s)--remote-debugging-port(?:=|\s|$)') {
          $configured.Add($lnkPath)
          continue
        }
        $nextArgs = ($curArgs.Trim() + ' --remote-debugging-port=0').Trim()
        try {
          $sc.Arguments = $nextArgs
          $sc.Save()
          $updated.Add($lnkPath)
          $configured.Add($lnkPath)
        } catch {
          $readOnly.Add($lnkPath)
        }
      }
    } catch {}
  }
}

$runTargets = @(
  @{ Root = [Microsoft.Win32.Registry]::CurrentUser; Label = 'HKCU'; SubPath = 'Software\Microsoft\Windows\CurrentVersion\Run' },
  @{ Root = [Microsoft.Win32.Registry]::LocalMachine; Label = 'HKLM'; SubPath = 'Software\Microsoft\Windows\CurrentVersion\Run' },
  @{ Root = [Microsoft.Win32.Registry]::LocalMachine; Label = 'HKLM'; SubPath = 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run' }
)
foreach ($rt in $runTargets) {
  try {
    $runReadKey = $rt.Root.OpenSubKey($rt.SubPath, $false)
    if (-not $runReadKey) { continue }
    $runNames = @($runReadKey.GetValueNames())
    $runReadKey.Close()
    foreach ($valName in $runNames) {
      $rk = $rt.Root.OpenSubKey($rt.SubPath, $false)
      if (-not $rk) { continue }
      $rawCmd = [string]$rk.GetValue($valName, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $rk.Close()
      if (-not $rawCmd) { continue }
      if ($rawCmd -notmatch '^\s*(?:"([^"]+)"|([^\s"]+))(.*)$') { continue }
      $exeCandidate = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
      $restPart = [string]$Matches[3]
      if (-not (Test-IsAntigravityDesktopExe $exeCandidate)) { continue }
      $quotedExe = if ($Matches[1] -or $exeCandidate -match '\s') { '"' + $exeCandidate + '"' } else { $exeCandidate }
      $entryId = if ($rt.Label -eq 'HKLM') { "HKLM:Run:$($rt.SubPath)|$valName" } else { "HKCU:Run:$valName" }
      if ($enableFlag) {
        if ($restPart -match '(?:^|\s)--remote-debugging-port(?:=|\s|$)') {
          $configured.Add($entryId)
          continue
        }
        $nextRest = ($restPart.Trim() + ' --remote-debugging-port=0').Trim()
        $nextVal = "$quotedExe $nextRest"
        $saved = $false
        try {
          $wk = $rt.Root.OpenSubKey($rt.SubPath, $true)
          if ($wk) {
            $wk.SetValue($valName, $nextVal, [Microsoft.Win32.RegistryValueKind]::String)
            $wk.Close()
            $saved = $true
          }
        } catch {}
        if ($saved) {
          $updated.Add($entryId)
          $configured.Add($entryId)
        } elseif ($rt.Label -eq 'HKLM') {
          $readOnly.Add($entryId)
        }
      }
    }
  } catch {}
}

$exactClassSubKeys = @(
  'Software\Classes\antigravity\shell\open\command',
  'Software\Classes\Applications\Antigravity.exe\shell\open\command',
  'Software\Classes\AntigravitySourceFile\shell\open\command'
)
$classRoots = @(
  @{ Root = [Microsoft.Win32.Registry]::CurrentUser; Label = 'HKCU'; FullPrefix = 'HKEY_CURRENT_USER' },
  @{ Root = [Microsoft.Win32.Registry]::LocalMachine; Label = 'HKLM'; FullPrefix = 'HKEY_LOCAL_MACHINE' }
)
foreach ($cr in $classRoots) {
  foreach ($relSubKey in $exactClassSubKeys) {
    try {
      $rOpen = $cr.Root.OpenSubKey($relSubKey, $false)
      if (-not $rOpen) { continue }
      $rawOpen = [string]$rOpen.GetValue('', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $rOpen.Close()
      if (-not $rawOpen) { continue }
      if ($rawOpen -notmatch '^\s*(?:"([^"]+)"|([^\s"]+))(.*)$') { continue }
      $exeCand = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
      $restOpen = ([string]$Matches[3]).Trim()
      if (-not (Test-IsAntigravityDesktopExe $exeCand)) { continue }
      $quotedOpenExe = if ($Matches[1] -or $exeCand -match '\s') { '"' + $exeCand + '"' } else { $exeCand }
      $fullKeyName = if ($cr.Label -eq 'HKLM') { "HKLM:Class:$relSubKey" } else { "$($cr.FullPrefix)\$relSubKey" }
      if ($enableFlag) {
        if ($restOpen -match '(?:^|\s)--remote-debugging-port(?:=|\s|$)') {
          $configured.Add($fullKeyName)
          continue
        }
        $nextOpen = if ($restOpen) { "$quotedOpenExe --remote-debugging-port=0 $restOpen" } else { "$quotedOpenExe --remote-debugging-port=0" }
        $saved = $false
        try {
          $wOpen = $cr.Root.OpenSubKey($relSubKey, $true)
          if ($wOpen) {
            $wOpen.SetValue('', $nextOpen, [Microsoft.Win32.RegistryValueKind]::String)
            $wOpen.Close()
            $saved = $true
          }
        } catch {}
        if ($saved) {
          $updated.Add($fullKeyName)
          $configured.Add($fullKeyName)
        } elseif ($cr.Label -eq 'HKLM') {
          $readOnly.Add($fullKeyName)
        }
      }
    } catch {}
  }
}

$liveExe = ''
try {
  $p = Get-Process -Name 'Antigravity','Antigravity - Insiders' -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1
  if ($p) { $liveExe = [string]$p.Path }
} catch {}

[pscustomobject]@{
  ok = $true
  updatedPaths = @($updated)
  configuredPaths = @($configured)
  readOnlyPaths = @($readOnly)
  liveExe = $liveExe
} | ConvertTo-Json -Compress
"#;

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WinProvisionOut {
    #[serde(default)]
    updated_paths: Vec<String>,
    #[serde(default)]
    configured_paths: Vec<String>,
    #[serde(default)]
    read_only_paths: Vec<String>,
    #[serde(default)]
    live_exe: String,
}

#[cfg(any(target_os = "linux", test))]
pub fn patch_linux_desktop_entry(raw_text: &str) -> (String, bool, bool, bool) {
    let eol = if raw_text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut matched = false;
    let mut changed = false;
    let mut configured = false;
    let mut out_lines = Vec::new();

    for line in raw_text.split('\n') {
        let clean_line = line.trim_end_matches('\r');
        let Some(eq_idx) = clean_line.find('=') else {
            out_lines.push(clean_line.to_string());
            continue;
        };
        let key = clean_line[..eq_idx].trim();
        if key != "Exec" {
            out_lines.push(clean_line.to_string());
            continue;
        }
        let prefix = &clean_line[..=eq_idx];
        let body = clean_line[eq_idx + 1..].trim();
        let parts: Vec<&str> = body.split_whitespace().collect();
        if parts.is_empty() {
            out_lines.push(clean_line.to_string());
            continue;
        }
        let mut bin_idx = 0usize;
        let first_leaf = Path::new(parts[0].trim_matches(|c| c == '"' || c == '\''))
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if first_leaf == "env" {
            bin_idx = 1;
            while bin_idx < parts.len() {
                let tok = parts[bin_idx].trim_matches(|c| c == '"' || c == '\'');
                if tok == "-u" || tok == "--unset" {
                    bin_idx += 2;
                } else if tok == "-S"
                    || tok == "-i"
                    || tok.starts_with("--unset=")
                    || tok.contains('=')
                {
                    bin_idx += 1;
                } else {
                    break;
                }
            }
        }
        if bin_idx >= parts.len() {
            out_lines.push(clean_line.to_string());
            continue;
        }
        let exe_leaf = Path::new(parts[bin_idx].trim_matches(|c| c == '"' || c == '\''))
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let is_agy = !exe_leaf.contains("ide")
            && (exe_leaf == "antigravity"
                || exe_leaf.starts_with("antigravity-")
                || exe_leaf.starts_with("google-antigravity"));
        if !is_agy {
            out_lines.push(clean_line.to_string());
            continue;
        }
        matched = true;
        if has_remote_debug_flag(body) {
            configured = true;
            out_lines.push(clean_line.to_string());
            continue;
        }
        configured = true;
        changed = true;
        // Insert before `--` or trailing desktop field codes (`%U`, `%F`, etc.)
        let insert_idx = parts
            .iter()
            .enumerate()
            .skip(bin_idx + 1)
            .find(|(_, tok)| {
                **tok == "--"
                    || (tok.len() == 2
                        && tok.starts_with('%')
                        && "fFuUdDnNickvm".contains(tok.chars().nth(1).unwrap_or(' ')))
            })
            .map(|(idx, _)| idx)
            .unwrap_or(parts.len());

        let mut next_parts: Vec<&str> = Vec::with_capacity(parts.len() + 1);
        next_parts.extend_from_slice(&parts[..insert_idx]);
        next_parts.push(REMOTE_DEBUG_FLAG);
        next_parts.extend_from_slice(&parts[insert_idx..]);
        out_lines.push(format!("{}{}", prefix, next_parts.join(" ")));
    }

    let next_text = if changed {
        out_lines.join(eol)
    } else {
        raw_text.to_string()
    };
    (next_text, matched, changed, configured)
}

pub fn ensure_launch_entries_configured() -> LauncherStatus {
    let mut host = resolve_host_executable();
    let mut status = LauncherStatus {
        platform: platform_name().to_string(),
        checked: true,
        configured: false,
        updated: false,
        has_read_only_shortcuts: false,
        updated_paths: Vec::new(),
        configured_paths: Vec::new(),
        read_only_paths: Vec::new(),
        can_relaunch: host.found,
        host_executable: host.executable_path.clone(),
        last_error: None,
    };

    #[cfg(windows)]
    {
        match run_hidden_powershell(WIN_SHORTCUT_PROVISION_PS, &[("AGY_LAUNCH_ENABLED", "1")]) {
            Ok(out) => {
                let json_line = out
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|l| l.starts_with('{'))
                    .unwrap_or("");
                match serde_json::from_str::<WinProvisionOut>(json_line) {
                    Ok(parsed) => {
                        if !host.found && !parsed.live_exe.trim().is_empty() {
                            host.found = true;
                            host.executable_path = parsed.live_exe.trim().to_string();
                            status.can_relaunch = true;
                            status.host_executable = host.executable_path.clone();
                        }
                        status.updated = !parsed.updated_paths.is_empty();
                        status.configured = !parsed.configured_paths.is_empty();
                        status.has_read_only_shortcuts = !parsed.read_only_paths.is_empty();
                        status.updated_paths = parsed.updated_paths;
                        status.configured_paths = parsed.configured_paths;
                        status.read_only_paths = parsed.read_only_paths;
                    }
                    Err(e) => {
                        status.last_error = Some(format!("parse shortcut check output: {}", e));
                    }
                }
            }
            Err(err) => {
                status.last_error = Some(err);
            }
        }
        return status;
    }

    #[cfg(target_os = "linux")]
    {
        let home = crate::config::home_dir();
        let data_home = env::var("XDG_DATA_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local").join("share"));
        let config_home = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        let user_apps = data_home.join("applications");
        let user_autostart = config_home.join("autostart");
        let mut handled_names: HashSet<String> = HashSet::new();

        for dir in [&user_apps, &user_autostart] {
            if let Ok(entries) = fs::read_dir(dir) {
                for ent in entries.flatten() {
                    let p = ent.path();
                    if p.extension().and_then(|s| s.to_str()) != Some("desktop") {
                        continue;
                    }
                    let Ok(raw) = fs::read_to_string(&p) else {
                        continue;
                    };
                    let (next_text, matched, changed, configured) = patch_linux_desktop_entry(&raw);
                    if !matched {
                        continue;
                    }
                    if dir == &user_apps {
                        if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                            handled_names.insert(name.to_ascii_lowercase());
                        }
                    }
                    if changed && fs::write(&p, next_text.as_bytes()).is_ok() {
                        status.updated_paths.push(p.to_string_lossy().to_string());
                    }
                    if configured {
                        status.configured_paths.push(p.to_string_lossy().to_string());
                    }
                }
            }
        }

        for sys_dir in ["/usr/share/applications", "/usr/local/share/applications"] {
            if let Ok(entries) = fs::read_dir(sys_dir) {
                for ent in entries.flatten() {
                    let p = ent.path();
                    let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    let lower = name.to_ascii_lowercase();
                    if !lower.ends_with(".desktop")
                        || !lower.contains("antigravity")
                        || handled_names.contains(&lower)
                    {
                        continue;
                    }
                    let Ok(raw) = fs::read_to_string(&p) else {
                        continue;
                    };
                    let (next_text, matched, changed, configured) = patch_linux_desktop_entry(&raw);
                    if !matched {
                        continue;
                    }
                    handled_names.insert(lower);
                    if changed {
                        let _ = fs::create_dir_all(&user_apps);
                        let dest = user_apps.join(name);
                        if fs::write(&dest, next_text.as_bytes()).is_ok() {
                            status.updated_paths.push(dest.to_string_lossy().to_string());
                            status
                                .configured_paths
                                .push(dest.to_string_lossy().to_string());
                        }
                    } else if configured {
                        status.configured_paths.push(p.to_string_lossy().to_string());
                    }
                }
            }
        }

        status.updated = !status.updated_paths.is_empty();
        status.configured = !status.configured_paths.is_empty();
        return status;
    }

    #[cfg(target_os = "macos")]
    {
        let _ = &mut host;
        return status;
    }
}

#[cfg(any(windows, test))]
pub fn build_windows_relaunch_inner_script(
    executable_path: &str,
    is_insiders: bool,
    stale_port_files: &[PathBuf],
    read_only_paths: &[String],
    ps_exe_path: &str,
) -> String {
    let proc_name = if is_insiders {
        "Antigravity - Insiders"
    } else {
        "Antigravity"
    };
    let stale_literals: Vec<String> = stale_port_files
        .iter()
        .map(|p| ps_single_quote(&p.to_string_lossy()))
        .collect();
    let ro_literals: Vec<String> = read_only_paths
        .iter()
        .filter(|s| !s.trim().is_empty())
        .map(|s| ps_single_quote(s.trim()))
        .collect();

    format!(
        r#"param([string]$HostElevated = '0')
Start-Sleep -Milliseconds 480
$exe = {exe}
$procName = {proc_name}
$psExe = {ps_exe}
$staleList = @({stale_list})
$readOnlyTargets = @({ro_list})
$wasHostElevated = ($HostElevated -eq '1')
$isSelfElevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$mySid = (Get-Process -Id $PID).SessionId

if (-not $exe -or -not (Test-Path -LiteralPath $exe)) {{
  $livePath = Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object {{ $_.SessionId -eq $mySid -and $_.Path }} | Select-Object -First 1 -ExpandProperty Path
  if ($livePath) {{ $exe = [string]$livePath }}
}}

if ($readOnlyTargets.Count -gt 0) {{
  $patchCore = @'
$ws = $null
foreach ($item in $targets) {{
  if (-not $item) {{ continue }}
  if ($item.StartsWith('HKLM:Run:')) {{
    try {{
      $restKey = $item.Substring(9)
      $sepIdx = $restKey.IndexOf('|')
      if ($sepIdx -gt 0) {{
        $subPath = $restKey.Substring(0, $sepIdx)
        $valName = $restKey.Substring($sepIdx + 1)
        $rk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($subPath, $false)
        if ($rk) {{
          $rawCmd = [string]$rk.GetValue($valName, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
          $rk.Close()
          if ($rawCmd -match '^\s*(?:"([^"]+)"|([^\s"]+))(.*)$') {{
            $exeCand = if ($Matches[1]) {{ $Matches[1] }} else {{ $Matches[2] }}
            $restPart = [string]$Matches[3]
            $leaf = [System.IO.Path]::GetFileName($exeCand)
            if ((($leaf -ieq 'Antigravity.exe') -or ($leaf -ieq 'Antigravity - Insiders.exe')) -and $restPart -notmatch '(?:^|\s)--remote-debugging-port(?:=|\s|$)') {{
              $qExe = if ($Matches[1] -or $exeCand -match '\s') {{ '"' + $exeCand + '"' }} else {{ $exeCand }}
              $nextVal = ($qExe + ' ' + ($restPart.Trim() + ' --remote-debugging-port=0').Trim()).Trim()
              $wk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($subPath, $true)
              if ($wk) {{ $wk.SetValue($valName, $nextVal, [Microsoft.Win32.RegistryValueKind]::String); $wk.Close() }}
            }}
          }}
        }}
      }}
    }} catch {{}}
    continue
  }}
  if ($item.StartsWith('HKLM:Class:')) {{
    try {{
      $relKey = $item.Substring(11)
      $rk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($relKey, $false)
      if ($rk) {{
        $rawOpen = [string]$rk.GetValue('', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $rk.Close()
        if ($rawOpen -match '^\s*(?:"([^"]+)"|([^\s"]+))(.*)$') {{
          $exeCand = if ($Matches[1]) {{ $Matches[1] }} else {{ $Matches[2] }}
          $restOpen = ([string]$Matches[3]).Trim()
          $leaf = [System.IO.Path]::GetFileName($exeCand)
          if ((($leaf -ieq 'Antigravity.exe') -or ($leaf -ieq 'Antigravity - Insiders.exe')) -and $restOpen -notmatch '(?:^|\s)--remote-debugging-port(?:=|\s|$)') {{
            $qExe = if ($Matches[1] -or $exeCand -match '\s') {{ '"' + $exeCand + '"' }} else {{ $exeCand }}
            $nextOpen = if ($restOpen) {{ $qExe + ' --remote-debugging-port=0 ' + $restOpen }} else {{ $qExe + ' --remote-debugging-port=0' }}
            $wk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($relKey, $true)
            if ($wk) {{ $wk.SetValue('', $nextOpen, [Microsoft.Win32.RegistryValueKind]::String); $wk.Close() }}
          }}
        }}
      }}
    }} catch {{}}
    continue
  }}
  if (Test-Path -LiteralPath $item) {{
    try {{
      if (-not $ws) {{ $ws = New-Object -ComObject WScript.Shell }}
      $sc = $ws.CreateShortcut($item)
      $cur = [string]$sc.Arguments
      if ($cur -notmatch '(?:^|\s)--remote-debugging-port(?:=|\s|$)') {{
        $sc.Arguments = ($cur.Trim() + ' --remote-debugging-port=0').Trim()
        $sc.Save()
      }}
    }} catch {{}}
  }}
}}
'@
  if ($isSelfElevated) {{
    $targets = $readOnlyTargets
    Invoke-Expression $patchCore
  }} else {{
    $elevPatchPs1 = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-hud-uac-lnk-" + $PID + ".ps1")
    $roJoined = ($readOnlyTargets | ForEach-Object {{ "'" + ($_.Replace("'", "''")) + "'" }}) -join ', '
    $elevBody = ('$targets = @(' + $roJoined + ")`r`n" + $patchCore + "`r`nRemove-Item -LiteralPath `$PSCommandPath -Force -ErrorAction SilentlyContinue")
    try {{
      [System.IO.File]::WriteAllText($elevPatchPs1, $elevBody, (New-Object System.Text.UTF8Encoding($true)))
      Start-Process -FilePath $psExe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $elevPatchPs1) -ErrorAction Stop
    }} catch {{
      if (Test-Path -LiteralPath $elevPatchPs1) {{ Remove-Item -LiteralPath $elevPatchPs1 -Force -ErrorAction SilentlyContinue }}
    }}
  }}
}}

$findTargets = {{
  @(Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object {{
    $_.SessionId -eq $mySid -and (-not $_.Path -or -not $exe -or [string]::Equals($_.Path, $exe, [System.StringComparison]::OrdinalIgnoreCase))
  }})
}}

$initial = & $findTargets
foreach ($p in $initial) {{
  try {{
    if ($p.MainWindowHandle -ne 0) {{ [void]$p.CloseMainWindow() }}
  }} catch {{}}
}}
Start-Sleep -Milliseconds 900

$remaining = & $findTargets
foreach ($p in $remaining) {{
  try {{ Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }} catch {{}}
}}

for ($i = 0; $i -lt 25; $i++) {{
  if ((& $findTargets).Count -eq 0) {{ break }}
  Start-Sleep -Milliseconds 200
}}

if ((& $findTargets).Count -gt 0 -and -not $isSelfElevated -and $exe -and (Test-Path -LiteralPath $exe)) {{
  $elevRelaunchPs1 = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-hud-uac-relaunch-" + $PID + ".ps1")
  $staleJoined = ($staleList | ForEach-Object {{ "'" + ($_.Replace("'", "''")) + "'" }}) -join ', '
  $exeLit = "'" + $exe.Replace("'", "''") + "'"
  $procLit = "'" + $procName.Replace("'", "''") + "'"
  $elevKillBody = @(
    ('$exe = ' + $exeLit),
    ('$procName = ' + $procLit),
    ('$staleList = @(' + $staleJoined + ')'),
    '$mySid = (Get-Process -Id $PID).SessionId',
    '$findTargets = {{ @(Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object {{ $_.SessionId -eq $mySid -and (-not $_.Path -or -not $exe -or [string]::Equals($_.Path, $exe, [System.StringComparison]::OrdinalIgnoreCase)) }}) }}',
    '& $findTargets | Stop-Process -Force -ErrorAction SilentlyContinue',
    'for ($i = 0; $i -lt 25; $i++) {{ if ((& $findTargets).Count -eq 0) {{ break }}; Start-Sleep -Milliseconds 200 }}',
    'foreach ($fp in $staleList) {{ if ($fp -and (Test-Path -LiteralPath $fp)) {{ Remove-Item -LiteralPath $fp -Force -ErrorAction SilentlyContinue }} }}',
    '$wd = Split-Path -Parent $exe',
    'Start-Process -FilePath $exe -ArgumentList ''--remote-debugging-port=0'' -WorkingDirectory $wd',
    'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue'
  ) -join "`r`n"
  try {{
    [System.IO.File]::WriteAllText($elevRelaunchPs1, $elevKillBody, (New-Object System.Text.UTF8Encoding($true)))
    Start-Process -FilePath $psExe -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $elevRelaunchPs1) -ErrorAction Stop
    if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {{
      Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
    }}
    exit 0
  }} catch {{
    if (Test-Path -LiteralPath $elevRelaunchPs1) {{ Remove-Item -LiteralPath $elevRelaunchPs1 -Force -ErrorAction SilentlyContinue }}
  }}
}}

foreach ($fp in $staleList) {{
  if ($fp -and (Test-Path -LiteralPath $fp)) {{
    try {{ Remove-Item -LiteralPath $fp -Force -ErrorAction SilentlyContinue }} catch {{}}
  }}
}}

if ($exe -and (Test-Path -LiteralPath $exe)) {{
  $workDir = Split-Path -Parent $exe
  if ($isSelfElevated -and -not $wasHostElevated) {{
    try {{
      $shellApp = New-Object -ComObject Shell.Application
      $shellApp.ShellExecute($exe, '--remote-debugging-port=0', $workDir, 'open', 1)
    }} catch {{
      Start-Process -FilePath $exe -ArgumentList '--remote-debugging-port=0' -WorkingDirectory $workDir
    }}
  }} else {{
    Start-Process -FilePath $exe -ArgumentList '--remote-debugging-port=0' -WorkingDirectory $workDir
  }}
}}

if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {{
  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
}}
"#,
        exe = ps_single_quote(executable_path),
        proc_name = ps_single_quote(proc_name),
        ps_exe = ps_single_quote(ps_exe_path),
        stale_list = stale_literals.join(", "),
        ro_list = ro_literals.join(", "),
    )
}

#[cfg(windows)]
const WIN_OUT_OF_JOB_DISPATCH_PS: &str = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$psBin = if ($env:AGY_PS_EXE) { $env:AGY_PS_EXE } else { 'powershell.exe' }
$isElev = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$elevFlag = if ($isElev) { '1' } else { '0' }
$innerArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $env:AGY_RELAUNCH_PS1 + '" -HostElevated ' + $elevFlag
$fullCmd = '"' + $psBin + '" ' + $innerArgs

if ($isElev) {
  try {
    $wmiRes = ([wmiclass]'Win32_Process').Create($fullCmd)
    if ($wmiRes -and $wmiRes.ReturnValue -eq 0) {
      Write-Output '{"ok":true,"method":"wmi_elevated"}'
      exit 0
    }
  } catch {}
  Start-Process -FilePath $psBin -ArgumentList $innerArgs -WindowStyle Hidden
  Write-Output '{"ok":true,"method":"start_process_elevated"}'
  exit 0
}

try {
  $shellApp = New-Object -ComObject Shell.Application
  $shellApp.ShellExecute($psBin, $innerArgs, '', 'open', 0)
  Write-Output '{"ok":true,"method":"shell_application"}'
  exit 0
} catch {}

try {
  $wmiRes = ([wmiclass]'Win32_Process').Create($fullCmd)
  if ($wmiRes -and $wmiRes.ReturnValue -eq 0) {
    Write-Output '{"ok":true,"method":"wmi_fallback"}'
    exit 0
  }
} catch {}

Start-Process -FilePath $psBin -ArgumentList $innerArgs -WindowStyle Hidden
Write-Output '{"ok":true,"method":"start_process"}'
"#;

pub fn trigger_host_relaunch(
    stale_port_files: &[PathBuf],
    read_only_paths: &[String],
) -> RelaunchResult {
    let host = resolve_host_executable();

    #[cfg(windows)]
    {
        let ps_exe = resolve_powershell_exe();
        let inner_script = build_windows_relaunch_inner_script(
            &host.executable_path,
            host.is_insiders,
            stale_port_files,
            read_only_paths,
            &ps_exe,
        );
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let script_path = env::temp_dir().join(format!(
            "agy-hud-relaunch-{}-{}.ps1",
            std::process::id(),
            stamp
        ));

        // Write UTF-8 with BOM so Windows PowerShell 5.1 reads non-ASCII paths cleanly
        let mut with_bom = Vec::with_capacity(inner_script.len() + 3);
        with_bom.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        with_bom.extend_from_slice(inner_script.as_bytes());
        if let Err(err) = fs::write(&script_path, &with_bom) {
            return RelaunchResult {
                ok: false,
                method: "write_failed".to_string(),
                host_executable: host.executable_path,
                error: Some(format!("failed to stage relaunch script: {}", err)),
            };
        }

        let script_str = script_path.to_string_lossy().to_string();
        match run_hidden_powershell(
            WIN_OUT_OF_JOB_DISPATCH_PS,
            &[
                ("AGY_PS_EXE", &ps_exe),
                ("AGY_RELAUNCH_PS1", &script_str),
            ],
        ) {
            Ok(out) => {
                let json_line = out
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|l| l.starts_with('{'))
                    .unwrap_or("");
                let method = serde_json::from_str::<serde_json::Value>(json_line)
                    .ok()
                    .and_then(|v| v.get("method").and_then(|m| m.as_str()).map(str::to_string))
                    .unwrap_or_else(|| "dispatched".to_string());
                RelaunchResult {
                    ok: true,
                    method,
                    host_executable: host.executable_path,
                    error: None,
                }
            }
            Err(err) => {
                let _ = fs::remove_file(&script_path);
                RelaunchResult {
                    ok: false,
                    method: "dispatch_failed".to_string(),
                    host_executable: host.executable_path,
                    error: Some(err),
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let _ = read_only_paths;
        let bundle = if !host.app_bundle_path.is_empty() {
            host.app_bundle_path.clone()
        } else {
            "/Applications/Antigravity.app".to_string()
        };
        let app_name = if host.is_insiders {
            "Antigravity - Insiders"
        } else {
            "Antigravity"
        };
        let rm_ports = stale_port_files
            .iter()
            .map(|p| format!("rm -f '{}'", p.to_string_lossy().replace('\'', "'\\''")))
            .collect::<Vec<_>>()
            .join("; ");
        let script = format!(
            "sleep 0.5; osascript -e 'tell application \"{}\" to quit' >/dev/null 2>&1; sleep 1.2; {}; /usr/bin/open -a '{}' --args --remote-debugging-port=0 >/dev/null 2>&1",
            app_name,
            rm_ports,
            bundle.replace('\'', "'\\''")
        );
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", &format!("nohup /bin/sh -c '{}' >/dev/null 2>&1 &", script.replace('\'', "'\\''"))]);
        for (k, _) in env::vars() {
            if k.starts_with("ANTIGRAVITY_") || k == "ELECTRON_RUN_AS_NODE" || k == "NODE_OPTIONS" {
                cmd.env_remove(&k);
            }
        }
        match cmd.spawn() {
            Ok(_) => RelaunchResult {
                ok: true,
                method: "macos_open".to_string(),
                host_executable: bundle,
                error: None,
            },
            Err(err) => RelaunchResult {
                ok: false,
                method: "spawn_failed".to_string(),
                host_executable: bundle,
                error: Some(err.to_string()),
            },
        }
    }

    #[cfg(target_os = "linux")]
    {
        let _ = read_only_paths;
        if !host.found || host.executable_path.is_empty() {
            return RelaunchResult {
                ok: false,
                method: "not_found".to_string(),
                host_executable: String::new(),
                error: Some("Antigravity executable not found".to_string()),
            };
        }
        let rm_ports = stale_port_files
            .iter()
            .map(|p| format!("rm -f '{}'", p.to_string_lossy().replace('\'', "'\\''")))
            .collect::<Vec<_>>()
            .join("; ");
        let exe_esc = host.executable_path.replace('\'', "'\\''");
        let script = format!(
            "sleep 0.5; pkill -TERM -f 'antigravity' >/dev/null 2>&1 || true; sleep 1.2; {}; nohup '{}' --remote-debugging-port=0 >/dev/null 2>&1 &",
            rm_ports, exe_esc
        );
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", &format!("setsid /bin/sh -c '{}' >/dev/null 2>&1 < /dev/null &", script.replace('\'', "'\\''"))]);
        for (k, _) in env::vars() {
            if k.starts_with("ANTIGRAVITY_") || k == "ELECTRON_RUN_AS_NODE" || k == "NODE_OPTIONS" {
                cmd.env_remove(&k);
            }
        }
        match cmd.spawn() {
            Ok(_) => RelaunchResult {
                ok: true,
                method: "linux_setsid".to_string(),
                host_executable: host.executable_path,
                error: None,
            },
            Err(err) => RelaunchResult {
                ok: false,
                method: "spawn_failed".to_string(),
                host_executable: host.executable_path,
                error: Some(err.to_string()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ensure_remote_debug_flag_in_args() {
        assert_eq!(
            ensure_remote_debug_flag_in_args(""),
            ("--remote-debugging-port=0".to_string(), true)
        );
        assert_eq!(
            ensure_remote_debug_flag_in_args("--foo --bar"),
            ("--foo --bar --remote-debugging-port=0".to_string(), true)
        );
        assert_eq!(
            ensure_remote_debug_flag_in_args("--remote-debugging-port=9222"),
            ("--remote-debugging-port=9222".to_string(), false)
        );
    }

    #[test]
    fn test_inspect_windows_lnk_bytes() {
        let mut buf = vec![0u8; 64];
        buf.extend_from_slice(br"C:\Users\Alice\AppData\Local\Programs\Antigravity\Antigravity.exe");
        assert_eq!(inspect_windows_lnk_bytes(&buf), (true, false));

        buf.extend_from_slice(b" --remote-debugging-port=0");
        assert_eq!(inspect_windows_lnk_bytes(&buf), (true, true));

        let mut ide_buf = vec![0u8; 64];
        ide_buf.extend_from_slice(br"C:\Program Files\Antigravity IDE\Antigravity IDE.exe");
        assert_eq!(inspect_windows_lnk_bytes(&ide_buf), (false, false));

        let mut utf16_buf = vec![0u8; 32];
        for u in r"C:\Apps\Antigravity\Antigravity.exe --remote-debugging-port=0".encode_utf16() {
            utf16_buf.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(inspect_windows_lnk_bytes(&utf16_buf), (true, true));
    }

    #[test]
    fn test_patch_linux_desktop_entry() {
        let raw = "[Desktop Entry]\nName=Antigravity\nExec=env FOO=1 /opt/Antigravity/antigravity %U\n";
        let (next, matched, changed, configured) = patch_linux_desktop_entry(raw);
        assert!(matched);
        assert!(changed);
        assert!(configured);
        assert!(next.contains("Exec=env FOO=1 /opt/Antigravity/antigravity --remote-debugging-port=0 %U"));

        let (next2, matched2, changed2, configured2) = patch_linux_desktop_entry(&next);
        assert!(matched2);
        assert!(!changed2);
        assert!(configured2);
        assert_eq!(next2, next);

        let ide = "[Desktop Entry]\nExec=/usr/bin/antigravity-ide %F\n";
        let (_, matched_ide, changed_ide, _) = patch_linux_desktop_entry(ide);
        assert!(!matched_ide);
        assert!(!changed_ide);
    }

    #[test]
    fn test_build_windows_relaunch_script() {
        let s = build_windows_relaunch_inner_script(
            r"C:\Users\Alice\AppData\Local\Programs\Antigravity\Antigravity.exe",
            false,
            &[PathBuf::from(r"C:\Users\Alice\AppData\Roaming\Antigravity\DevToolsActivePort")],
            &[r"C:\Users\Public\Desktop\Antigravity.lnk".to_string()],
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
        );
        assert!(s.contains("Antigravity.exe"));
        assert!(s.contains("--remote-debugging-port=0"));
        assert!(s.contains("DevToolsActivePort"));
        assert!(s.contains("Antigravity.lnk"));
    }
}
