// config.rs — Tauri IPC commands for reading / writing osler.config.json
// and generating a new Osler instance from a template.
//
// The config file lives at `<project_root>/public/osler.config.json`. The
// frontend (admin dashboard) reads it via `read_config` and writes it via
// `write_config`. The `generate_instance` command scaffolds a brand-new
// Osler project into a user-chosen directory by copying the template
// bundled with the admin app and patching in the user's site name, GitHub
// repo, and selected engines.

use crate::commands::ProjectRoot;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use walkdir::WalkDir;

/// Path to the config file inside the project root.
const CONFIG_REL: &str = "public/osler.config.json";

/// Default config skeleton used when generating a new instance. Mirrors the
/// `DEFAULT_CONFIG` in `src/lib/osler/config.ts` so a fresh project boots
/// without surprises. Kept inline (not read from disk) so the admin app
/// doesn't need to ship a template file alongside the Rust binary.
const DEFAULT_CONFIG_TEMPLATE: &str = include_str!("../default-osler-config.json");
const CLOUDFLARE_WRANGLER: &str = include_str!("../../cloudflare/worker/wrangler.toml");

/// Resolve the config file path inside the project root.
fn config_path(root: &Path) -> PathBuf {
    root.join(CONFIG_REL)
}

/// Top-level trees that must NEVER land in a generated instance, no matter how
/// the folder walk in `generate_instance_sync` is broadened later.
/// `tauri-admin/` is maintainer tooling (the desktop generator app's Rust
/// source + build tree) — an instance runs on Node.js alone and never needs
/// it. The rest are caches, VCS state, or previous admin/backup sidecars.
/// Path components that must never be copied into a generated instance when
/// they appear anywhere inside a copied template folder (dependency trees,
/// tool state, build output). Mirrors the top-level `is_generator_excluded`
/// intent for nested paths — e.g. `cloudflare/worker/dist` must not land in
/// a fresh instance just because its first component is `cloudflare`.
fn is_copy_skipped_component(name: &str) -> bool {
    matches!(name, "node_modules" | ".wrangler" | "target" | "dist")
}

/// Secret-bearing local files that must never land in a generated instance.
/// `cloudflare/worker/.dev.vars` holds the maintainer's live JWT / API keys;
/// its `.dev.vars.example` / `.env.example` siblings are safe templates and
/// are still copied.
fn is_copy_skipped_file(name: &str) -> bool {
    matches!(name, ".dev.vars")
}

/// Files a generated instance needs that are neither a copied folder nor
/// instance-specific content: the root build files, and the three workflows the
/// admin app dispatches (`.github/workflows/`).
///
/// The workflows matter as much as the build files. The Deploy, Migrations and
/// Update views start `deploy.yml`, `migrate.yml` and `update.yml` in the
/// repository the instance lives in. A scaffolded instance used to arrive
/// without them, so GitHub answered 404 on every dispatch and the app could
/// only report that the workflow was missing from a repository it had just
/// created. Copying them makes a generated instance deployable without the
/// owner hand-copying files out of the upstream project.
const INSTANCE_ROOT_FILES: [&str; 10] = [
    "package.json",
    "package-lock.json",
    ".nvmrc",
    "tsconfig.json",
    "next.config.ts",
    "tailwind.config.ts",
    "postcss.config.mjs",
    "components.json",
    "eslint.config.mjs",
    // Documents the NEXT_PUBLIC_* overrides and the production session secret
    // so a fresh instance owner finds them without the upstream repo.
    ".env.example",
];

/// The workflows the admin app can start. Each one is dispatched by name from
/// `github.rs`, so the names here and there have to stay the same;
/// `scripts/check-instance-workflows.mjs` fails the build when they drift.
const INSTANCE_WORKFLOWS: [&str; 3] = [
    ".github/workflows/deploy.yml",
    ".github/workflows/migrate.yml",
    ".github/workflows/update.yml",
];

/// Copy the loose files into the target, creating any folder they live in.
/// `.github/workflows/` does not exist in a fresh target, so the parents have to
/// be created here; a missing source file is skipped rather than failing, which
/// keeps a source checkout without one of the optional files usable.
fn copy_instance_files(source_root: &Path, target: &Path) -> Result<Vec<String>, String> {
    let mut copied = Vec::new();
    for rel in INSTANCE_ROOT_FILES.iter().chain(INSTANCE_WORKFLOWS.iter()) {
        let source = source_root.join(rel);
        if !source.is_file() {
            continue;
        }
        let dest = target.join(rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(&source, &dest).map_err(|e| e.to_string())?;
        copied.push((*rel).to_string());
    }
    Ok(copied)
}

fn is_generator_excluded(rel: &str) -> bool {
    let rel = rel.replace('\\', "/");
    let rel = rel.trim_start_matches('/');
    let first = rel.split('/').next().unwrap_or("");
    matches!(
        first,
        "tauri-admin"
            | ".git"
            | "node_modules"
            | "target"
            | ".next"
            | "out"
            | "dist"
            | ".wrangler"
            | ".osler-backup"
            | ".osler-admin"
    )
}

/// Prefer the complete instance template packaged with a production app. The
/// source-tree lookup remains solely for `cargo tauri dev`, where resources
/// are not installed next to a distributable app bundle.
fn resolve_template_root(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled_template = resource_dir.join("template");
        if bundled_template.join("src/app").is_dir()
            && bundled_template.join("package.json").is_file()
        {
            return Some(bundled_template);
        }
    }

    resolve_template_root_from_source()
}

fn resolve_template_root_from_source() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        let mut curr = exe.parent();
        while let Some(p) = curr {
            if p.join("src/app").is_dir() && p.join("package.json").is_file() {
                return Some(p.to_path_buf());
            }
            curr = p.parent();
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut curr = Some(cwd.as_path());
        while let Some(p) = curr {
            if p.join("src/app").is_dir() && p.join("package.json").is_file() {
                return Some(p.to_path_buf());
            }
            curr = p.parent();
        }
    }
    None
}

/* ═══════════════════════════════════════════════════════════════════════
read_config / write_config
═══════════════════════════════════════════════════════════════════════ */

/// The same file `read_config` returns, for callers that already hold a root
/// instead of a Tauri state. A missing or broken file is an empty object: the
/// health check reports what it could not read rather than failing to start.
pub fn read_config_value(root: &Path) -> Value {
    let p = config_path(root);
    std::fs::read_to_string(p)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}))
}

/// Read the project's `osler.config.json`. Returns the parsed JSON object.
#[tauri::command]
pub async fn read_config(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = config_path(&root);
        if !p.is_file() {
            return Err("Config file not found. Run the first-time wizard to create one.".into());
        }
        let raw = fs::read_to_string(&p).map_err(|e| e.to_string())?;
        let parsed: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        Ok(parsed)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Write a new config object to `osler.config.json`. Creates the file (and
/// the `public/` parent) if missing. Pretty-prints with 2-space indentation.
#[tauri::command]
pub async fn write_config(config: Value, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = config_path(&root);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let body = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
        fs::write(&p, body).map_err(|e| e.to_string())?;
        Ok(json!({ "written": true, "path": CONFIG_REL }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Check whether the project has a config file. Used by the frontend to
/// decide whether to launch the first-time wizard automatically.
#[tauri::command]
pub async fn config_exists(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = config_path(&root);
        Ok(json!({ "exists": p.is_file(), "path": CONFIG_REL }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ═══════════════════════════════════════════════════════════════════════
generate_instance — scaffold a brand-new Osler project
═══════════════════════════════════════════════════════════════════════ */

/// Options passed to `generate_instance`. All fields are required; the
/// frontend wizard collects them before calling this command.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceOptions {
    pub target_dir: String,
    pub site_name: String,
    pub short_name: String,
    pub tagline: String,
    pub github_repo: String,
    pub organisation: String,
    #[serde(default)]
    pub support_email: String,
    #[serde(default)]
    pub site_url: String,
    pub enabled_engines: Vec<String>,
    pub default_theme: String,
    pub default_lang: String,
    pub include_sample_content: bool,
    /// Master switch for transactional email, written as `email.enabled`.
    /// The instance wizard drives it from the provider choice
    /// (gmail → true, skip → false).
    #[serde(default = "default_email_enabled")]
    pub email_enabled: bool,
    pub cloud: Option<InstanceCloudOptions>,
}

fn default_email_enabled() -> bool {
    true
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceCloudOptions {
    pub enabled: bool,
    pub worker_url: String,
    pub worker_name: String,
    pub project_name: String,
    pub d1_name: String,
    pub r2_name: String,
    pub allowed_origin: String,
    pub turnstile_site_key: String,
}

/// Generate a new Osler instance into `target_dir`. Creates the directory
/// structure, copies core framework files, writes a starter `osler.config.json`,
/// `package.json`, and content folders. Returns a summary of what was created.
#[tauri::command]
pub async fn generate_instance(opts: InstanceOptions, app: AppHandle) -> Result<Value, String> {
    let template_root = resolve_template_root(&app);
    tauri::async_runtime::spawn_blocking(move || generate_instance_sync(opts, template_root))
        .await
        .map_err(|e| e.to_string())?
}

fn generate_instance_sync(opts: InstanceOptions, template_root: Option<PathBuf>) -> Result<Value, String> {
    let source_root = template_root.or_else(|| resolve_template_root_from_source()).ok_or_else(|| {
        "Could not locate the bundled Osler instance template. Reinstall the Osler Instance Manager or run it from an Osler source checkout during development.".to_string()
    })?;
    let target = PathBuf::from(&opts.target_dir);

    // Validate the target directory.
    if target.exists() {
        if target.is_dir() {
            let mut entries = fs::read_dir(&target).map_err(|e| e.to_string())?;
            if entries.next().is_some() {
                return Err(format!(
                    "Target directory is not empty: {}",
                    target.display()
                ));
            }
        } else {
            return Err(format!(
                "Target path is not a directory: {}",
                target.display()
            ));
        }
    } else {
        fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    }

    let mut created_files: Vec<String> = Vec::new();
    let mut created_dirs: Vec<String> = Vec::new();

    let cloud_enabled = opts.cloud.as_ref().is_some_and(|cloud| cloud.enabled);

    // ── 1. Copy the complete runnable framework template ──────────────
    // `public/` is required for PWA assets, fonts, and static metadata.
    // `functions/` holds the Pages RSC-rewrite Function — without it a
    // Pages-deployed instance serves 404s on client prefetch payloads. The
    // instance-specific config and content tree are created below instead.
    for folder in ["src", "scripts", "cloudflare", "public", "functions"] {
        let src_folder = source_root.join(folder);
        if !src_folder.is_dir() {
            continue;
        }
        for entry in WalkDir::new(&src_folder).into_iter().filter_map(|e| e.ok()) {
            let path = entry.path();
            if path.components().any(|c| {
                is_copy_skipped_component(c.as_os_str().to_string_lossy().as_ref())
            }) {
                continue;
            }
            if entry.file_type().is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(is_copy_skipped_file)
            {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(&source_root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if is_generator_excluded(&rel_str)
                    || rel_str == "public/osler.config.json"
                    || rel_str.starts_with("public/osler-content/")
                {
                    continue;
                }
                let target_path = target.join(rel);
                if entry.file_type().is_dir() {
                    fs::create_dir_all(&target_path).map_err(|e| e.to_string())?;
                } else if entry.file_type().is_file() {
                    if let Some(parent) = target_path.parent() {
                        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    fs::copy(path, &target_path).map_err(|e| e.to_string())?;
                    created_files.push(rel_str);
                }
            }
        }
    }

    created_files.extend(copy_instance_files(&source_root, &target)?);

    if let Some(cloud) = opts.cloud.as_ref().filter(|cloud| cloud.enabled) {
        let package_path = target.join("package.json");
        let raw = fs::read_to_string(&package_path).map_err(|e| e.to_string())?;
        let mut package: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let scripts = package
            .get_mut("scripts")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "Instance template package.json has no scripts object".to_string())?;
        scripts.insert(
            "deploy:pages".into(),
            json!(format!(
                "npx wrangler pages deploy out --project-name {}",
                cloud.project_name
            )),
        );
        fs::write(
            &package_path,
            serde_json::to_string_pretty(&package).map_err(|e| e.to_string())? + "\n",
        )
        .map_err(|e| e.to_string())?;

        // The Worker package's migration scripts name the database LITERALLY
        // (`osler-cloud`). The generator renames the database in
        // wrangler.toml but left these scripts pointing at the upstream name,
        // so `npm run deploy:worker` applied migrations to a database that does
        // not exist here — or, worse, to a different instance's database in
        // the same account — and then `&&` swallowed the worker deploy.
        let worker_pkg_path = target.join("cloudflare/worker/package.json");
        if let Ok(worker_raw) = fs::read_to_string(&worker_pkg_path) {
            if let Ok(mut worker_pkg) = serde_json::from_str::<Value>(&worker_raw) {
                let d1 = &cloud.d1_name;
                let exams = exams_db_name(d1);
                if let Some(scripts) = worker_pkg.get_mut("scripts").and_then(Value::as_object_mut) {
                    for (key, from, to) in [
                        ("db:migrate", "wrangler d1 migrations apply osler-cloud", format!("wrangler d1 migrations apply {d1}")),
                        ("db:migrate:local", "wrangler d1 migrations apply osler-cloud", format!("wrangler d1 migrations apply {d1}")),
                        ("db:migrate:exams", "wrangler d1 migrations apply osler-exams", format!("wrangler d1 migrations apply {exams}")),
                        ("db:migrate:exams:local", "wrangler d1 migrations apply osler-exams", format!("wrangler d1 migrations apply {exams}")),
                    ] {
                        if let Some(cmd) = scripts.get(key).and_then(Value::as_str).map(str::to_string) {
                            scripts.insert(
                                key.into(),
                                json!(cmd.replace(from, &to)),
                            );
                        }
                    }
                }
                let _ = fs::write(
                    &worker_pkg_path,
                    serde_json::to_string_pretty(&worker_pkg).map_err(|e| e.to_string())? + "\n",
                );
            }
        }
    }

    // ── 2. Content structure ──────────────────────────────────────────
    let content_root = target.join("public/osler-content");
    {
        for sub in ["qbank", "flashcard", "osce", "library", "videos"] {
            let p = content_root.join(sub);
            fs::create_dir_all(&p).map_err(|e| e.to_string())?;
            created_dirs.push(format!("public/osler-content/{}", sub));

            let manifest = json!({
                "type": match sub {
                    "qbank" => "quiz",
                    "flashcard" => "flashcard",
                    "osce" => "osce",
                    "library" => "library",
                    "videos" => "video",
                    _ => "quiz",
                },
                "items": []
            });
            let mp = p.join("manifest.json");
            fs::write(&mp, serde_json::to_string_pretty(&manifest).unwrap())
                .map_err(|e| e.to_string())?;
            created_files.push(format!("public/osler-content/{}/manifest.json", sub));
        }
    }

    // ── 3. osler.config.json ───────────────────────────────────────────
    let mut cfg: Value = serde_json::from_str(DEFAULT_CONFIG_TEMPLATE)
        .map_err(|e| format!("Internal template parse error: {}", e))?;

    if let Some(site) = cfg.get_mut("site").and_then(|v| v.as_object_mut()) {
        site.insert("name".into(), json!(opts.site_name));
        site.insert("shortName".into(), json!(opts.short_name));
        site.insert("tagline".into(), json!(opts.tagline));
        site.insert("githubRepo".into(), json!(opts.github_repo));
        site.insert("organisation".into(), json!(opts.organisation));
        if !opts.support_email.trim().is_empty() {
            site.insert("supportEmail".into(), json!(opts.support_email.trim()));
        }
        if !opts.site_url.trim().is_empty() {
            site.insert(
                "url".into(),
                json!(opts.site_url.trim().trim_end_matches('/')),
            );
        }
    }

    if let Some(engines) = cfg.get_mut("engines").and_then(|v| v.as_object_mut()) {
        for (_id, entry) in engines.iter_mut() {
            if let Some(obj) = entry.as_object_mut() {
                obj.insert("enabled".into(), json!(false));
            }
        }
        for id in &opts.enabled_engines {
            if let Some(entry) = engines.get_mut(id).and_then(|v| v.as_object_mut()) {
                entry.insert("enabled".into(), json!(true));
            }
        }
    }

    if let Some(themes) = cfg.get_mut("themes").and_then(|v| v.as_object_mut()) {
        themes.insert("default".into(), json!(opts.default_theme));
    }

    if let Some(defaults) = cfg.get_mut("defaults").and_then(|v| v.as_object_mut()) {
        if let Some(lang) = defaults.get_mut("language").and_then(|v| v.as_object_mut()) {
            lang.insert("ui".into(), json!(opts.default_lang));
        }
    }

    if let Some(cloud) = opts.cloud.as_ref().filter(|cloud| cloud.enabled) {
        if let Some(root) = cfg.as_object_mut() {
            root.insert(
                "cloud".into(),
                json!({
                    "enabled": true,
                    "apiUrl": cloud.worker_url.trim_end_matches('/'),
                    "turnstileSiteKey": cloud.turnstile_site_key,
                    "syncQbank": true,
                    "syncFlashcards": true,
                    "syncContent": true,
                    "resources": {
                        "workerName": sanitize_worker_name(&cloud.worker_name, &opts.short_name),
                        "pagesProject": cloud.project_name,
                        "d1Name": cloud.d1_name,
                        "r2Name": cloud.r2_name,
                    },
                }),
            );
        }
    }

    if let Some(wizard) = cfg.get_mut("wizard").and_then(|v| v.as_object_mut()) {
        wizard.insert("completed".into(), json!(!cloud_enabled));
        if !cloud_enabled {
            wizard.insert("completedAt".into(), json!(chrono_now_iso()));
        }
    }

    // Email master switch — always written so the file states the choice
    // explicitly instead of relying on the schema default.
    if let Some(root) = cfg.as_object_mut() {
        root.insert("email".into(), json!({ "enabled": opts.email_enabled }));
    }

    let cfg_path = target.join("public/osler.config.json");
    if let Some(parent) = cfg_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap()).map_err(|e| e.to_string())?;
    created_files.push("public/osler.config.json".into());

    // ── 4. Optional Cloudflare Worker configuration ───────────────────
    if let Some(cloud) = opts.cloud.as_ref().filter(|cloud| cloud.enabled) {
        let worker_name = sanitize_worker_name(&cloud.worker_name, &opts.short_name);
        let worker_config = configure_worker_toml(
            CLOUDFLARE_WRANGLER,
            &worker_name,
            &cloud.d1_name,
            &cloud.r2_name,
            &cloud.allowed_origin,
        );
        let worker_toml = target.join("cloudflare/worker/wrangler.toml");
        fs::write(worker_toml, worker_config).map_err(|e| e.to_string())?;

        // Unique relay Worker name: every generated instance in the same
        // Cloudflare account deploys its own email relay, so the fixed
        // "osler-email" template name would make instances overwrite each
        // other's relay. setup.rs reads this name when wiring the binding.
        let email_toml_path = target.join("cloudflare/email-worker/wrangler.toml");
        if email_toml_path.is_file() {
            // "-email" suffix must fit Cloudflare's 63-char Worker name limit.
            let base: String = worker_name.chars().take(57).collect();
            let relay_name = format!("{base}-email").trim_end_matches('-').to_string();
            let email_toml = fs::read_to_string(&email_toml_path).map_err(|e| e.to_string())?;
            fs::write(
                &email_toml_path,
                email_toml.replacen("name = \"osler-email\"", &format!("name = \"{relay_name}\""), 1),
            )
            .map_err(|e| e.to_string())?;
            created_files.push("cloudflare/email-worker/wrangler.toml".into());
        }

        // Unique AI Worker name, for the same reason as the relay: two
        // generated instances in one Cloudflare account must not overwrite
        // each other's worker. setup.rs reads this name when it writes the
        // AI_SERVICE binding, and the -ai suffix must stay inside Cloudflare's
        // 63-character Worker name limit.
        let ai_toml_path = target.join("cloudflare/ai-worker/wrangler.toml");
        if ai_toml_path.is_file() {
            let base: String = worker_name.chars().take(58).collect();
            let ai_name = format!("{base}-ai").trim_end_matches('-').to_string();
            let ai_toml = fs::read_to_string(&ai_toml_path).map_err(|e| e.to_string())?;
            fs::write(
                &ai_toml_path,
                ai_toml.replacen("name = \"osler-ai\"", &format!("name = \"{ai_name}\""), 1),
            )
            .map_err(|e| e.to_string())?;
            created_files.push("cloudflare/ai-worker/wrangler.toml".into());
        }
    }

    // ── 5. README.md & .gitignore ───────────────────────────────────
    let readme = format!(
        "# {name}\n\n{tagline}\n\nThis instance was scaffolded by the Osler Admin instance generator.\n\nIt needs only Node.js — the `tauri-admin/` desktop tooling from upstream is maintainer-only and intentionally not included.\n\n- **GitHub repo:** {repo}\n- **Organisation:** {org}\n- **Default theme:** {theme}\n- **Default language:** {lang}\n- **Enabled engines:** {engines}\n- **Cloud accounts and sync:** {cloud}\n\n## Getting started\n\n```bash\nnpm install\nnpm run generate-manifests\nnpm run dev\n```\n\n## Cloud Deploy commands\n\n```bash\nnpm run deploy:pages   # Deploy static web app to Cloudflare Pages\nnpm run deploy:worker  # Deploy backend Worker to Cloudflare Workers\n```\n\nSee `public/osler.config.json` to customise the site name, engines, themes, and cloud mode.\n",
        name = opts.site_name,
        tagline = opts.tagline,
        repo = opts.github_repo,
        org = opts.organisation,
        theme = opts.default_theme,
        lang = opts.default_lang,
        engines = opts.enabled_engines.join(", "),
        cloud = if cloud_enabled { "enabled (Cloudflare Worker + D1 + R2)" } else { "local-only" },
    );
    let readme_path = target.join("README.md");
    fs::write(&readme_path, readme).map_err(|e| e.to_string())?;
    created_files.push("README.md".into());

    let gitignore = "# Dependencies\nnode_modules/\n\n# Build output\n.next/\nout/\ndist/\n\n# Environment\n.env\n.env.local\n.env*.local\ncloudflare/worker/.dev.vars\n\n# Backups\n.osler-backup/\n\n# Editor\n.vscode/\n.idea/\n*.swp\n.DS_Store\n\n# Logs\n*.log\nnpm-debug.log*\n";
    fs::write(target.join(".gitignore"), gitignore).map_err(|e| e.to_string())?;
    created_files.push(".gitignore".into());

    // ── 6. Optional sample content ─────────────────────────────────────
    if opts.include_sample_content {
        let sample_quiz = json!({
            "questions": [
                {
                    "id": "q1",
                    "question": format!("Welcome to {}! What is the body's largest organ?", opts.site_name),
                    "options": ["Liver", "Skin", "Brain", "Heart", "Lung"],
                    "correct": 1,
                    "explanation": "The skin is the body's largest organ by surface area and weight.",
                    "tags": ["anatomy", "intro"],
                    "difficulty": 1
                }
            ]
        });
        let qpath = content_root.join("qbank/welcome/questions.json");
        if let Some(parent) = qpath.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&qpath, serde_json::to_string_pretty(&sample_quiz).unwrap())
            .map_err(|e| e.to_string())?;
        created_files.push("public/osler-content/qbank/welcome/questions.json".into());

        let qbank_manifest = json!({
            "type": "quiz",
            "items": [
                {
                    "uid": "welcome",
                    "title": "Welcome",
                    "type": "quiz",
                    "path": "qbank/welcome/",
                    "files": ["questions.json"],
                    "items": []
                }
            ]
        });
        let qm_path = content_root.join("qbank/manifest.json");
        fs::write(
            &qm_path,
            serde_json::to_string_pretty(&qbank_manifest).unwrap(),
        )
        .map_err(|e| e.to_string())?;
    }

    Ok(json!({
        "created": true,
        "targetDir": target.to_string_lossy(),
        "files": created_files,
        "dirs": created_dirs,
        "config": cfg,
    }))
}

fn configure_worker_toml(
    template: &str,
    worker_name: &str,
    d1_name: &str,
    r2_name: &str,
    origin: &str,
) -> String {
    let origin = origin.trim_end_matches('/').replace('"', "");
    let origin = if origin.is_empty() {
        "http://localhost:3000".to_string()
    } else {
        origin
    };
    let mut configured_r2 = false;

    // The template carries TWO D1 bindings: the core database (first
    // `database_name`) and the EXAMS binding that follows it. Exams get a
    // per-instance name derived from the core one — instances generated into
    // a shared Cloudflare account would otherwise share one `osler-exams`
    // database and leak attempts, folders and grades across each other.
    let exams_name = exams_db_name(d1_name);

    let mut database_seen = 0usize;
    template
        .lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("name = ") {
                format!("name = \"{worker_name}\"")
            } else if trimmed.starts_with("database_name = ") {
                database_seen += 1;
                if database_seen == 1 {
                    format!("database_name = \"{d1_name}\"")
                } else {
                    format!("database_name = \"{exams_name}\"")
                }
            } else if trimmed.starts_with("bucket_name = ") && !configured_r2 {
                configured_r2 = true;
                format!("bucket_name = \"{r2_name}\"")
            } else if trimmed.starts_with("ALLOWED_ORIGIN = ") {
                format!("ALLOWED_ORIGIN = \"{origin}\"")
            } else if trimmed.starts_with("# APP_ORIGIN = ") {
                format!("APP_ORIGIN = \"{origin}\"")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

/// Exams DB name derived from an instance's core D1 name — D1 names allow
/// alphanumeric + dashes; "-exams" must fit Cloudflare's 63-char limit.
/// Also used by setup.rs when injecting the binding into an older instance.
pub fn exams_db_name(d1_name: &str) -> String {
    let base: String = d1_name
        .chars()
        .take(57)
        .collect::<String>()
        .trim_end_matches('-')
        .to_string();
    format!("{base}-exams")
}

fn sanitize_worker_name(value: &str, fallback: &str) -> String {
    let candidate: String = value
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let candidate = candidate.trim_matches('-');
    if candidate.is_empty() {
        format!("{}-cloud", fallback.to_ascii_lowercase().replace(' ', "-"))
    } else {
        candidate.chars().take(63).collect()
    }
}

/// Current time as an ISO-8601 UTC instant, matching what the web wizard
/// writes (`new Date().toISOString()`). The old `<epoch:…>` sentinel printed
/// raw in the Config Editor and produced Invalid Date in any JS consumer.
fn chrono_now_iso() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        month,
        day,
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60,
        now.subsec_millis(),
    )
}

#[cfg(test)]
mod tests {
    use super::{
        configure_worker_toml, copy_instance_files, exams_db_name, generate_instance_sync,
        is_generator_excluded, InstanceCloudOptions, InstanceOptions, INSTANCE_WORKFLOWS,
    };
    use std::path::PathBuf;

    #[test]
    fn generated_worker_config_keeps_canonical_bindings() {
        let toml = configure_worker_toml(
            "name = \"osler-cloud\"\nmain = \"src/index.ts\"\n[[d1_databases]]\ndatabase_name = \"osler-cloud\"\ndatabase_id = \"REPLACE_WITH_D1_DATABASE_ID\"\n\n# ── Dedicated exams database (REQUIRED for exam mode) ──\n[[d1_databases]]\nbinding = \"EXAMS_DB\"\ndatabase_name = \"osler-exams\"\ndatabase_id = \"REPLACE_WITH_EXAMS_D1_DATABASE_ID\"\nmigrations_dir = \"migrations-exams\"\n\n# [[d1_databases]]\n# binding = \"DB_SYNC_1\"\n# database_name = \"osler-sync-1\"\n# database_id = \"REPLACE_WITH_SYNC_1_D1_ID\"\n\n[[r2_buckets]]\nbinding = \"CONTENT\"\nbucket_name = \"osler-content\"\n[durable_objects]\nbindings = []\n[vars]\nALLOWED_ORIGIN = \"http://localhost:3000\"\n# APP_ORIGIN = \"https://your-app.pages.dev\"\n",
            "school-cloud",
            "school-db",
            "school-content",
            "https://school.pages.dev",
        );
        assert!(toml.contains("name = \"school-cloud\""));
        assert!(toml.contains("main = \"src/index.ts\""));
        assert!(toml.contains("database_name = \"school-db\""));
        // The exams binding follows the core one and gets its own per-instance
        // database; commented shard blocks are left untouched.
        assert!(toml.contains("database_name = \"school-db-exams\""));
        assert!(toml.contains("# database_name = \"osler-sync-1\""));
        assert!(toml.contains("binding = \"EXAMS_DB\""));
        assert!(toml.contains("migrations_dir = \"migrations-exams\""));
        assert!(toml.contains("binding = \"CONTENT\""));
        assert!(toml.contains("bucket_name = \"school-content\""));
        assert!(toml.contains("[durable_objects]"));
        assert!(toml.contains("APP_ORIGIN = \"https://school.pages.dev\""));
    }

    #[test]
    fn exams_db_name_fits_cloudflares_name_limit() {
        assert_eq!(exams_db_name("school-db"), "school-db-exams");
        let long = format!("{}-tail", "a".repeat(70));
        let derived = exams_db_name(&long);
        assert!(derived.chars().count() <= 63);
        assert!(!derived.trim_end_matches('-').ends_with("--"));
        assert!(derived.ends_with("-exams"));
    }

    #[test]
    fn a_generated_instance_carries_the_workflows_the_app_dispatches() {
        use std::fs;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("osler-instance-copy-{stamp}"));
        let source = base.join("source");
        let target = base.join("target");
        fs::create_dir_all(source.join(".github/workflows")).unwrap();
        fs::create_dir_all(&target).unwrap();
        for rel in INSTANCE_WORKFLOWS {
            fs::write(source.join(rel), "name: x\n").unwrap();
        }
        fs::write(source.join("package.json"), "{}").unwrap();

        let copied = copy_instance_files(&source, &target).unwrap();

        // The folder a fresh target does not have yet is created for them.
        for rel in INSTANCE_WORKFLOWS {
            assert!(target.join(rel).is_file(), "{rel} did not reach the instance");
            assert!(copied.contains(&rel.to_string()), "{rel} was not reported as created");
        }
        assert!(target.join("package.json").is_file());
        // A source checkout without an optional root file is not an error.
        assert!(!copied.contains(&"tsconfig.json".to_string()));
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn the_workflow_list_is_three_workflow_files() {
        assert_eq!(INSTANCE_WORKFLOWS.len(), 3);
        for rel in INSTANCE_WORKFLOWS {
            assert!(rel.starts_with(".github/workflows/"), "{rel}");
            assert!(rel.ends_with(".yml"), "{rel}");
        }
    }

    #[test]
    fn tauri_admin_never_lands_in_instances() {
        for p in [
            "tauri-admin",
            "tauri-admin/src/main.rs",
            "tauri-admin/src/config.rs",
            "tauri-admin/frontend/views/instance.js",
            "tauri-admin/Cargo.toml",
            "tauri-admin/Cargo.lock",
            "tauri-admin/target/debug/osler-admin",
            "tauri-admin\\.gen\\schemas\\x.json",
        ] {
            assert!(is_generator_excluded(p), "should exclude: {}", p);
        }
    }

    #[test]
    fn instance_paths_still_pass_through() {
        for p in [
            "src/app/page.tsx",
            "src/lib/osler/config.ts",
            "scripts/generate-content-manifests.js",
            "cloudflare/worker/src/index.ts",
            "cloudflare/worker/migrations/0001_schema.sql",
            "package.json",
            "public/osler.config.json",
            "functions/[[path]].js",
            ".env.example",
            // Prefix lookalike — a different top-level dir, must pass.
            "tauri-admin-notes/todo.md",
        ] {
            assert!(!is_generator_excluded(p), "should pass: {}", p);
        }
    }

    #[test]
    fn nested_build_output_and_secrets_stay_out() {
        use super::{is_copy_skipped_component, is_copy_skipped_file};
        for p in ["node_modules", ".wrangler", "target", "dist"] {
            assert!(is_copy_skipped_component(p), "should skip: {}", p);
        }
        for p in ["src", "migrations", "functions", "images"] {
            assert!(!is_copy_skipped_component(p), "should pass: {}", p);
        }
        assert!(is_copy_skipped_file(".dev.vars"));
        for p in [".dev.vars.example", ".env.example", "wrangler.toml", "package.json"] {
            assert!(!is_copy_skipped_file(p), "should pass: {}", p);
        }
    }

    #[test]
    fn caches_and_sidecars_stay_out() {
        for p in [
            ".git/HEAD",
            "node_modules/next/dist/x.js",
            "target/debug/app",
            ".next/static/x.js",
            "out/index.html",
            "dist/bundle.js",
            ".wrangler/state/x.json",
            ".osler-backup/backup-1/src/y.ts",
            ".osler-admin/deploy.json",
        ] {
            assert!(is_generator_excluded(p), "should exclude: {}", p);
        }
    }

    #[test]
    fn generator_creates_a_runnable_local_instance() {
        let source_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("tauri-admin should live below the framework root")
            .to_path_buf();
        let target = std::env::temp_dir().join(format!(
            "osler-admin-generator-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system clock should be after epoch")
                .as_nanos()
        ));
        let result = generate_instance_sync(
            InstanceOptions {
                target_dir: target.to_string_lossy().into_owned(),
                site_name: "Test School".into(),
                short_name: "Test School".into(),
                tagline: "A test instance".into(),
                github_repo: "https://github.com/example/osler".into(),
                organisation: "Test Organisation".into(),
                support_email: String::new(),
                site_url: String::new(),
                enabled_engines: vec!["quiz".into()],
                default_theme: "dark".into(),
                default_lang: "en".into(),
                include_sample_content: true,
                email_enabled: true,
                cloud: None,
            },
            Some(source_root),
        )
        .expect("generator should create a local instance");

        assert!(result["files"].as_array().is_some_and(|files| !files.is_empty()));
        assert!(target.join("package.json").is_file());
        assert!(target.join(".nvmrc").is_file());
        assert!(target.join("src/app/not-found.tsx").is_file());
        assert!(target.join("cloudflare/worker/src/index.ts").is_file());
        assert!(target.join("public/osler.config.json").is_file());
        assert!(target
            .join("public/osler-content/qbank/welcome/questions.json")
            .is_file());
        assert!(!target.join("tauri-admin").exists());
        assert!(!target.join("node_modules").exists());

        std::fs::remove_dir_all(target).expect("test instance should be removable");

        let cloud_target = std::env::temp_dir().join(format!(
            "osler-admin-cloud-generator-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system clock should be after epoch")
                .as_nanos()
        ));
        generate_instance_sync(
            InstanceOptions {
                target_dir: cloud_target.to_string_lossy().into_owned(),
                site_name: "Cloud School".into(),
                short_name: "Cloud School".into(),
                tagline: "A cloud test instance".into(),
                github_repo: "https://github.com/example/osler".into(),
                organisation: "Cloud Organisation".into(),
                support_email: String::new(),
                site_url: String::new(),
                enabled_engines: vec!["quiz".into(), "library".into()],
                default_theme: "light".into(),
                default_lang: "en".into(),
                include_sample_content: false,
                email_enabled: true,
                cloud: Some(InstanceCloudOptions {
                    enabled: true,
                    worker_url: String::new(),
                    worker_name: "cloud-school-worker".into(),
                    project_name: "cloud-school".into(),
                    d1_name: "cloud-school-db".into(),
                    r2_name: "cloud-school-content".into(),
                    allowed_origin: "https://cloud-school.pages.dev".into(),
                    turnstile_site_key: String::new(),
                }),
            },
            Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()),
        )
        .expect("generator should create a cloud instance");
        let cloud_package = std::fs::read_to_string(cloud_target.join("package.json"))
            .expect("cloud package should exist");
        let cloud_worker = std::fs::read_to_string(
            cloud_target.join("cloudflare/worker/wrangler.toml"),
        )
        .expect("cloud worker config should exist");
        let cloud_email = std::fs::read_to_string(
            cloud_target.join("cloudflare/email-worker/wrangler.toml"),
        )
        .expect("cloud email config should exist");
        let cloud_ai = std::fs::read_to_string(
            cloud_target.join("cloudflare/ai-worker/wrangler.toml"),
        )
        .expect("cloud AI worker config should exist");
        let cloud_config = std::fs::read_to_string(cloud_target.join("public/osler.config.json"))
            .expect("cloud Osler config should exist");
        assert!(cloud_package.contains("cloud-school"));
        assert!(cloud_worker.contains("cloud-school-worker"));
        assert!(cloud_worker.contains("cloud-school-db"));
        assert!(cloud_worker.contains("cloud-school-content"));
        assert!(cloud_email.contains("cloud-school-worker-email"));
        assert!(cloud_ai.contains("cloud-school-worker-ai"));
        assert!(cloud_config.contains("\"enabled\": true"));
        assert!(!cloud_target.join("public/osler-content/qbank/welcome").exists());
        std::fs::remove_dir_all(cloud_target).expect("cloud test instance should be removable");
    }
}
