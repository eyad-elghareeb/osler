// health.rs — one button that answers "is my site actually working".
//
// The app can deploy, migrate and read logs, but an owner's real question is
// simpler: is it up, and if not, what is the one thing to fix. This collects
// the answers it can get without guessing, in the order a person would check
// them, and says which of them is the one to act on.
//
// Nothing here writes anything: a health check that changes state is not a
// health check.

use serde_json::{json, Value};
use std::time::Duration;
use tauri::State;

use crate::commands::ProjectRoot;

/// How bad one check is.
pub const OK: &str = "ok";
pub const ATTENTION: &str = "attention";
pub const FAILING: &str = "failing";
pub const SKIPPED: &str = "skipped";

/// The whole answer: the worst single check decides the verdict, because a site
/// that answers 200 with no database is still broken.
pub fn verdict(statuses: &[&str]) -> &'static str {
    if statuses.iter().any(|s| *s == FAILING) {
        return FAILING;
    }
    if statuses.iter().any(|s| *s == ATTENTION) {
        return ATTENTION;
    }
    if statuses.iter().any(|s| *s == OK) {
        return OK;
    }
    SKIPPED
}

/// The id of the check to fix first: the failing one, else the one needing
/// attention, else nothing. The id rather than a sentence, because the view
/// translates it; a sentence built here would be English in an Arabic window.
pub fn first_problem_id(checks: &[Value]) -> Option<String> {
    for wanted in [FAILING, ATTENTION] {
        if let Some(check) = checks
            .iter()
            .find(|c| c.get("status").and_then(Value::as_str) == Some(wanted))
        {
            return check
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    }
    None
}

fn check(id: &str, status: &str, detail: impl Into<String>) -> Value {
    json!({ "id": id, "status": status, "detail": detail.into() })
}

/// One HTTP answer, without a body: status code, or the reason it failed.
fn probe(url: &str) -> Result<u16, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_read(Duration::from_secs(8))
        .timeout_connect(Duration::from_secs(6))
        .build();
    match agent.get(url).call() {
        Ok(response) => Ok(response.status()),
        Err(ureq::Error::Status(code, _)) => Ok(code),
        Err(e) => Err(e.to_string()),
    }
}

/// A URL from the instance config, or a reason it is not usable. Refusing an
/// empty or non-http value here keeps a probe from turning into a guess.
pub fn usable_url(raw: &str) -> Result<String, String> {
    let value = raw.trim().trim_end_matches('/');
    if value.is_empty() {
        return Err("no address is set".to_string());
    }
    if !(value.starts_with("http://") || value.starts_with("https://")) {
        return Err(format!("{} is not an address that starts with http", value));
    }
    Ok(value.to_string())
}

/// Every check this instance can answer, worst first in the owner's reading
/// order: the site, the Worker behind it, the database it needs, and the two
/// credentials the app itself uses.
pub(crate) fn run_public(config: &Value, deploy_config: &Value, repo_linked: bool, github_token: bool) -> Value {
    let mut checks: Vec<Value> = Vec::new();

    let site = config.get("site").and_then(|s| s.get("url")).and_then(Value::as_str).unwrap_or("");
    match usable_url(site) {
        Ok(url) => match probe(&url) {
            Ok(code) if (200..400).contains(&code) => {
                checks.push(check("site", OK, format!("{} answered {}", url, code)))
            }
            Ok(code) => checks.push(check(
                "site",
                FAILING,
                format!("{} answered {}. The site is published but not serving pages.", url, code),
            )),
            Err(e) => checks.push(check(
                "site",
                FAILING,
                format!("{} did not answer: {}", url, e),
            )),
        },
        Err(why) => checks.push(check(
            "site",
            ATTENTION,
            format!("The site address is not set ({}), so nothing was checked.", why),
        )),
    }

    let worker = config
        .get("cloud")
        .and_then(|c| c.get("apiUrl"))
        .and_then(Value::as_str)
        .unwrap_or("");
    match usable_url(worker) {
        Ok(url) => match probe(&format!("{}/v1/health", url)) {
            Ok(200) => checks.push(check("worker", OK, format!("{} answered its health check", url))),
            Ok(code) => checks.push(check(
                "worker",
                FAILING,
                format!(
                    "{}/v1/health answered {}. The Worker is deployed but not healthy.",
                    url, code
                ),
            )),
            Err(e) => checks.push(check(
                "worker",
                FAILING,
                format!("{}/v1/health did not answer: {}", url, e),
            )),
        },
        Err(why) => checks.push(check(
            "worker",
            ATTENTION,
            format!("The Worker address is not set ({}), so it was not checked.", why),
        )),
    }

    let database = deploy_config
        .get("cloudflare_pages")
        .and_then(|c| c.get("d1_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .unwrap_or("");
    if database.is_empty() {
        checks.push(check(
            "database",
            ATTENTION,
            "No database name is recorded, so the app cannot say which database the site uses.",
        ));
    } else {
        checks.push(check(
            "database",
            OK,
            format!("{} is the database this instance deploys with.", database),
        ));
    }

    if repo_linked {
        checks.push(check(
            "repository",
            OK,
            "This instance is linked to a repository, so deploys, migrations and updates can run there.",
        ));
    } else {
        checks.push(check(
            "repository",
            ATTENTION,
            "This instance is not linked to a repository. Deploys and updates work only from this computer until it is.",
        ));
    }

    if github_token {
        checks.push(check("signin", OK, "GitHub is signed in, so the app can reach the repository."));
    } else {
        checks.push(check(
            "signin",
            FAILING,
            "GitHub is not signed in, so the app cannot deploy, migrate or update. Sign in on the GitHub page.",
        ));
    }

    let statuses: Vec<&str> = checks
        .iter()
        .filter_map(|c| c.get("status").and_then(Value::as_str))
        .collect();
    let overall = verdict(&statuses);
    let problem_id = first_problem_id(&checks);
    json!({
        "overall": overall,
        "checks": checks,
        "firstProblemId": problem_id,
    })
}

/// Check everything this instance can answer, and change nothing.
#[tauri::command]
pub async fn health_check(
    app: tauri::AppHandle,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let config = crate::config::read_config_value(&root);
    let deploy_config = crate::deploy::read_deploy_config_pub(&root);
    let repo_linked = !crate::instances::repo_for(&app, &root.display().to_string()).is_empty();
    let github_token = crate::github::has_stored_token(Some(&root));
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_public(&config, &deploy_config, repo_linked, github_token)
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::{first_problem_id, run_public as run, usable_url, verdict, ATTENTION, FAILING, OK, SKIPPED};
    use serde_json::json;

    #[test]
    fn the_worst_check_decides_the_verdict() {
        assert_eq!(verdict(&[OK, OK]), OK);
        assert_eq!(verdict(&[OK, ATTENTION]), ATTENTION);
        assert_eq!(verdict(&[ATTENTION, FAILING, OK]), FAILING);
        assert_eq!(verdict(&[]), SKIPPED);
    }

    #[test]
    fn the_first_thing_to_fix_is_the_failing_one_not_the_noisy_one() {
        let checks = vec![
            json!({"id": "site", "status": ATTENTION, "detail": "no address"}),
            json!({"id": "signin", "status": FAILING, "detail": "not signed in"}),
        ];
        assert_eq!(first_problem_id(&checks).unwrap(), "signin");
        assert_eq!(first_problem_id(&[]), None);
    }

    #[test]
    fn an_address_that_is_not_an_address_is_refused_before_anything_is_fetched() {
        assert_eq!(usable_url("https://a.example/").unwrap(), "https://a.example");
        assert!(usable_url("").is_err());
        assert!(usable_url("a.example").is_err());
        assert!(usable_url("ftp://a.example").is_err());
    }

    #[test]
    fn a_site_with_no_address_is_attention_not_a_failure() {
        let result = run(&json!({}), &json!({}), false, false);
        assert_eq!(result["overall"], json!(FAILING), "not signed in is a failure");
        let ids: Vec<&str> = result["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["site", "worker", "database", "repository", "signin"]);
        let site = &result["checks"][0];
        assert_eq!(site["status"], json!(ATTENTION));
        assert!(site["detail"].as_str().unwrap().contains("not set"));
    }

    #[test]
    fn a_linked_repository_and_a_database_are_reported_as_ok_without_the_network() {
        let deploy = json!({"cloudflare_pages": {"d1_name": "osler-cloud"}});
        let result = run(&json!({}), &deploy, true, true);
        let database = result["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == json!("database"))
            .cloned()
            .unwrap();
        assert_eq!(database["status"], json!(OK));
        assert!(database["detail"].as_str().unwrap().contains("osler-cloud"));
        let repository = result["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == json!("repository"))
            .cloned()
            .unwrap();
        assert_eq!(repository["status"], json!(OK));
    }
}
