// prereq.rs — System prerequisites verification and automated installer.
//
// Ported from the Tauri app's own module, which keeps its copy: this one is the
// shared logic both windows can call. The Tauri command wrappers are gone; the
// checks themselves are the same probes, in the same order, with the same
// sentences.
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

/// Rebuild PATH from the registry (HKCU + HKLM) merged over the current
/// process PATH. winget installs land in the registry immediately, but this
/// process inherited its environment at launch — without this, a
/// just-installed Node.js/Git is invisible until the whole app restarts,
/// and every re-check keeps failing.
#[cfg(target_os = "windows")]
fn refreshed_path() -> Option<String> {
    fn reg_path(args: &[&str]) -> Vec<String> {
        let mut q = Command::new("reg");
        q.args(args)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .creation_flags(NO_WINDOW);
        let Ok(out) = q.output() else { return Vec::new() };
        if !out.status.success() {
            return Vec::new();
        }
        let text = String::from_utf8_lossy(&out.stdout);
        // Line shape: `    Path    REG_EXPAND_SZ    C:\...;...`
        let Some(line) = text.lines().find(|l| l.trim_start().starts_with("Path")) else {
            return Vec::new();
        };
        let marker = if line.contains("REG_EXPAND_SZ") { "REG_EXPAND_SZ" } else { "REG_SZ" };
        let raw = line.split_once(marker).map(|(_, v)| v.trim()).unwrap_or("");
        raw.split(';')
            .map(|p| expand_env_vars(p.trim()))
            .filter(|p| !p.is_empty())
            .collect()
    }
    let mut seen = std::collections::HashSet::new();
    let mut parts: Vec<String> = Vec::new();
    let current: Vec<String> = std::env::var_os("PATH")
        .map(|v| v.to_string_lossy().split(';').map(str::to_string).collect())
        .unwrap_or_default();
    for p in reg_path(&["query", r"HKCU\Environment", "/v", "Path"])
        .into_iter()
        .chain(reg_path(&[
            "query",
            r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            "/v",
            "Path",
        ]))
        .chain(current)
    {
        if seen.insert(p.to_lowercase()) {
            parts.push(p);
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(";"))
    }
}

/// Expand `%NAME%` tokens using the current process environment.
#[cfg(target_os = "windows")]
fn expand_env_vars(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        let mut name = String::new();
        let mut closed = false;
        for nc in chars.by_ref() {
            if nc == '%' {
                closed = true;
                break;
            }
            name.push(nc);
        }
        match std::env::var(&name) {
            Ok(v) if closed => out.push_str(&v),
            _ => {
                out.push('%');
                out.push_str(&name);
                if closed {
                    out.push('%');
                }
            }
        }
    }
    out
}

/// Point a child command at the refreshed PATH so post-install checks see
/// newly installed tools without an app restart. No-op off Windows.
///
/// Public because EVERY child process in this app is a build/deploy tool
/// (node, npm, npx, wrangler): a winget-installed Node that is invisible to
/// the prereq check is equally invisible to the deploy, which is how a
/// same-session install used to fail at `npm run build`.
pub fn apply_fresh_path(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    if let Some(path) = refreshed_path() {
        cmd.env("PATH", path);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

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

    apply_fresh_path(&mut cmd);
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
        apply_fresh_path(&mut cmd);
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

/// Like `run_cmd_shell` but preserves the exit status, which matters for
/// commands whose success is signalled by EMPTY output (e.g. listing zero
/// buckets) — collapsing that to None would read as a failure.
fn run_cmd_shell_status(args: &[&str]) -> Option<(bool, String)> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C");
        cmd.args(args);
        cmd.stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .creation_flags(NO_WINDOW);
        apply_fresh_path(&mut cmd);
        let output = cmd.output().ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let combined = if output.status.success() { stdout } else { stderr };
        Some((output.status.success(), combined))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut cmd = Command::new(args[0]);
        cmd.args(&args[1..])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let output = cmd.output().ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let combined = if output.status.success() { stdout } else { stderr };
        Some((output.status.success(), combined))
    }
}

/// Check system prerequisites: Node.js, Git, Wrangler, and Cloudflare auth.
///
/// Blocking: the four probes spawn processes, so the caller runs this on a
/// thread of its own (the window does) rather than on the frame.
pub fn check_prerequisites() -> PrereqsReport {
    check_prerequisites_sync_public().unwrap_or_else(|error| PrereqsReport {
        all_satisfied: false,
        items: vec![PrereqStatus {
            name: "checks".into(),
            label: "Checks".into(),
            installed: false,
            version: String::new(),
            required_version: String::new(),
            satisfied: false,
            details: error,
            fixable: false,
        }],
    })
}

pub fn check_prerequisites_sync_public() -> Result<PrereqsReport, String> {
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
pub fn install_prerequisite(name: &str) -> Result<Value, String> {
    install_prerequisite_sync(name)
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
        "cloudflare_auth" => {            // Open browser-based OAuth login without blocking or showing a window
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

/// Verify the logged-in Cloudflare account can reach R2 (`r2 bucket list`).
/// Surfaces account-side problems — R2 not enabled, a token without the R2
/// scope, no login at all — as a readable message now instead of a cryptic
/// bucket-create failure halfway through the deploy pipeline.
pub fn check_r2_access() -> Result<Value, String> {
    // Prefer the global binary; fall back to a project-local resolve.
    // `npx` without --no-install can hang on a download prompt, so the
    // fallback is only reached when a resolvable wrangler exists.
    let (ok, out) = match run_cmd_shell_status(&["wrangler", "r2", "bucket", "list"]) {
        Some(v) => v,
        None => run_cmd_shell_status(&["npx", "--no-install", "wrangler", "r2", "bucket", "list"])
            .unwrap_or((false, String::new())),
    };
    if ok {
        return Ok(r2_verdict(true, ""));
    }
    Ok(r2_verdict(false, &out))
}

/// Classify an R2 reachability probe. Split out from the command so the
/// rules are unit-testable: an enabled account with zero buckets returns
/// EMPTY output on success, which must not be read as a failure.
fn r2_verdict(ok: bool, out: &str) -> Value {
    if ok {
        return json!({ "ok": true,
            "message": "R2 is reachable — bucket creation during deploy will work." });
    }
    let low = out.to_lowercase();
    if low.contains("not authenticated")
        || low.contains("you are not logged in")
        || low.contains("authentication")
        || low.contains("invalid api token")
    {
        return json!({ "ok": false, "needLogin": true,
            "message": "Not logged into Cloudflare. Run the account login on step 1, then verify again." });
    }
    if out.trim().is_empty() {
        return json!({ "ok": false, "needLogin": false,
            "message": "Wrangler produced no output. Make sure Wrangler is installed (step 1), then verify again." });
    }
    json!({ "ok": false, "needLogin": false,
        "message": "This Cloudflare account cannot reach R2 yet. Open the R2 setup guide below, enable R2 on the account, then verify again." })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "windows")]
    use std::path::Path;

    #[test]
    fn r2_probe_treats_empty_success_as_ready() {
        // A freshly-enabled account lists zero buckets: exit 0, no output.
        let v = r2_verdict(true, "");
        assert_eq!(v["ok"], json!(true));
        assert!(v.get("needLogin").is_none());
    }

    #[test]
    fn r2_probe_detects_missing_login() {
        let v = r2_verdict(false, "You are not authenticated to access Cloudflare. Please run `wrangler login`.");
        assert_eq!(v["ok"], json!(false));
        assert_eq!(v["needLogin"], json!(true));
    }

    #[test]
    fn r2_probe_routes_entitlement_errors_to_the_guide() {
        let v = r2_verdict(false, "Error: not entitled to use R2, please subscribe first");
        assert_eq!(v["ok"], json!(false));
        assert_eq!(v["needLogin"], json!(false));
        assert!(v["message"].as_str().unwrap().contains("enable R2"));
    }

    #[test]
    fn r2_probe_empty_failure_points_at_wrangler() {
        let v = r2_verdict(false, "");
        assert_eq!(v["ok"], json!(false));
        assert!(v["message"].as_str().unwrap().contains("Wrangler is installed"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn registry_path_is_parsed_into_usable_entries() {
        // The whole first-run fix rests on this parse: if `reg query` output
        // shape ever changes, installs silently stop being visible again.
        let path = refreshed_path().expect("a PATH must be recoverable from the registry");
        assert!(path.contains(';'), "entries must stay separator-delimited");
        assert!(
            path.to_lowercase().contains("windows"),
            "system32 must survive the parse, got: {}",
            &path.chars().take(200).collect::<String>()
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn env_var_tokens_expand_against_the_process() {
        let expanded = expand_env_vars("%TEMP%");
        assert!(!expanded.contains('%'), "unexpanded token left: {}", expanded);
        assert!(Path::new(&expanded).is_dir(), "TEMP did not resolve to a dir: {}", expanded);
        // An unknown token must be preserved verbatim, not swallowed.
        assert_eq!(expand_env_vars("%OSLER_NOPE%"), "%OSLER_NOPE%");
        assert_eq!(expand_env_vars("plain"), "plain");
    }
}
