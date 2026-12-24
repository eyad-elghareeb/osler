//! Asking a deployed instance whether it is alive.
//!
//! One request, `GET {worker}/v1/health`, and the same reading of the answer the
//! Tauri app has always used: a 200 whose body says `"ok":true`. It lives here so
//! both windows ask the same question and read the same answer, and so the
//! address handling (the trailing slash an owner pastes, the spaces around it)
//! is tested rather than repeated.

use serde::Serialize;

/// Why the question could not be asked, or the answer could not be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealthError {
    /// There is no address to ask.
    NoAddress,
    /// The address was there and the request did not arrive.
    Unreachable(String),
}

impl HealthError {
    /// The sentence the Tauri app shows. A window that speaks another language
    /// writes its own from the variant.
    pub fn english(&self) -> String {
        match self {
            HealthError::NoAddress => {
                "No Worker address to check. Fill in the Worker URL first.".to_string()
            }
            HealthError::Unreachable(why) => format!("Health check failed: {why}"),
        }
    }
}

/// What the instance answered.
#[derive(Debug, Clone, Serialize)]
pub struct HealthReport {
    /// Alive: a 200 that said `"ok":true`.
    pub ok: bool,
    pub status: u16,
    /// The answer, capped: enough to read the reason, not a whole document.
    pub body: String,
}

/// The address to ask: the owner's Worker URL without its trailing slash, with
/// the health path on the end.
pub fn health_url(worker_url: &str) -> Result<String, HealthError> {
    let base = worker_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(HealthError::NoAddress);
    }
    Ok(format!("{base}/v1/health"))
}

/// Read an answer. A 200 is not enough on its own: the Worker answers its own
/// error pages with 200 in some deployments, so the body has to agree.
///
/// The body is read as JSON first, because a Worker that pretty-prints its
/// answer (`"ok": true`, with a space) is alive all the same; the plain
/// substring is the fallback for an answer that is not JSON at all.
pub fn parse_health(status: u16, body: &str) -> HealthReport {
    let says_ok = match serde_json::from_str::<serde_json::Value>(body) {
        Ok(value) => value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
        Err(_) => body.contains("\"ok\":true"),
    };
    HealthReport {
        ok: status == 200 && says_ok,
        status,
        body: body.chars().take(300).collect(),
    }
}

/// Ask the instance. A read: it changes nothing, so a window may call it freely.
pub fn check_worker_health(worker_url: &str) -> Result<HealthReport, HealthError> {
    let url = health_url(worker_url)?;
    let agent = ureq::AgentBuilder::new()
        .timeout_read(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(10))
        .build();
    let res = match agent.get(&url).call() {
        Ok(res) => res,
        Err(ureq::Error::Status(code, res)) => {
            // A status is an answer, not a failure to ask: the instance said
            // something, and the window shows what.
            let body = res.into_string().unwrap_or_default();
            return Ok(parse_health(code, &body));
        }
        Err(other) => return Err(HealthError::Unreachable(other.to_string())),
    };
    let status = res.status();
    let body = res.into_string().unwrap_or_default();
    Ok(parse_health(status, &body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_survives_what_an_owner_pastes() {
        assert_eq!(
            health_url(" https://site.example/ ").unwrap(),
            "https://site.example/v1/health"
        );
        assert_eq!(
            health_url("https://site.example").unwrap(),
            "https://site.example/v1/health"
        );
    }

    #[test]
    fn an_empty_address_is_refused_before_the_request() {
        assert_eq!(health_url("   "), Err(HealthError::NoAddress));
        assert!(HealthError::NoAddress.english().contains("Worker URL"));
    }

    #[test]
    fn a_200_only_counts_when_the_body_agrees() {
        let good = parse_health(200, "{\"ok\":true,\"deps\":{}}");
        assert!(good.ok);
        let lying = parse_health(200, "<html>not the worker</html>");
        assert!(!lying.ok);
        // Pretty-printed JSON is still a healthy answer.
        assert!(parse_health(200, "{\"ok\": true, \"deps\": {}}").ok);
        // JSON that says otherwise is not.
        assert!(!parse_health(200, "{\"ok\": false}").ok);
        let down = parse_health(503, "{\"ok\":true}");
        assert!(!down.ok);
        assert_eq!(down.status, 503);
    }

    #[test]
    fn the_answer_is_capped_so_the_window_stays_small() {
        let long = "x".repeat(1000);
        assert_eq!(parse_health(200, &long).body.chars().count(), 300);
    }

    /// The local instance trial (`npm run trial:local-instance`) points this
    /// at the real Worker it booted locally, so the manager's own health
    /// code is proved against a real instance shape, not only a stub socket.
    /// Without the variable it is a no-op: a normal `cargo test` has no
    /// instance to ask.
    #[test]
    fn trial_instance_answers_health_when_asked() {
        let Ok(url) = std::env::var("OSLER_TRIAL_WORKER_URL") else {
            return;
        };
        let report = check_worker_health(&url)
            .unwrap_or_else(|error| panic!("health check against {url} failed: {}", error.english()));
        assert!(report.ok, "trial instance at {url} answered {report:?}");
        assert_eq!(report.status, 200);
    }

    /// A real request against a real socket, so the path from the address to the
    /// parsed answer is proved rather than assumed.
    #[test]
    fn it_asks_the_health_path_and_reads_the_answer() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let asked = String::from_utf8_lossy(&buf).to_string();
                let body = "{\"ok\":true}";
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .as_bytes(),
                );
                return asked;
            }
            String::new()
        });
        let report = check_worker_health(&format!("http://127.0.0.1:{port}/")).unwrap();
        let asked = handle.join().unwrap();
        assert!(asked.starts_with("GET /v1/health"), "asked for {asked}");
        assert!(report.ok, "{report:?}");
        assert_eq!(report.status, 200);
    }
}
