// prereq.rs — System prerequisites verification and automated installer for Osler Admin.
//
// Checks for:
//   1. Node.js (version >= 20.9 — Next.js 16's minimum)
//   2. Git CLI
//   3. Cloudflare Wrangler CLI (global or project-local)
//   4. Cloudflare Authentication status (via wrangler whoami / env token)
//
// Windows: always passes CREATE_NO_WINDOW so no cmd popup flashes.
// All checks are async so the Tauri UI never freezes.

use serde_json::{json, Value};
use std::process::Command;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// Windows flag: DETACHED_PROCESS | CREATE_NO_WINDOW
#[cfg(target_os = "windows")]
const NO_WINDOW: u32 = 0x08000000;

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PrereqStatus {
    pub name: String,
    pub label: String,
    pub installed: bool,
    pub version: String,
    pub required_version: String,
    pub satisfied: bool,
    pub details: String,
    pub fixable: bool,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PrereqsReport {
    pub all_satisfied: bool,
    pub items: Vec<PrereqStatus>,
}

/// Run a command silently (no CMD popup on Windows) and return its stdout/stderr.
fn run_cmd(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(NO_WINDOW);

    let output = cmd.output().ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if output.status.success() {
        Some(if !stdout.is_empty() { stdout } else { stderr })
    } else if !stderr.is_empty() {
        Some(stderr)
    } else {
        None
    }
}

/// On Windows, run a command via `cmd /C` so PATH expansion works for
/// commands that are `.cmd` / `.bat` wrappers (e.g. `npx.cmd`, `wrangler.cmd`).
fn run_cmd_shell(args: &[&str]) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C");
        cmd.args(args);
        cmd.stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .creation_flags(NO_WINDOW);
        let output = cmd.output().ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if output.status.success() {
            Some(if !stdout.is_empty() { stdout } else { stderr })
        } else if !stderr.is_empty() {
            Some(stderr)
        } else {
            None
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        run_cmd(args[0], &args[1..])
    }
}

/// Check system prerequisites: Node.js, Git, Wrangler, and Cloudflare auth.
/// Marked async so Tauri dispatches it on the async runtime thread pool,
/// keeping the frontend responsive while checks execute.
#[tauri::command]
pub async fn check_prerequisites() -> Result<PrereqsReport, String> {
    // Spawn blocking I/O on the blocking thread pool so we don't block
    // the async executor or the Tauri message loop.
    tauri::async_runtime::spawn_blocking(check_prerequisites_sync)
        .await
        .map_err(|e| e.to_string())?
}

fn check_prerequisites_sync() -> Result<PrereqsReport, String> {
    // Run all four checks concurrently — total wall-clock time ≈ slowest single check
    // instead of the sum of all four.
    let (node_res, git_res, wrangler_res, cf_res) = std::thread::scope(|s| {
        let node   = s.spawn(check_node);
        let git    = s.spawn(check_git);
        let wrangler = s.spawn(check_wrangler);
        let cf     = s.spawn(check_cloudflare_auth);
        (
            node.join().unwrap_or_else(|_| node_error()),
            git.join().unwrap_or_else(|_| git_error()),
            wrangler.join().unwrap_or_else(|_| wrangler_error()),
            cf.join().unwrap_or_else(|_| cf_error()),
        )
    });

    let items = vec![node_res, git_res, wrangler_res, cf_res];
    let all_satisfied = items.iter().all(|i| i.satisfied);
    Ok(PrereqsReport { all_satisfied, items })
}

fn check_node() -> PrereqStatus {
    let out = run_cmd("node", &["-v"]);
    let (installed, ver, sat, det) = match out {
        Some(v) if v.starts_with('v') => {
            let nums: Vec<u32> = v.trim_start_matches('v')
                .split('.')
                .map(|s| s.trim().parse::<u32>().unwrap_or(0))
                .collect();
            let major = nums.first().copied().unwrap_or(0);
            let minor = nums.get(1).copied().unwrap_or(0);
            // Next.js 16 (the frontend build) requires Node >= 20.9 — a plain
            // major check would pass Node 18 and fail later at `npm run build`.
            let sat = (major, minor) >= (20, 9);
            let det = if sat { format!("Node.js {} is ready", v) }
                      else   { format!("Node.js {} is too old (requires >= v20.9.0)", v) };
            (true, v, sat, det)
        }
        _ => (false, "None".into(), false, "Node.js is not installed or not in PATH".into()),
    };
    PrereqStatus { name: "node".into(), label: "Node.js (Runtime)".into(), installed, version: ver,
        required_version: ">= 20.9.0".into(), satisfied: sat, details: det, fixable: true }
}
fn node_error() -> PrereqStatus {
    PrereqStatus { name: "node".into(), label: "Node.js (Runtime)".into(), installed: false,
        version: "None".into(), required_version: ">= 20.9.0".into(), satisfied: false,
        details: "Check panicked".into(), fixable: true }
}

fn check_git() -> PrereqStatus {
    let out = run_cmd("git", &["--version"]);
    let (installed, ver, sat, det) = match out {
        Some(v) if v.to_lowercase().contains("git version") =>
            (true, v.clone(), true, format!("Git detected: {}", v)),
        _ => (false, "None".into(), false, "Git is not installed or not in PATH".into()),
    };
    PrereqStatus { name: "git".into(), label: "Git (Version Control)".into(), installed, version: ver,
        required_version: ">= 2.0".into(), satisfied: sat, details: det, fixable: true }
}
fn git_error() -> PrereqStatus {
    PrereqStatus { name: "git".into(), label: "Git (Version Control)".into(), installed: false,
        version: "None".into(), required_version: ">= 2.0".into(), satisfied: false,
        details: "Check panicked".into(), fixable: true }
}

fn check_wrangler() -> PrereqStatus {
    let out = run_cmd("wrangler", &["--version"])
        .or_else(|| run_cmd_shell(&["npx", "--no-install", "wrangler", "--version"]));
    let (installed, ver, sat, det) = match out {
        Some(v) if v.contains('.') && !v.to_lowercase().contains("could not determine") => {
            let ver = v.lines().next().unwrap_or("").trim().to_string();
            (true, ver.clone(), true, format!("Cloudflare Wrangler CLI detected ({})", ver))
        }
        _ => (false, "None".into(), false,
              "Wrangler CLI is not installed (can be auto-installed via npm)".into()),
    };
    PrereqStatus { name: "wrangler".into(), label: "Cloudflare Wrangler CLI".into(), installed, version: ver,
        required_version: ">= 3.0.0".into(), satisfied: sat, details: det, fixable: true }
}
fn wrangler_error() -> PrereqStatus {
    PrereqStatus { name: "wrangler".into(), label: "Cloudflare Wrangler CLI".into(), installed: false,
        version: "None".into(), required_version: ">= 3.0.0".into(), satisfied: false,
        details: "Check panicked".into(), fixable: true }
}

fn check_cloudflare_auth() -> PrereqStatus {
    let out = run_cmd_shell(&["npx", "wrangler", "whoami"]);
    let (sat, ver, det) = match out {
        Some(v)
            if !v.to_lowercase().contains("not authenticated")
                && !v.to_lowercase().contains("you are not logged in")
                && (v.contains('@') || v.to_lowercase().contains("account")
                    || v.to_lowercase().contains("logged in")) =>
        {
            let line = v.lines()
                .find(|l| l.contains('@') || l.contains("Account"))
                .unwrap_or("Authenticated");
            (true, "Logged In".into(), format!("Authenticated: {}", line.trim()))
        }
        _ => (false, "Unauthenticated".into(),
              "Not logged into Cloudflare. Click Install / Fix to open browser login.".into()),
    };
    PrereqStatus { name: "cloudflare_auth".into(), label: "Cloudflare Account Login".into(),
        installed: sat, version: ver, required_version: "Active session".into(),
        satisfied: sat, details: det, fixable: true }
}
fn cf_error() -> PrereqStatus {
    PrereqStatus { name: "cloudflare_auth".into(), label: "Cloudflare Account Login".into(),
        installed: false, version: "Unauthenticated".into(), required_version: "Active session".into(),
        satisfied: false, details: "Check panicked".into(), fixable: true }
}

/// Automated installation or login trigger for a prerequisite.
#[tauri::command]
pub async fn install_prerequisite(name: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || install_prerequisite_sync(&name))
        .await
        .map_err(|e| e.to_string())?
}

fn install_prerequisite_sync(name: &str) -> Result<Value, String> {
    match name {
        "node" => {
            // One-click LTS install. Windows: winget (no admin console flash).
            // macOS/Linux: direct the user — package managers vary too much
            // to auto-run safely, so return actionable guidance instead.
            #[cfg(target_os = "windows")]
            {
                let out = run_cmd("winget", &["install", "-e", "--id", "OpenJS.NodeJS.LTS", "--accept-source-agreements", "--accept-package-agreements"]);
                match out {
                    Some(o) => Ok(json!({ "success": true, "message": format!("Node.js LTS install started: {}", o.lines().last().unwrap_or("")) })),
                    None => Err("winget could not install Node.js LTS. Install it from https://nodejs.org then click Check Again.".into()),
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("Install Node.js 20.9+ from https://nodejs.org (or `brew install node@22`), then click Check Again.".into())
            }
        }
        "git" => {
            #[cfg(target_os = "windows")]
            {
                let out = run_cmd("winget", &["install", "-e", "--id", "Git.Git", "--accept-source-agreements", "--accept-package-agreements"]);
                match out {
                    Some(o) => Ok(json!({ "success": true, "message": format!("Git install started: {}", o.lines().last().unwrap_or("")) })),
                    None => Err("winget could not install Git. Install it from https://git-scm.com then click Check Again.".into()),
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("Install Git from https://git-scm.com (or `brew install git` / `sudo apt install git`), then click Check Again.".into())
            }
        }
        "wrangler" => {
            let res = run_cmd_shell(&["npm", "install", "-g", "wrangler"]);
            match res {
                Some(out) => Ok(json!({
                    "success": true,
                    "message": format!("Wrangler CLI installed: {}", out.lines().last().unwrap_or(""))
                })),
                None => Err("Failed to install Wrangler CLI via npm".into()),
            }
        }
        "cloudflare_auth" => {
            // Open browser-based OAuth login without blocking or showing a window
            #[cfg(target_os = "windows")]
            {
                let _ = Command::new("cmd")
                    .args(["/C", "start", "", "cmd", "/C", "npx wrangler login"])
                    .creation_flags(NO_WINDOW)
                    .spawn();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = std::process::Command::new("sh")
                    .args(["-c", "npx wrangler login"])
                    .spawn();
            }
            Ok(json!({
                "success": true,
                "message": "Opened browser for Cloudflare login. Please approve in your browser, then click Check Again."
            }))
        }
        _ => Err(format!("No automated installer for: {}", name)),
    }
}
