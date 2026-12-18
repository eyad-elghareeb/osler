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

/// Which desktop this build runs on, as far as the installers care. Windows is
/// the only one where the app can put Node.js and Git on the machine itself:
/// the other platforms install them through a package manager that needs the
/// person's password.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Host {
    Windows,
    MacOs,
    Linux,
    Other,
}

impl Host {
    pub fn current() -> Host {
        if cfg!(target_os = "windows") {
            Host::Windows
        } else if cfg!(target_os = "macos") {
            Host::MacOs
        } else if cfg!(target_os = "linux") {
            Host::Linux
        } else {
            Host::Other
        }
    }
}

/// Why the app cannot install a tool itself, where it cannot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManualReason {
    /// Node.js and Git go on through winget, which only Windows has.
    Platform,
    /// Wrangler is an npm package, and npm arrives with Node.js.
    NeedsNode,
    /// npm's global folder belongs to an administrator on this computer.
    NpmPrefix,
    /// The Cloudflare login runs through the Wrangler CLI.
    NeedsWrangler,
}

impl ManualReason {
    /// The name the screens look their sentence up by.
    pub fn key(self) -> &'static str {
        match self {
            ManualReason::Platform => "platform",
            ManualReason::NeedsNode => "needsNode",
            ManualReason::NpmPrefix => "npmPrefix",
            ManualReason::NeedsWrangler => "needsWrangler",
        }
    }
}

/// What the app can do about one tool on this computer, worked out before any
/// button is drawn.
///
/// The installers are not the same on every desktop: winget is Windows only,
/// and a global npm install needs a folder the person may not own. A button
/// that finds that out after the click is worse than a sentence that says it
/// before, so the screens ask this first and only offer a button where
/// `automatic` is true.
#[derive(Clone, Debug, PartialEq)]
pub struct InstallPlan {
    pub name: String,
    /// The app runs the install itself.
    pub automatic: bool,
    /// The command the app runs, or the one the person runs instead.
    pub command: String,
    /// A page to download the tool from, where there is one.
    pub url: String,
    /// Why the app cannot do it, when it cannot.
    pub reason: Option<ManualReason>,
}

impl InstallPlan {
    fn automatic(name: &str, command: &str, url: &str) -> InstallPlan {
        InstallPlan {
            name: name.into(),
            automatic: true,
            command: command.into(),
            url: url.into(),
            reason: None,
        }
    }

    fn manual(name: &str, reason: ManualReason, command: &str, url: &str) -> InstallPlan {
        InstallPlan {
            name: name.into(),
            automatic: false,
            command: command.into(),
            url: url.into(),
            reason: Some(reason),
        }
    }
}

const NODE_URL: &str = "https://nodejs.org/en/download";
const GIT_URL: &str = "https://git-scm.com/downloads";
const WRANGLER_URL: &str =
    "https://developers.cloudflare.com/workers/wrangler/install-and-update/";

/// The decision itself, with the machine's facts passed in, so every
/// platform's answer can be tested from any platform.
///
/// `npm` and `wrangler` say whether those programs are on PATH; `npm_writable`
/// says whether this account can write into npm's global folder.
pub fn plan_for(
    name: &str,
    host: Host,
    npm: bool,
    npm_writable: bool,
    wrangler: bool,
) -> InstallPlan {
    match name {
        "node" => match host {
            Host::Windows => InstallPlan::automatic(
                "node",
                "winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements",
                NODE_URL,
            ),
            _ => {
                let command = match host {
                    Host::MacOs => "brew install node@22",
                    Host::Linux => "sudo apt install nodejs npm",
                    _ => "",
                };
                InstallPlan::manual("node", ManualReason::Platform, command, NODE_URL)
            }
        },
        "git" => match host {
            Host::Windows => InstallPlan::automatic(
                "git",
                "winget install -e --id Git.Git --accept-source-agreements --accept-package-agreements",
                GIT_URL,
            ),
            Host::MacOs => InstallPlan::manual(
                "git",
                ManualReason::Platform,
                "xcode-select --install",
                "https://git-scm.com/download/mac",
            ),
            Host::Linux => InstallPlan::manual(
                "git",
                ManualReason::Platform,
                "sudo apt install git",
                "https://git-scm.com/download/linux",
            ),
            Host::Other => InstallPlan::manual("git", ManualReason::Platform, "", GIT_URL),
        },
        "wrangler" => {
            if !npm {
                InstallPlan::manual(
                    "wrangler",
                    ManualReason::NeedsNode,
                    "npm install -g wrangler",
                    WRANGLER_URL,
                )
            } else if !npm_writable {
                let command = if host == Host::Windows {
                    "npm install -g wrangler"
                } else {
                    "sudo npm install -g wrangler"
                };
                InstallPlan::manual("wrangler", ManualReason::NpmPrefix, command, WRANGLER_URL)
            } else {
                InstallPlan::automatic("wrangler", "npm install -g wrangler", WRANGLER_URL)
            }
        }
        "cloudflare_auth" => {
            if wrangler {
                InstallPlan::automatic("cloudflare_auth", "wrangler login", "")
            } else {
                InstallPlan::manual(
                    "cloudflare_auth",
                    ManualReason::NeedsWrangler,
                    "npm install -g wrangler",
                    WRANGLER_URL,
                )
            }
        }
        other => InstallPlan {
            name: other.into(),
            automatic: false,
            command: String::new(),
            url: String::new(),
            reason: None,
        },
    }
}

/// Is this program on PATH? A file check, not a spawn: the screens ask this
/// every time they draw a row.
pub fn which(program: &str) -> bool {
    let Some(path) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path).any(|dir| {
        !dir.as_os_str().is_empty() && candidates(program).iter().any(|name| dir.join(name).is_file())
    })
}

fn candidates(program: &str) -> Vec<String> {
    #[cfg(target_os = "windows")]
    {
        vec![
            format!("{program}.exe"),
            format!("{program}.cmd"),
            format!("{program}.bat"),
            program.to_string(),
        ]
    }
    #[cfg(not(target_os = "windows"))]
    {
        vec![program.to_string()]
    }
}

/// Can this account write into npm's global folder? `npm install -g` writes
/// there, and a distribution's Node owns that folder as root, which is the
/// failure this check catches before the click instead of after it.
fn npm_global_writable() -> bool {
    let Some(prefix) = run_cmd("npm", &["config", "get", "prefix"]) else {
        return false;
    };
    let prefix = prefix.lines().last().unwrap_or("").trim().to_string();
    if prefix.is_empty() {
        return false;
    }
    let dir = if cfg!(target_os = "windows") {
        std::path::PathBuf::from(prefix)
    } else {
        std::path::Path::new(&prefix).join("lib").join("node_modules")
    };
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(".osler-write-probe");
    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// The plan for this computer, with its facts read from PATH and npm.
pub fn install_plan(name: &str) -> InstallPlan {
    let npm = if matches!(name, "wrangler" | "cloudflare_auth") {
        which("npm")
    } else {
        false
    };
    let npm_writable = if name == "wrangler" && npm {
        npm_global_writable()
    } else {
        false
    };
    let wrangler = if name == "cloudflare_auth" {
        // The same two places the probe looks: a global binary, then a
        // project-local one through npx. A plan that disagreed with the row
        // above it would say "Wrangler is not installed" under a row that
        // reads "Wrangler detected".
        which("wrangler") || wrangler_via_npx()
    } else {
        false
    };
    plan_for(name, Host::current(), npm, npm_writable, wrangler)
}

/// Is Wrangler reachable the way the probe reaches it: a global binary, or a
/// project-local one that `npx --no-install` can run without downloading it?
fn wrangler_via_npx() -> bool {
    run_cmd_shell_status(&["npx", "--no-install", "wrangler", "--version"])
        .map(|(ok, _)| ok)
        .unwrap_or(false)
}

/// The same for a whole report, so a screen asks once per check rather than
/// once per frame. The report already says whether Wrangler was found, so that
/// fact comes from it rather than from a second look.
pub fn install_plans(items: &[PrereqStatus]) -> Vec<InstallPlan> {
    let host = Host::current();
    let npm = which("npm");
    let npm_writable = npm && npm_global_writable();
    let wrangler = items
        .iter()
        .find(|item| item.name == "wrangler")
        .map(|item| item.installed)
        .unwrap_or_else(|| which("wrangler") || wrangler_via_npx());
    items
        .iter()
        .map(|item| plan_for(&item.name, host, npm, npm_writable, wrangler))
        .collect()
}

/// The sentence a caller gets when it asks the app to install something the
/// plan says it cannot: the same truth the screen shows, in case a call
/// arrives from somewhere that does not check first.
fn refusal(plan: &InstallPlan) -> String {
    let mut text = format!(
        "This app cannot install {} on this computer itself.",
        plan.name
    );
    if !plan.command.is_empty() {
        text.push_str(&format!(" Run `{}`, then click Check again.", plan.command));
    }
    if !plan.url.is_empty() {
        text.push_str(&format!(" Download: {}", plan.url));
    }
    text
}

/// Automated installation or login trigger for a prerequisite. Refuses, with
/// the manual step, wherever the plan says this computer cannot be served.
pub fn install_prerequisite(name: &str) -> Result<Value, String> {
    install_prerequisite_sync(name)
}

fn install_prerequisite_sync(name: &str) -> Result<Value, String> {
    let plan = install_plan(name);
    if !plan.automatic {
        return Err(refusal(&plan));
    }
    match name {
        "node" => winget_tool("node"),
        "git" => winget_tool("git"),
        "wrangler" => {
            let res = run_cmd_shell(&["npm", "install", "-g", "wrangler"]);
            match res {
                Some(out) => Ok(json!({
                    "success": true,
                    "message": format!("Wrangler CLI installed: {}", out.lines().last().unwrap_or(""))
                })),
                None => Err("npm could not install Wrangler. Run `sudo npm install -g wrangler` yourself, then click Check again.".into()),
            }
        }
        "cloudflare_auth" => {
            // Open browser-based OAuth login without blocking or showing a window.
            let login = if which("wrangler") { "wrangler" } else { "npx" };
            let args: Vec<&str> = if login == "wrangler" {
                vec!["login"]
            } else {
                vec!["--yes", "wrangler", "login"]
            };
            #[cfg(target_os = "windows")]
            {
                let mut cmd = Command::new("cmd");
                cmd.arg("/C")
                    .arg("start")
                    .arg("")
                    .arg("cmd")
                    .arg("/C")
                    .arg(login)
                    .args(&args)
                    .creation_flags(NO_WINDOW);
                apply_fresh_path(&mut cmd);
                let _ = cmd.spawn();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let mut cmd = std::process::Command::new(login);
                cmd.args(&args);
                apply_fresh_path(&mut cmd);
                let _ = cmd.spawn();
            }
            Ok(json!({
                "success": true,
                "message": "Opened browser for Cloudflare login. Please approve in your browser, then click Check Again."
            }))
        }
        _ => Err(format!("No automated installer for: {}", name)),
    }
}

/// `winget install` for the two tools it carries. Windows only: on the other
/// desktops the plan never says automatic, so this is not reached there.
#[cfg(target_os = "windows")]
fn winget_tool(name: &str) -> Result<Value, String> {
    let (id, label) = match name {
        "node" => ("OpenJS.NodeJS.LTS", "Node.js LTS"),
        _ => ("Git.Git", "Git"),
    };
    let out = run_cmd(
        "winget",
        &[
            "install",
            "-e",
            "--id",
            id,
            "--accept-source-agreements",
            "--accept-package-agreements",
        ],
    );
    match out {
        Some(o) => Ok(json!({ "success": true, "message": format!("{} install started: {}", label, o.lines().last().unwrap_or("")) })),
        None => Err(format!("winget could not install {}. Install it from the download page, then click Check again.", label)),
    }
}

#[cfg(not(target_os = "windows"))]
fn winget_tool(name: &str) -> Result<Value, String> {
    Err(format!(
        "winget is a Windows tool, so {} has to be installed another way here.",
        name
    ))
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

    /// Windows is the only desktop where the app installs Node.js and Git
    /// itself, because winget is the only installer that needs nothing from
    /// the person.
    #[test]
    fn node_and_git_are_automatic_on_windows_only() {
        let node = plan_for("node", Host::Windows, false, false, false);
        assert!(node.automatic);
        assert!(node.command.contains("OpenJS.NodeJS.LTS"));
        let git = plan_for("git", Host::Windows, false, false, false);
        assert!(git.automatic);
        assert!(git.command.contains("Git.Git"));

        for host in [Host::MacOs, Host::Linux, Host::Other] {
            let node = plan_for("node", host, true, true, true);
            assert!(!node.automatic, "node on {host:?}");
            assert_eq!(node.reason, Some(ManualReason::Platform));
            assert_eq!(node.url, NODE_URL);
            let git = plan_for("git", host, true, true, true);
            assert!(!git.automatic, "git on {host:?}");
            assert_eq!(git.reason, Some(ManualReason::Platform));
            assert!(!git.url.is_empty());
        }
        // The commands are the ones those platforms actually use.
        assert_eq!(plan_for("git", Host::MacOs, false, false, false).command, "xcode-select --install");
        assert_eq!(plan_for("git", Host::Linux, false, false, false).command, "sudo apt install git");
        assert_eq!(plan_for("node", Host::Linux, false, false, false).command, "sudo apt install nodejs npm");
    }

    /// Wrangler needs npm, and npm needs a folder this account can write to.
    #[test]
    fn wrangler_follows_npm_and_its_folder() {
        let no_npm = plan_for("wrangler", Host::Linux, false, false, false);
        assert!(!no_npm.automatic);
        assert_eq!(no_npm.reason, Some(ManualReason::NeedsNode));
        assert_eq!(no_npm.command, "npm install -g wrangler");

        let locked = plan_for("wrangler", Host::Linux, true, false, false);
        assert!(!locked.automatic);
        assert_eq!(locked.reason, Some(ManualReason::NpmPrefix));
        assert_eq!(locked.command, "sudo npm install -g wrangler");
        // Windows has no sudo; its npm folder is the account's own anyway.
        assert_eq!(
            plan_for("wrangler", Host::Windows, true, false, false).command,
            "npm install -g wrangler"
        );

        let open = plan_for("wrangler", Host::Linux, true, true, false);
        assert!(open.automatic);
        assert_eq!(open.command, "npm install -g wrangler");
        assert!(open.reason.is_none());
    }

    /// The Cloudflare login runs through Wrangler, so it waits for Wrangler.
    #[test]
    fn login_needs_wrangler_first() {
        let none = plan_for("cloudflare_auth", Host::Linux, true, true, false);
        assert!(!none.automatic);
        assert_eq!(none.reason, Some(ManualReason::NeedsWrangler));
        let ready = plan_for("cloudflare_auth", Host::Linux, true, true, true);
        assert!(ready.automatic);
        assert_eq!(ready.command, "wrangler login");
    }

    /// A caller that does not ask first still gets the truth rather than a
    /// half-finished install.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn installing_a_manual_tool_refuses_with_the_step() {
        let error = install_prerequisite("node").unwrap_err();
        assert!(error.contains("cannot install node"), "{error}");
        assert!(error.contains("nodejs.org"), "{error}");
        let error = install_prerequisite("git").unwrap_err();
        assert!(error.contains("cannot install git"), "{error}");
    }

    /// This machine's own answer, printed so the Linux evidence can be read
    /// from the test output rather than assumed.
    #[test]
    fn this_machine_gets_a_plan_for_every_tool() {
        for name in ["node", "git", "wrangler", "cloudflare_auth"] {
            let plan = install_plan(name);
            println!(
                "{name}: automatic={} command={:?} url={:?} reason={:?}",
                plan.automatic,
                plan.command,
                plan.url,
                plan.reason.map(|r| r.key())
            );
            assert_eq!(plan.name, name);
            if !plan.automatic {
                assert!(plan.reason.is_some(), "{name} is manual with no reason");
            }
        }
    }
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
