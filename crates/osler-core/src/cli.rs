// NOTE: until the extraction commits land (native-instance-manager/CRATE-SPLIT.md),
// tauri-admin/src/cli.rs still holds the copy the app builds. Keep the two identical.
// This copy is the one that will survive; the app's goes away when it depends on this crate.

// cli.rs — the same actions the buttons start, reachable from a terminal.
//
// The app is the normal way to run a deploy, a migration or an update. This is
// the second way, for a script or a person who is already in a terminal: it
// parses arguments and says exactly what would run, and nothing more. The
// dispatch itself stays in github.rs, so a command here and a button there
// start the same workflow with the same inputs.
//
// Parsing is a pure function with tests, because a typo in an argument must be
// refused before anything reaches GitHub, and the refusal has to say which
// argument was wrong.

/// What a run should do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    /// Publish the site: the deploy workflow. `live` false is a dry run, which
    /// is what a deploy does unless it is asked to publish.
    Deploy { live: bool },
    /// Run a database action: the migrate workflow.
    Migrate {
        action: String,
        database: String,
        bookmark: Option<String>,
    },
    /// Take the upstream project's changes as a pull request.
    Update { upstream: String, branch: String },
    /// Read the newest run of one workflow, and change nothing.
    Status { workflow: String },
}

/// One parsed command line.
impl Command {
    /// The command's name, as it is typed and as it is written in the audit
    /// line. One source, so a log cannot disagree with the command it records.
    pub fn name(&self) -> &'static str {
        match self {
            Command::Deploy { .. } => "deploy",
            Command::Migrate { .. } => "migrate",
            Command::Update { .. } => "update",
            Command::Status { .. } => "status",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    /// Folder of the instance to act on.
    pub instance: String,
    /// Branch the workflow runs from, when the command line named one. Empty
    /// means the instance's own branch, which is the branch the app uses.
    pub git_ref: Option<String>,
    /// Print JSON instead of a sentence.
    pub json: bool,
    /// What to do.
    pub command: Command,
}

/// Either a command line that can run, or a request for the usage text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Parsed {
    Help,
    Run(Request),
}

pub const USAGE: &str = "\
osler <command> --instance <folder> [options]

Commands:
  deploy    Publish the site from the instance's repository.
  migrate   Run a database action: --action apply|rollback|restore --database <name>
            (restore also needs --bookmark <id>).
  update    Take the upstream project's changes as a pull request:
            --upstream <owner/name> --branch <branch>, both optional.
  status    Read the newest run without changing anything:
            --workflow deploy|migrate|update.

Options:
  --instance <folder>  The instance to act on. Required.
  --ref <branch>       The branch to run from. Default: the instance's branch.
  --live               deploy only: publish for real. Without it a deploy is a
                       dry run, which is what the deploy workflow does by default.
  --json               Print JSON instead of a sentence.
  --help               This text.

The desktop app accepts the same commands.";

const ACTIONS: [&str; 3] = ["apply", "rollback", "restore"];
const WORKFLOWS: [&str; 3] = ["deploy", "migrate", "update"];

fn flag_value(args: &[String], name: &str) -> Result<Option<String>, String> {
    let mut found: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            let value = args.get(i + 1).ok_or_else(|| {
                format!("{} needs a value after it, so nothing was started.", name)
            })?;
            if value.starts_with("--") {
                return Err(format!(
                    "{} needs a value after it, so nothing was started.",
                    name
                ));
            }
            if found.is_some() {
                return Err(format!("{} was given twice, so nothing was started.", name));
            }
            found = Some(value.clone());
            i += 2;
            continue;
        }
        i += 1;
    }
    Ok(found)
}

fn no_unknown_flags(args: &[String], allowed: &[&str]) -> Result<(), String> {
    for arg in args {
        if arg.starts_with("--") && !allowed.contains(&arg.as_str()) {
            return Err(format!(
                "{} is not an option this understands, so nothing was started. Run osler --help.",
                arg
            ));
        }
    }
    Ok(())
}

fn word(args: &[String]) -> Option<String> {
    args.iter().find(|a| !a.starts_with("--")).cloned()
}

/// Turn a command line into something that can run, or refuse it.
pub fn parse(args: &[String]) -> Result<Parsed, String> {
    if args.is_empty() || args.iter().any(|a| a == "--help" || a == "-h") {
        return Ok(Parsed::Help);
    }
    let verb = word(args).ok_or_else(|| {
        "Say what to do: deploy, migrate, update or status. Run osler --help.".to_string()
    })?;
    let instance = flag_value(args, "--instance")?.unwrap_or_default();
    if instance.trim().is_empty() {
        return Err("--instance names the folder to act on, and it is required.".to_string());
    }
    let git_ref = flag_value(args, "--ref")?
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty());
    let json = args.iter().any(|a| a == "--json");

    let command = match verb.as_str() {
        "deploy" => {
            no_unknown_flags(args, &["--instance", "--ref", "--json", "--live"])?;
            Command::Deploy {
                live: args.iter().any(|a| a == "--live"),
            }
        }
        "migrate" => {
            no_unknown_flags(
                args,
                &["--instance", "--ref", "--json", "--action", "--database", "--bookmark"],
            )?;
            let action = flag_value(args, "--action")?.unwrap_or_default();
            if !ACTIONS.contains(&action.as_str()) {
                return Err(format!(
                    "--action has to be one of {}, so nothing was started.",
                    ACTIONS.join(", ")
                ));
            }
            let database = flag_value(args, "--database")?.unwrap_or_default();
            if database.trim().is_empty() {
                return Err("--database names the database to act on, and it is required.".to_string());
            }
            let bookmark = flag_value(args, "--bookmark")?;
            // A restore with no point to restore to would run and then refuse,
            // after the workflow has already started; refuse it here instead.
            if action == "restore" && bookmark.as_deref().unwrap_or("").trim().is_empty() {
                return Err(
                    "--bookmark says where to restore to, and a restore needs it.".to_string(),
                );
            }
            Command::Migrate {
                action,
                database: database.trim().to_string(),
                bookmark,
            }
        }
        "update" => {
            no_unknown_flags(
                args,
                &["--instance", "--ref", "--json", "--upstream", "--branch"],
            )?;
            Command::Update {
                upstream: flag_value(args, "--upstream")?.unwrap_or_default(),
                branch: flag_value(args, "--branch")?.unwrap_or_default(),
            }
        }
        "status" => {
            no_unknown_flags(args, &["--instance", "--ref", "--json", "--workflow"])?;
            let workflow = flag_value(args, "--workflow")?.unwrap_or_default();
            if !WORKFLOWS.contains(&workflow.as_str()) {
                return Err(format!(
                    "--workflow has to be one of {}, so nothing was read.",
                    WORKFLOWS.join(", ")
                ));
            }
            Command::Status { workflow }
        }
        other => {
            return Err(format!(
                "{} is not a command this understands, so nothing was started. Run osler --help.",
                other
            ))
        }
    };

    Ok(Parsed::Run(Request {
        instance: instance.trim().to_string(),
        git_ref,
        json,
        command,
    }))
}

#[cfg(test)]
mod tests {
    use super::{parse, Command, Parsed};

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_string).collect()
    }

    fn run(line: &str) -> super::Request {
        match parse(&args(line)).unwrap() {
            Parsed::Run(request) => request,
            Parsed::Help => panic!("expected a command, got help for: {line}"),
        }
    }

    #[test]
    fn a_deploy_names_an_instance_and_runs_from_main_by_default() {
        let request = run("deploy --instance /srv/osler");
        assert_eq!(request.instance, "/srv/osler");
        assert_eq!(request.git_ref, None);
        assert_eq!(request.command, Command::Deploy { live: false });
    }

    #[test]
    fn a_deploy_is_a_dry_run_unless_it_is_told_to_publish() {
        assert_eq!(
            run("deploy --instance /srv/osler --live").command,
            Command::Deploy { live: true }
        );
        assert_eq!(
            run("deploy --instance /srv/osler --ref dev").git_ref,
            Some("dev".to_string())
        );
    }

    #[test]
    fn no_arguments_asks_for_the_usage_text() {
        assert_eq!(parse(&[]).unwrap(), Parsed::Help);
        assert_eq!(parse(&args("--help")).unwrap(), Parsed::Help);
        assert_eq!(parse(&args("deploy --help")).unwrap(), Parsed::Help);
    }

    #[test]
    fn an_instance_is_required_before_anything_runs() {
        assert!(parse(&args("deploy")).is_err());
        assert!(parse(&args("deploy --instance")).is_err());
        assert!(parse(&args("deploy --instance --ref main")).is_err());
    }

    #[test]
    fn a_flag_this_does_not_understand_is_refused() {
        let error = parse(&args("deploy --instance /srv/osler --force")).unwrap_err();
        assert!(error.contains("--force"), "{error}");
        assert!(parse(&args("migrate --instance /srv/osler --action apply --database db --dry-run"))
            .is_err());
    }

    #[test]
    fn a_migration_says_what_it_does_and_where() {
        let request = run("migrate --instance /srv/osler --action apply --database osler-cloud");
        assert_eq!(
            request.command,
            Command::Migrate {
                action: "apply".to_string(),
                database: "osler-cloud".to_string(),
                bookmark: None,
            }
        );
        assert!(parse(&args("migrate --instance /srv/osler --action drop --database db")).is_err());
        assert!(parse(&args("migrate --instance /srv/osler --action apply")).is_err());
    }

    #[test]
    fn a_restore_without_a_bookmark_is_refused_here_not_on_github() {
        assert!(parse(&args(
            "migrate --instance /srv/osler --action restore --database osler-cloud"
        ))
        .is_err());
        let request = run(
            "migrate --instance /srv/osler --action restore --database osler-cloud --bookmark abc",
        );
        assert_eq!(
            request.command,
            Command::Migrate {
                action: "restore".to_string(),
                database: "osler-cloud".to_string(),
                bookmark: Some("abc".to_string()),
            }
        );
    }

    #[test]
    fn an_update_leaves_the_defaults_to_the_dispatch() {
        let request = run("update --instance /srv/osler");
        assert_eq!(
            request.command,
            Command::Update {
                upstream: String::new(),
                branch: String::new(),
            }
        );
        let named = run("update --instance /srv/osler --upstream eyad/osler-site --branch dev");
        assert_eq!(
            named.command,
            Command::Update {
                upstream: "eyad/osler-site".to_string(),
                branch: "dev".to_string(),
            }
        );
    }

    #[test]
    fn status_reads_one_named_workflow_and_changes_nothing() {
        let request = run("status --instance /srv/osler --workflow migrate");
        assert_eq!(
            request.command,
            Command::Status {
                workflow: "migrate".to_string()
            }
        );
        assert!(parse(&args("status --instance /srv/osler --workflow everything")).is_err());
        assert!(parse(&args("status --instance /srv/osler")).is_err());
    }

    #[test]
    fn a_command_this_does_not_know_is_refused_with_the_usage_hint() {
        let error = parse(&args("deployy --instance /srv/osler")).unwrap_err();
        assert!(error.contains("--help"), "{error}");
    }
}
