// deploy.rs — what the deploy screens ask before anything is deployed.
//
// Only the reads live here so far: the connection test against Cloudflare and
// the shape of its answer. The deploy itself is a long job with its own state
// and log, and it stays in the Tauri app until it is moved whole rather than in
// halves.

use serde_json::{json, Value};

pub const CF_API_BASE: &str = "https://api.cloudflare.com/client/v4";

/// Where the Cloudflare API lives. `OSLER_CF_API_BASE` exists so a test or a
/// local stub can answer instead of Cloudflare; the app never sets it.
pub fn api_base() -> String {
    std::env::var("OSLER_CF_API_BASE").unwrap_or_else(|_| CF_API_BASE.to_string())
}

/// The project a Cloudflare Pages connection test asks about.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct PagesProject {
    pub name: String,
    pub subdomain: String,
}

/// Why a connection test failed. The wrapper is ours, so each window writes it
/// in its own language; the status is kept because it belongs in the sentence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeployError {
    /// A field the request needs is empty. The name is the one the form shows.
    MissingField(&'static str),
    Unauthorized,
    Forbidden,
    NotFound,
    Status(u16),
    Unreachable,
    NotJson,
}

impl DeployError {
    pub fn status(&self) -> Option<u16> {
        match self {
            DeployError::Unauthorized => Some(401),
            DeployError::Forbidden => Some(403),
            DeployError::NotFound => Some(404),
            DeployError::Status(code) => Some(*code),
            _ => None,
        }
    }

    /// The sentence the Tauri app shows, each case saying what to do next.
    pub fn english(&self) -> String {
        match self {
            DeployError::MissingField(name) => {
                format!("{name} is empty. Fill it in the deploy settings, then test again.")
            }
            DeployError::Unauthorized => {
                "Cloudflare refused the API token (401). Check the token in the deploy settings."
                    .to_string()
            }
            DeployError::Forbidden => {
                "Cloudflare accepted the token but refused this project (403). The token may not \
                 have Pages permission for this account."
                    .to_string()
            }
            DeployError::NotFound => {
                "Cloudflare has no Pages project by that name (404). Check the project name and \
                 the account id."
                    .to_string()
            }
            DeployError::Status(code) => format!("Cloudflare refused the request ({code})."),
            DeployError::Unreachable => {
                "Could not reach Cloudflare. Check the connection, then test again.".to_string()
            }
            DeployError::NotJson => {
                "Cloudflare answered with something that is not JSON.".to_string()
            }
        }
    }
}

/// The address the connection test reads.
pub fn pages_project_url(account_id: &str, project: &str) -> String {
    format!(
        "{}/accounts/{}/pages/projects/{}",
        api_base(),
        account_id.trim(),
        project.trim()
    )
}

/// Cloudflare wraps every answer in `{ result, success, errors }`. The project
/// is under `result`, and a missing one is an empty name rather than a panic.
pub fn parse_pages_project(value: &Value) -> PagesProject {
    PagesProject {
        name: value
            .pointer("/result/name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        subdomain: value
            .pointer("/result/subdomain")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    }
}

/// The three fields a Pages request needs, refused by name when one is empty so
/// the owner knows which box to fill rather than getting a 404 from Cloudflare.
pub fn require_pages_fields(
    token: &str,
    account_id: &str,
    project: &str,
) -> Result<(), DeployError> {
    if token.trim().is_empty() {
        return Err(DeployError::MissingField("API token"));
    }
    if account_id.trim().is_empty() {
        return Err(DeployError::MissingField("Account ID"));
    }
    if project.trim().is_empty() {
        return Err(DeployError::MissingField("Project name"));
    }
    Ok(())
}

/// Ask Cloudflare whether this token can see this Pages project. A read: it
/// creates nothing and changes nothing.
pub fn test_pages_connection(
    token: &str,
    account_id: &str,
    project: &str,
) -> Result<PagesProject, DeployError> {
    require_pages_fields(token, account_id, project)?;
    let url = pages_project_url(account_id, project);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(15))
        .user_agent("osler-instance-manager")
        .build();
    let resp = agent
        .get(&url)
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .set("Content-Type", "application/json")
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(401, _) => DeployError::Unauthorized,
            ureq::Error::Status(403, _) => DeployError::Forbidden,
            ureq::Error::Status(404, _) => DeployError::NotFound,
            ureq::Error::Status(code, _) => DeployError::Status(code),
            _ => DeployError::Unreachable,
        })?;
    let value: Value = resp.into_json().map_err(|_| DeployError::NotJson)?;
    Ok(parse_pages_project(&value))
}

/// The details a successful test reports, in the shape the Tauri command sends.
pub fn connection_details(project: &PagesProject) -> Value {
    json!({ "project": project.name, "subdomain": project.subdomain })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_field_is_refused_by_the_name_the_form_shows() {
        let err = require_pages_fields("", "acct", "site").unwrap_err();
        assert_eq!(err, DeployError::MissingField("API token"));
        assert!(err.english().contains("API token is empty"), "{}", err.english());

        let err = require_pages_fields("t", "  ", "site").unwrap_err();
        assert_eq!(err, DeployError::MissingField("Account ID"));

        let err = require_pages_fields("t", "acct", "").unwrap_err();
        assert_eq!(err, DeployError::MissingField("Project name"));
    }

    #[test]
    fn the_test_reads_the_project_address_cloudflare_documents() {
        let url = pages_project_url(" acct123 ", " my-site ");
        assert!(url.ends_with("/accounts/acct123/pages/projects/my-site"), "{url}");
        assert!(url.starts_with("https://api.cloudflare.com/client/v4"), "{url}");
    }

    #[test]
    fn cloudflares_wrapper_is_read_under_result() {
        let project = parse_pages_project(&json!({
            "success": true,
            "result": { "name": "my-site", "subdomain": "my-site.pages.dev" }
        }));
        assert_eq!(project.name, "my-site");
        assert_eq!(project.subdomain, "my-site.pages.dev");
        // An answer without a result yields empty strings, not a panic.
        let bare = parse_pages_project(&json!({ "success": false }));
        assert_eq!(bare.name, "");
        assert_eq!(bare.subdomain, "");
    }

    #[test]
    fn each_refusal_says_what_to_do_next_and_keeps_its_status() {
        assert_eq!(DeployError::Unauthorized.status(), Some(401));
        assert!(DeployError::Unauthorized.english().contains("API token"));
        assert!(DeployError::Forbidden.english().contains("Pages permission"));
        assert!(DeployError::NotFound.english().contains("project name"));
        assert!(DeployError::Status(500).english().contains("500"));
        assert!(DeployError::Unreachable.english().contains("Could not reach Cloudflare"));
        assert_eq!(DeployError::MissingField("x").status(), None);
    }

    #[test]
    fn the_details_carry_the_project_and_its_address() {
        let details = connection_details(&PagesProject {
            name: "my-site".to_string(),
            subdomain: "my-site.pages.dev".to_string(),
        });
        assert_eq!(details["project"], json!("my-site"));
        assert_eq!(details["subdomain"], json!("my-site.pages.dev"));
    }
}
