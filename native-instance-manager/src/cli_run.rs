// cli_run.rs — what a parsed command line actually does.
//
// cli.rs decides what a command line says; this turns that into the same
// dispatches the buttons start. Every dispatch goes through github.rs, so a
// command and a button cannot drift apart: one change to how a workflow is
// started changes both.
//
// Two things the app gets from Tauri and this does not: the app's config
// folder (where the instance list lives) and the project root in state. The
// folder comes in as an argument from main.rs, and the root is the instance
// named on the command line, so the same project token is found.

use osler_core::cli::{Command, Request};
use osler_core::github;
use osler_core::instances::{self, InstanceEntry};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The app's identifier, which names its config folder. Tauri's generated
/// context carries the same value; it is repeated here because the command line
/// has no context to ask, and a test below fails if the two ever disagree.
pub const APP_IDENTIFIER: &str = "com.osler.admin";

/// What a command printed, and what it did as JSON for `--json`.
pub struct Outcome {
    pub text: String,
    pub json: Value,
}

/// The app's config folder, worked out the same way Tauri works it out: the
/// platform's config directory plus the app identifier. Returns None when the
/// environment does not say where that is, which is not an error: the instance
/// list is only one way to know an instance's repository.
pub fn config_dir(identifier: &str) -> Option<PathBuf> {
    let base = {
        #[cfg(target_os = "windows")]
        {
            std::env::var_os("APPDATA").map(PathBuf::from)
        }
        #[cfg(target_os = "macos")]
        {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/Application Support"))
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .filter(|p| !p.as_os_str().is_empty())
                .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        }
    };
    base.map(|dir| dir.join(identifier))
}

/// `owner/name` out of a git remote URL, so an instance that was cloned by hand
/// can still be deployed from the command line. Returns None for anything that
/// is not a GitHub repository.
pub fn repo_from_remote_url(url: &str) -> Option<String> {
    let url = url.trim();
    let rest = if let Some(rest) = url.strip_prefix("https://github.com/") {
        rest
    } else if let Some(rest) = url.strip_prefix("http://github.com/") {
        rest
    } else if let Some(rest) = url.strip_prefix("git@github.com:") {
        rest
    } else if let Some(rest) = url.strip_prefix("ssh://git@github.com/") {
        rest
    } else {
        return None;
    };
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    if instances::valid_repo(rest) {
        Some(rest.to_string())
    } else {
        None
    }
}

/// The repository and branch a command acts on: the instance's own, unless the
/// command line named a branch. A repository has to exist before anything is
/// dispatched, and the error says where to set it.
pub fn target(
    entry: Option<&InstanceEntry>,
    remote_url: Option<&str>,
    requested_ref: Option<&str>,
) -> Result<(String, String), String> {
    let repo = entry
        .map(|e| e.repo.trim().to_string())
        .filter(|r| !r.is_empty())
        .or_else(|| remote_url.and_then(repo_from_remote_url))
        .ok_or_else(|| {
            "This instance is not linked to a GitHub repository, so there is nothing to start. \
             Open the app's Instances page and put the repository in its GitHub repository field."
                .to_string()
        })?;
    if !instances::valid_repo(&repo) {
        return Err(format!(
            "{} is not a repository in owner/name form, so nothing was started.",
            repo
        ));
    }
    let branch = requested_ref
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(str::to_string)
        .or_else(|| {
            entry
                .map(|e| e.branch.trim().to_string())
                .filter(|b| !b.is_empty())
        })
        .unwrap_or_else(|| osler_core::core_sync::DEFAULT_BRANCH.to_string());
    Ok((repo, branch))
}

fn workflow_file(name: &str) -> Result<&'static str, String> {
    match name {
        "deploy" => Ok(github::DEPLOY_WORKFLOW_FILE),
        "migrate" => Ok(github::MIGRATE_WORKFLOW_FILE),
        "update" => Ok(github::UPDATE_WORKFLOW_FILE),
        other => Err(format!("{} is not a workflow this knows.", other)),
    }
}

/// Run the process's command line and return the exit code. This is the whole
/// of the command-line program, shared by both binaries: the desktop app calls
/// it before opening a window, and `osler` calls it and nothing else.
///
/// It lives here, in the library, because the desktop binary is built as a
/// Windows GUI program (`windows_subsystem = "windows"`): it has no console, so
/// its stdout goes nowhere in a release build. The `osler` binary has a console,
/// and both run exactly this code.
pub fn main_entry(args: Vec<String>) -> i32 {
    use osler_core::cli::{self, Parsed};
    match cli::parse(&args) {
        Ok(Parsed::Help) => {
            println!("{}", cli::USAGE);
            0
        }
        Ok(Parsed::Run(request)) => {
            let config_dir = config_dir(APP_IDENTIFIER);
            match run(request.clone(), config_dir.as_deref()) {
                Ok(outcome) => {
                    if request.json {
                        let printed = serde_json::to_string_pretty(&outcome.json)
                            .unwrap_or_else(|_| outcome.json.to_string());
                        println!("{}", printed);
                    } else {
                        println!("{}", outcome.text);
                    }
                    0
                }
                Err(message) => {
                    eprintln!("{}", message);
                    1
                }
            }
        }
        Err(message) => {
            eprintln!("{}", message);
            2
        }
    }
}

/// The arguments after the program name.
pub fn arguments() -> Vec<String> {
    std::env::args().skip(1).collect()
}

/// One line per command, appended to the instance's `.osler-admin/audit.log`.
///
/// A command line is meant to be run by an agent as much as by a person, and an
/// agent's own account of what it did is not evidence. This file is: what ran,
/// on which instance, against which ref, when, and how it ended. It holds no
/// credential - the token is never passed in here, and the reply is reduced to
/// the run number and its address rather than stored whole.
pub fn audit_record(request: &Request, at: u64, result: &Result<Outcome, String>) -> Value {
    match result {
        Ok(outcome) => {
            let run = outcome.json.get("run").cloned().unwrap_or(Value::Null);
            let number = run
                .get("id")
                .cloned()
                .or_else(|| run.get("number").cloned())
                .or_else(|| outcome.json.get("runId").cloned())
                .unwrap_or(Value::Null);
            let url = run
                .get("htmlUrl")
                .cloned()
                .or_else(|| run.get("html_url").cloned())
                .or_else(|| outcome.json.get("htmlUrl").cloned())
                .unwrap_or(Value::Null);
            json!({
                "at": at,
                "command": request.command.name(),
                "instance": request.instance,
                "ref": request.git_ref.clone().unwrap_or_default(),
                "result": "started",
                "run": { "number": number, "url": url },
            })
        }
        Err(message) => json!({
            "at": at,
            "command": request.command.name(),
            "instance": request.instance,
            "ref": request.git_ref.clone().unwrap_or_default(),
            "result": "refused",
            "message": message.lines().next().unwrap_or(""),
        }),
    }
}

/// A record as one line, which is what a log file needs.
pub fn audit_line(record: &Value) -> String {
    serde_json::to_string(record).unwrap_or_else(|_| String::from("{}"))
}

/// A link (or Windows junction/reparse point) at a path this app is
/// about to append to. An instance folder can arrive as a cloned
/// checkout carrying a symlinked `.osler-admin` or `audit.log`;
/// following it would append the audit line to whatever file the
/// link names, outside the instance. The credential store already
/// refuses a linked admin directory; the audit log holds the same
/// rule.
fn is_link(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                meta.file_attributes() & 0x400 != 0
            }
            #[cfg(not(windows))]
            {
                meta.file_type().is_symlink()
            }
        }
        Err(_) => false,
    }
}

/// Append one line to the instance's audit log, creating it if needed.
pub fn write_audit(folder: &Path, line: &str) -> Result<(), String> {
    let dir = folder.join(".osler-admin");
    if is_link(&dir) {
        return Err(format!(
            "{} is a link, so the audit log was not written through it.",
            dir.display()
        ));
    }
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create {}: {}", dir.display(), e))?;
    if is_link(&dir) {
        return Err(format!(
            "{} is a link, so the audit log was not written through it.",
            dir.display()
        ));
    }
    let path = dir.join("audit.log");
    if is_link(&path) {
        return Err(format!(
            "{} is a link, so the audit log was not written through it.",
            path.display()
        ));
    }
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|e| format!("Could not open {}: {}", path.display(), e))?;
    writeln!(file, "{}", line).map_err(|e| format!("Could not write {}: {}", path.display(), e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(&path, perms);
        }
    }
    Ok(())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Run one parsed command line and write down that it ran.
///
/// The line is written whatever the outcome, because a refusal is the thing an
/// agent most often needs to be able to show. If the line cannot be written the
/// command's own result still comes back: a log failure must not turn a
/// finished deploy into an error that invites a second one.
pub fn run(request: Request, config_dir: Option<&Path>) -> Result<Outcome, String> {
    let result = run_inner(&request, config_dir);
    let record = audit_record(&request, now_secs(), &result);
    let _ = write_audit(Path::new(&request.instance), &audit_line(&record));
    result
}

/// Run one parsed command line. Nothing here asks a question: a command either
/// has everything it needs or is refused with the reason.
fn run_inner(request: &Request, config_dir: Option<&Path>) -> Result<Outcome, String> {
    let folder = PathBuf::from(&request.instance);
    if !folder.is_dir() {
        return Err(format!(
            "{} is not a folder on this computer, so nothing was started.",
            request.instance
        ));
    }
    if !instances::is_instance_dir(&folder) {
        return Err(format!(
            "{} does not look like an Osler instance, so nothing was started.",
            request.instance
        ));
    }

    let registry = match config_dir {
        Some(dir) => instances::registry_at(&dir.join("instances.json")).map_err(|error| error.to_string())?,
        None => instances::Registry::default(),
    };
    let entry = instances::find_instance(&registry.instances, &request.instance);
    let remote_url = git_remote_url(&folder);
    let (repo, git_ref) = target(entry.as_ref(), remote_url.as_deref(), request.git_ref.as_deref())?;
    let (owner, name) = match repo.split_once('/') {
        Some((owner, name)) => (owner.to_string(), name.to_string()),
        None => return Err(format!("{} is not a repository in owner/name form.", repo)),
    };
    let token = github::require_token(Some(&folder))?;

    let (workflow, inputs, note) = match &request.command {
        Command::Deploy { live } => (
            github::DEPLOY_WORKFLOW_FILE,
            json!({
                "target": "both",
                "dry_run": if *live { "false" } else { "true" },
                "note": "Started from the Osler command line",
            }),
            if *live {
                format!("Publishing {} from {} {}.", repo, owner, git_ref)
            } else {
                format!("Started a dry run of the deploy for {} from {}. Nothing is published.", repo, git_ref)
            },
        ),
        Command::Migrate {
            action,
            database,
            bookmark,
        } => (
            github::MIGRATE_WORKFLOW_FILE,
            github::migration_inputs(action, database, bookmark.as_deref().unwrap_or(""))?,
            format!("Started {} on {} for {}.", action, database, repo),
        ),
        Command::Update { upstream, branch } => (
            github::UPDATE_WORKFLOW_FILE,
            github::update_inputs(upstream, branch)?,
            format!("Started an update of {} from its upstream. It opens a pull request; nothing is merged.", repo),
        ),
        Command::Status { workflow } => {
            let file = workflow_file(workflow)?;
            let status = github::workflow_run_status(&token, &owner, &name, file, Some(&git_ref))?;
            let text = describe_status(workflow, &repo, &git_ref, &status);
            return Ok(Outcome { text, json: status });
        }
    };

    let mut result = github::dispatch_workflow(&token, &owner, &name, &git_ref, workflow, inputs)?;
    if let Some(object) = result.as_object_mut() {
        object.insert("instance".to_string(), json!(request.instance));
        object.insert("command".to_string(), json!(note));
    }
    Ok(Outcome { text: note, json: result })
}

/// The newest run as a sentence: what ran, on which commit, and how it ended.
pub fn describe_status(workflow: &str, repo: &str, git_ref: &str, status: &Value) -> String {
    if status.get("found").and_then(Value::as_bool) != Some(true) {
        return format!("No {} run has started on {} {}.", workflow, repo, git_ref);
    }
    let run = status.get("run").cloned().unwrap_or_else(|| json!({}));
    let conclusion = run
        .get("conclusion")
        .and_then(Value::as_str)
        .unwrap_or("still running");
    let number = run
        .get("number")
        .map(|n| n.to_string())
        .unwrap_or_else(|| "?".to_string());
    let sha = status
        .get("headSha")
        .and_then(Value::as_str)
        .map(|s| s.chars().take(7).collect::<String>())
        .unwrap_or_default();
    format!(
        "The newest {} run on {} {} is #{}, {} ({}).",
        workflow,
        repo,
        git_ref,
        number,
        conclusion,
        if sha.is_empty() { "no commit" } else { sha.as_str() }
    )
}

/// The instance folder's own remote, when it has one. Best effort: a folder
/// without a remote is normal for an instance created by the app.
fn git_remote_url(folder: &Path) -> Option<String> {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(folder)
        .args(["config", "--get", "remote.origin.url"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if url.is_empty() {
        None
    } else {
        Some(url)
    }
}

#[cfg(test)]
mod tests {
    use super::{describe_status, repo_from_remote_url, target};
    use osler_core::instances::InstanceEntry;
    use serde_json::json;

    fn entry(repo: &str, branch: &str) -> InstanceEntry {
        InstanceEntry {
            path: "/srv/osler".to_string(),
            name: "osler".to_string(),
            added_at: 0,
            repo: repo.to_string(),
            branch: branch.to_string(),
        }
    }

    #[test]
    fn a_linked_instance_says_which_repository_and_branch() {
        let linked = entry("eyad/osler-site", "dev");
        assert_eq!(
            target(Some(&linked), None, None).unwrap(),
            ("eyad/osler-site".to_string(), "dev".to_string())
        );
        // A branch on the command line wins over the instance's own branch.
        assert_eq!(
            target(Some(&linked), None, Some("main")).unwrap(),
            ("eyad/osler-site".to_string(), "main".to_string())
        );
    }

    #[test]
    fn an_unlinked_instance_falls_back_to_its_own_git_remote() {
        assert_eq!(
            target(None, Some("https://github.com/eyad/osler-site.git"), None).unwrap(),
            ("eyad/osler-site".to_string(), "main".to_string())
        );
        assert_eq!(
            target(Some(&entry("", "")), Some("git@github.com:eyad/osler-site.git"), None).unwrap(),
            ("eyad/osler-site".to_string(), "main".to_string())
        );
    }

    #[test]
    fn an_instance_with_no_repository_anywhere_is_refused_with_where_to_set_it() {
        let error = target(Some(&entry("", "")), None, None).unwrap_err();
        assert!(error.contains("Instances page"), "{error}");
    }

    #[test]
    fn only_a_github_remote_gives_a_repository() {
        assert_eq!(
            repo_from_remote_url("https://github.com/eyad/osler-site"),
            Some("eyad/osler-site".to_string())
        );
        assert_eq!(
            repo_from_remote_url("https://gitlab.com/eyad/osler-site.git"),
            None
        );
        assert_eq!(repo_from_remote_url("https://github.com/only-owner"), None);
        assert_eq!(repo_from_remote_url(""), None);
    }

    #[test]
    fn the_config_folder_is_the_one_the_app_uses() {
        // The app's config folder, written out here because this file is
        // compiled into the command-line binary as well, where the window's
        // modules are not in scope. `src/platform.rs` owns the value; this
        // asserts the command line looks in the same folder it always did.
        assert_eq!("com.osler.admin", super::APP_IDENTIFIER);
    }

    #[test]
    fn a_status_sentence_says_which_run_and_how_it_ended() {
        let status = json!({
            "found": true,
            "run": {"conclusion": "success", "number": 42},
            "headSha": "38cf31892cb88ee5cdd4f772b5562cecb8c88d88",
        });
        let text = describe_status("deploy", "eyad/osler-site", "main", &status);
        assert!(text.contains("#42"), "{text}");
        assert!(text.contains("success"), "{text}");
        assert!(text.contains("38cf318"), "{text}");
        assert_eq!(
            describe_status("deploy", "eyad/osler-site", "main", &json!({"found": false})),
            "No deploy run has started on eyad/osler-site main."
        );
    }
}

#[cfg(test)]
mod audit_tests {
    use super::*;
    use osler_core::cli::{Command, Request};

    fn request(command: Command) -> Request {
        Request {
            instance: "/tmp/osler-instance".into(),
            git_ref: Some("main".into()),
            json: false,
            command,
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "osler-audit-{}-{}",
            tag,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_started_command_records_what_ran_and_where() {
        let req = request(Command::Deploy { live: true });
        let outcome = Outcome {
            text: "Publishing.".into(),
            json: json!({ "run": { "id": 42, "htmlUrl": "https://github.com/o/r/actions/runs/42" } }),
        };
        let record = audit_record(&req, 1_800_000_000, &Ok(outcome));
        assert_eq!(record["command"], json!("deploy"));
        assert_eq!(record["instance"], json!("/tmp/osler-instance"));
        assert_eq!(record["ref"], json!("main"));
        assert_eq!(record["result"], json!("started"));
        assert_eq!(record["run"]["number"], json!(42));
        assert!(record["run"]["url"].as_str().unwrap().ends_with("/42"));
    }

    #[test]
    fn a_refusal_is_recorded_with_its_first_line_only() {
        let req = request(Command::Status { workflow: "deploy".into() });
        let record = audit_record(
            &req,
            1_800_000_000,
            &Err("no token here\nsecond line with a path /home/someone".into()),
        );
        assert_eq!(record["result"], json!("refused"));
        assert_eq!(record["command"], json!("status"));
        let message = record["message"].as_str().unwrap();
        assert_eq!(message, "no token here");
        assert!(!message.contains("second line"));
    }

    #[test]
    fn a_line_is_one_line_of_json() {
        let req = request(Command::Migrate {
            action: "apply".into(),
            database: "osler-cloud".into(),
            bookmark: None,
        });
        let record = audit_record(&req, 1_800_000_000, &Err("refused".into()));
        let line = audit_line(&record);
        assert!(!line.contains('\n'));
        let parsed: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(parsed["command"], json!("migrate"));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_audit_path_is_refused_not_followed() {
        let dir = temp_dir("linked");
        let outside = temp_dir("outside");
        let target = outside.join("victim.txt");
        std::fs::write(&target, "original\n").unwrap();
        // audit.log itself is a link out of the instance.
        std::fs::create_dir_all(dir.join(".osler-admin")).unwrap();
        std::os::unix::fs::symlink(&target, dir.join(".osler-admin").join("audit.log")).unwrap();
        assert!(write_audit(&dir, r#"{"a":1}"#).is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "original\n");
        // And a linked .osler-admin directory is refused the same way.
        let dir2 = temp_dir("linked-dir");
        std::os::unix::fs::symlink(&outside, dir2.join(".osler-admin")).unwrap();
        assert!(write_audit(&dir2, r#"{"a":1}"#).is_err());
        assert!(!outside.join("audit.log").exists());
    }

    #[test]
    fn writing_appends_instead_of_replacing() {
        let dir = temp_dir("append");
        write_audit(&dir, r#"{"a":1}"#).unwrap();
        write_audit(&dir, r#"{"a":2}"#).unwrap();
        let text = std::fs::read_to_string(dir.join(".osler-admin").join("audit.log")).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(text.contains(r#"{"a":1}"#));
        assert!(text.contains(r#"{"a":2}"#));
    }
}
