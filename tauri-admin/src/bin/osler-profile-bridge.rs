//! Windows-only, short-lived local preference export for the staged installer.
//! Only the dedicated transition harness should call it. No network access,
//! shell, generic file reads from JS, output to stdout, or access to live state.

#[cfg(windows)]
mod windows {
    use std::{
        env, fs,
        io::Write,
        path::{Path, PathBuf},
        time::Duration,
    };
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    struct Destination(PathBuf);

    fn note(stage: &Path, line: &str) {
        let _ = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(stage.join("bridge-status.txt"))
            .and_then(|mut file| {
                writeln!(file, "{line}").and_then(|_| file.sync_all())
            });
    }

    #[tauri::command]
    fn profile_read(
        app: tauri::AppHandle,
        destination: tauri::State<'_, Destination>,
        json: String,
    ) -> Result<(), &'static str> {
        osler_core::profile_bridge::TauriProfile::parse(json.as_bytes())?;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&destination.0)
            .map_err(|_| "Could not stage the profile export.")?;
        file.write_all(json.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "Could not complete the profile export.")?;
        app.exit(0);
        Ok(())
    }

    #[tauri::command]
    fn profile_failed(app: tauri::AppHandle) {
        app.exit(4);
    }

    pub fn run() -> i32 {
        // Arguments come from the parent transaction. Storage is a private
        // copy under a unique stage; never let WebView acquire the old profile.
        let args: Vec<_> = env::args_os().skip(1).map(PathBuf::from).collect();
        let [stage] = args.as_slice() else {
            return 2;
        };
        let Ok(stage) = stage.canonicalize() else {
            return 2;
        };
        note(&stage, "started");
        let copy = stage.join("webview-copy");
        let destination = stage.join("legacy-ui.json");
        let Ok(meta) = fs::symlink_metadata(&copy) else {
            return 2;
        };
        use std::os::windows::fs::MetadataExt;
        if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 || destination.exists() {
            return 2;
        }
        // Hard stop if the expected local IPC never succeeds. A cold browser
        // start on a fresh machine measured longer than 25 seconds, which failed
        // the update for no reason the owner could act on.
        let timeout_stage = stage.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(60));
            note(&timeout_stage, "timeout: no call from the page");
            std::process::exit(5);
        });
        let status_dir = stage.clone();
        let run = tauri::Builder::default()
            .manage(Destination(destination))
            .invoke_handler(tauri::generate_handler![profile_read, profile_failed])
            .setup(move |app| {
                WebviewWindowBuilder::new(
                    app,
                    "profile-bridge",
                    WebviewUrl::App("index.html".into()),
                )
                .visible(false)
                .data_directory(copy.clone())
                .on_navigation(|url| {
                    url.scheme() == "http"
                        && url.host_str() == Some("tauri.localhost")
                        && url.port().is_none()
                })
                .build()?;
                note(&status_dir, "window built");
                Ok(())
            })
            .run(tauri::generate_context!("tauri.profile-bridge.conf.json"));
        if run.is_err() {
            3
        } else {
            0
        }
    }
}

fn main() {
    #[cfg(windows)]
    std::process::exit(windows::run());
    #[cfg(not(windows))]
    std::process::exit(2);
}
