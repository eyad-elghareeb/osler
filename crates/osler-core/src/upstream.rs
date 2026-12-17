// NOTE: until the extraction commits land (native-instance-manager/CRATE-SPLIT.md),
// tauri-admin/src/upstream.rs still holds the copy the app builds. Keep the two identical.
// This copy is the one that will survive; the app's goes away when it depends on this crate.

// upstream.rs — has the Osler core branch moved since an instance took it?
//
// The Instances list should answer that before anyone presses a button, so the
// badge is there when the owner opens the window. It is asked on GitHub and
// only on GitHub:
//
//   • The folder is not read for a plan. Diffing an instance against the remote
//     tree costs a tree download and a `git hash-object` over every core file;
//     that is the updater's job, when the owner asks for an update.
//   • The Osler source checkout on this computer is not needed. A released
//     build does not ship one, so a check that needs it would be silent for
//     every self-hoster.
//   • Anything that cannot be answered is answered with nothing. No sign-in, no
//     network, a repository that shares no history with upstream: the list
//     shows no badge rather than an error or a standing complaint.
//
// The comparison itself is GitHub's: `compare/{branch}...{owner}:{branch}`
// reports how many commits the upstream branch has that the instance's branch
// does not. When the two repositories share no history GitHub refuses, and the
// fallback is the commit this app last applied, which is recorded in the
// instance after every update.

use serde_json::Value;

/// Percent-encode the characters a branch name can contain that would otherwise
/// change the URL path: a branch like `release/2026` must stay one path
/// segment, not two.
pub fn encode_branch(branch: &str) -> String {
    let mut out = String::new();
    for byte in branch.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

/// The GitHub comparison of an instance's branch against the upstream branch:
/// "what does main have that this repository does not?"
pub fn compare_url(repo: &str, branch: &str, upstream_repo: &str, upstream_branch: &str) -> String {
    let owner = upstream_repo.split('/').next().unwrap_or("");
    format!(
        "https://api.github.com/repos/{}/compare/{}...{}:{}",
        repo,
        encode_branch(branch),
        owner,
        encode_branch(upstream_branch)
    )
}

/// How many commits the upstream branch is ahead, from a compare response. A
/// refusal (404 for two repositories with no shared history, 403 for a rate
/// limit) is `None`: the caller has nothing to say, not an error to show.
pub fn behind_from_compare(status: u16, body: &str) -> Option<usize> {
    if status != 200 {
        return None;
    }
    let value: Value = serde_json::from_str(body).ok()?;
    value.get("behind_by")?.as_u64().map(|n| n as usize)
}

/// The commit a branch points at, from a commit response.
pub fn tip_from_commit(status: u16, body: &str) -> Option<String> {
    if status != 200 {
        return None;
    }
    let value: Value = serde_json::from_str(body).ok()?;
    let sha = value.get("sha")?.as_str()?.trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

/// What to show for one instance.
///
/// `behind` is GitHub's answer about the repository; `marker` is the commit
/// this app last applied to the folder; `tip` is upstream's current commit.
/// `None` means the check could not tell, and nothing is shown.
pub fn verdict(
    behind: Option<usize>,
    marker: Option<&str>,
    tip: Option<&str>,
) -> Option<(&'static str, Option<usize>)> {
    if let Some(count) = behind {
        // GitHub answered. Zero commits behind is current, and a number is a
        // real count, not an estimate.
        return Some((if count > 0 { "behind" } else { "current" }, Some(count)));
    }
    match (marker.map(str::trim), tip.map(str::trim)) {
        (Some(m), Some(t)) if !m.is_empty() && !t.is_empty() => {
            if m == t {
                Some(("current", None))
            } else {
                // The instance is on a commit that is not the tip. The number of
                // commits in between is unknown without a second request, so the
                // badge says there is something without inventing a count.
                Some(("behind", None))
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_branch_with_a_slash_stays_one_path_segment() {
        assert_eq!(encode_branch("main"), "main");
        assert_eq!(encode_branch("release/2026"), "release%2F2026");
        assert_eq!(encode_branch("fix the thing"), "fix%20the%20thing");
    }

    #[test]
    fn the_comparison_names_the_upstream_owner_not_the_whole_repo() {
        assert_eq!(
            compare_url("eyad/my-school", "main", "eyad-elghareeb/osler", "main"),
            "https://api.github.com/repos/eyad/my-school/compare/main...eyad-elghareeb:main"
        );
        assert_eq!(
            compare_url("eyad/my-school", "release/2026", "eyad-elghareeb/osler", "main"),
            "https://api.github.com/repos/eyad/my-school/compare/release%2F2026...eyad-elghareeb:main"
        );
    }

    #[test]
    fn only_a_real_comparison_yields_a_number() {
        assert_eq!(behind_from_compare(200, r#"{"behind_by": 3, "ahead_by": 40}"#), Some(3));
        assert_eq!(behind_from_compare(200, r#"{"behind_by": 0}"#), Some(0));
        // Two repositories with no shared history, or a rate limit: nothing to say.
        assert_eq!(behind_from_compare(404, r#"{"message":"Not Found"}"#), None);
        assert_eq!(behind_from_compare(403, r#"{"message":"rate limit"}"#), None);
        assert_eq!(behind_from_compare(200, "not json"), None);
        assert_eq!(behind_from_compare(200, r#"{"status":"diverged"}"#), None);
    }

    #[test]
    fn a_commit_response_yields_its_sha_or_nothing() {
        assert_eq!(tip_from_commit(200, r#"{"sha":"abc123"}"#), Some("abc123".into()));
        assert_eq!(tip_from_commit(200, r#"{"sha":"  "}"#), None);
        assert_eq!(tip_from_commit(404, r#"{"sha":"abc123"}"#), None);
        assert_eq!(tip_from_commit(200, "{}"), None);
    }

    #[test]
    fn githubs_count_beats_the_recorded_commit() {
        // The repository is current even though the folder's marker is older:
        // GitHub compared the branches, so its answer wins.
        assert_eq!(
            verdict(Some(0), Some("old"), Some("new")),
            Some(("current", Some(0)))
        );
        assert_eq!(
            verdict(Some(7), None, None),
            Some(("behind", Some(7)))
        );
    }

    #[test]
    fn a_refused_comparison_falls_back_to_the_recorded_commit_without_a_count() {
        // GitHub refuses to compare two repositories with no shared history.
        let behind = behind_from_compare(404, r#"{"message":"Not Found"}"#);
        assert_eq!(behind, None);
        // The folder was last updated to a commit that is not main's tip, so
        // there is something to say even though the distance is unknown.
        assert_eq!(
            verdict(behind, Some("abc123"), Some("def456")),
            Some(("behind", None)),
            "a fresh repository must still earn a badge, without a made-up count"
        );
        // And when the recorded commit is main's tip, there is nothing to say.
        assert_eq!(verdict(behind, Some("abc123"), Some("abc123")), Some(("current", None)));
    }

    #[test]
    fn without_a_comparison_the_recorded_commit_decides() {
        assert_eq!(verdict(None, Some("abc"), Some("abc")), Some(("current", None)));
        assert_eq!(verdict(None, Some("abc"), Some("def")), Some(("behind", None)));
        // Never updated, so there is no record of what it is on: say nothing.
        assert_eq!(verdict(None, None, Some("def")), None);
        assert_eq!(verdict(None, Some("abc"), None), None);
        assert_eq!(verdict(None, Some("  "), Some("def")), None);
    }
}
