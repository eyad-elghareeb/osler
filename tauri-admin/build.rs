fn main() {
    // Re-run this build script whenever .env changes so the public client ID
    // is picked up without a manual `cargo clean`.
    println!("cargo:rerun-if-changed=.env");

    // Load a project-local .env file (if present) so the GitHub OAuth
    // client_id can be supplied at build time without hardcoding it in source.
    // The client_id is public and safe to ship.
    //
    // No client secret is read or injected here; a Tauri build is inspectable.
    // GitHub's token endpoint currently requires one, so it can be configured
    // by the operator at runtime in Settings -> GitHub.
    if let Ok(contents) = std::fs::read_to_string(".env") {
        for line in contents.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                if k.trim() == "GH_OAUTH_CLIENT_ID" {
                    let trimmed = v.trim().trim_matches('"').trim();
                    if !trimmed.is_empty() {
                        println!("cargo:rustc-env=OSLER_GH_CLIENT_ID={}", trimmed);
                    }
                    break;
                }
            }
        }
    }
    // `option_env!` in github.rs handles the missing-var case gracefully, so no
    // fallback env injection is required here.

    tauri_build::build()
}
