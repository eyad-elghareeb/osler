//! Installer-side controller. It deliberately refuses unsupported existing
//! installations rather than installing another copy beside them.

#[cfg(windows)]
mod windows {
    use osler_core::{
        desktop_transition::{self, Outcome, Roots},
        profile_bridge::TauriProfile,
    };
    use sha2::{Digest, Sha256};
    use std::{
        collections::BTreeSet,
        env, fs,
        io::Read,
        os::windows::{
            ffi::{OsStrExt, OsStringExt},
            fs::MetadataExt,
            process::CommandExt,
        },
        path::{Path, PathBuf},
        process::{Child, Command, Stdio},
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, FILETIME, HWND,
            INVALID_HANDLE_VALUE, LPARAM,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            Registry::{
                RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6432KEY,
                RRF_SUBKEY_WOW6464KEY,
            },
            Threading::{
                CreateMutexW, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
                TerminateProcess, CREATE_NO_WINDOW, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_TERMINATE,
            },
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindowThreadProcessId, IsWindowVisible, PostMessageW, WM_CLOSE,
        },
    };

    const LEGACY_GUI: &str = "osler-admin.exe";
    const OLD_SHA: &str = "013ee389b7c6f91f8ca48c0a611f9dbd0369fb0abc100f8dd043ff810917d639";
    const UNINSTALL: &str =
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Osler Instance Manager";
    const APP_ID: &str = "com.osler.admin";

    struct Handle(windows_sys::Win32::Foundation::HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain([0]).collect()
    }
    fn last_error() -> String {
        std::io::Error::last_os_error().to_string()
    }

    fn mutex() -> Result<Handle, String> {
        let name = wide(r"Local\OslerInstanceManagerNativeTransition");
        let h = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        let status = unsafe { GetLastError() };
        if h.is_null() {
            return Err("The installer could not coordinate the transition.".into());
        }
        let handle = Handle(h);
        if status == ERROR_ALREADY_EXISTS {
            return Err("Another transition installer is already running.".into());
        }
        Ok(handle)
    }

    fn reg(view: u32, name: &str) -> Result<Option<std::ffi::OsString>, String> {
        let key = wide(UNINSTALL);
        let field = wide(name);
        let mut data = vec![0u16; 32768];
        let mut len = (data.len() * 2) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                field.as_ptr(),
                RRF_RT_REG_SZ | view,
                std::ptr::null_mut(),
                data.as_mut_ptr().cast(),
                &mut len,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != 0 || len < 2 || len % 2 != 0 || len as usize / 2 > data.len() {
            return Err("Windows install registration could not be read.".into());
        }
        let value = &data[..len as usize / 2 - 1];
        if value.contains(&0) {
            return Err("Windows install registration is invalid.".into());
        }
        Ok(Some(std::ffi::OsString::from_wide(value)))
    }

    fn registered_install() -> Result<PathBuf, String> {
        let mut locations = BTreeSet::new();
        for view in [RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY] {
            let Some(location) = reg(view, "InstallLocation")? else {
                continue;
            };
            let version = reg(view, "DisplayVersion")?;
            let program = reg(view, "MainBinaryName")?;
            if version.as_deref() != Some(std::ffi::OsStr::new("0.5.0"))
                || program.as_deref() != Some(std::ffi::OsStr::new(LEGACY_GUI))
            {
                return Err("This bridge only supports the previously released v0.5.0 per-user Windows setup.".into());
            }
            // The Tauri NSIS template stores InstallLocation surrounded by quotes.
            let text = location
                .to_str()
                .ok_or("The registered install path is not valid Unicode.")?;
            let unquoted = text
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .unwrap_or(text);
            let path = PathBuf::from(unquoted);
            if !path.is_absolute() || unquoted.contains('"') {
                return Err("The registered install path is invalid.".into());
            }
            directory(&path)?;
            locations.insert(path.canonicalize().map_err(|e| e.to_string())?);
        }
        if locations.len() != 1 {
            return Err("Could not identify exactly one supported installed v0.5.0. No installation was changed.".into());
        }
        locations
            .pop_first()
            .ok_or_else(|| "No registered install.".into())
    }

    fn directory(path: &Path) -> Result<(), String> {
        let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 {
            return Err("A required directory is linked or unreadable.".into());
        }
        Ok(())
    }

    fn digest(path: &Path) -> Result<[u8; 32], String> {
        let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.file_attributes() & 0x400 != 0 {
            return Err("A required installer file is linked or unreadable.".into());
        }
        let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
        let mut hash = Sha256::new();
        let mut buf = [0; 64 * 1024];
        loop {
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        Ok(hash.finalize().into())
    }

    fn expected(text: &str) -> Result<[u8; 32], String> {
        if text.len() != 64 || !text.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("This installer lacks valid package identities.".into());
        }
        let mut hash = [0u8; 32];
        for (i, byte) in hash.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).map_err(|e| e.to_string())?;
        }
        Ok(hash)
    }

    fn same_exe(pid: u32, canonical: &Path) -> bool {
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            return false;
        }
        let process = Handle(raw);
        let mut data = vec![0u16; 32768];
        let mut len = data.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(process.0, 0, data.as_mut_ptr(), &mut len) };
        if ok == 0 || len as usize > data.len() {
            return false;
        }
        let path = PathBuf::from(std::ffi::OsString::from_wide(&data[..len as usize]));
        path.canonicalize().is_ok_and(|actual| actual == canonical)
    }

    fn pids(canonical: &Path) -> Result<BTreeSet<u32>, String> {
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE {
            return Err(last_error());
        }
        let snap = Handle(raw);
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ids = BTreeSet::new();
        let mut state = unsafe { Process32FirstW(snap.0, &mut entry) };
        while state != 0 {
            if same_exe(entry.th32ProcessID, canonical) {
                ids.insert(entry.th32ProcessID);
            }
            state = unsafe { Process32NextW(snap.0, &mut entry) };
        }
        Ok(ids)
    }

    struct CloseState {
        ids: BTreeSet<u32>,
        windowed: bool,
    }

    unsafe extern "system" fn close_window(window: HWND, state: LPARAM) -> i32 {
        let state = unsafe { &mut *(state as *mut CloseState) };
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(window, &mut pid);
        }
        // Only the window the owner actually sees. Posting WM_CLOSE at every
        // top-level window of the process also hits the browser's hidden helper
        // windows, and the old app then keeps running with no window at all.
        if state.ids.contains(&pid) && unsafe { IsWindowVisible(window) } != 0 {
            state.windowed = true;
            unsafe {
                PostMessageW(window, WM_CLOSE, 0, 0);
            }
        }
        1
    }

    unsafe extern "system" fn inspect_window(window: HWND, state: LPARAM) -> i32 {
        let state = unsafe { &mut *(state as *mut CloseState) };
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(window, &mut pid);
        }
        if state.ids.contains(&pid) && unsafe { IsWindowVisible(window) } != 0 {
            state.windowed = true;
        }
        1
    }

    fn windowed(ids: &BTreeSet<u32>) -> bool {
        let mut state = CloseState {
            ids: ids.clone(),
            windowed: false,
        };
        unsafe {
            EnumWindows(
                Some(inspect_window),
                (&mut state as *mut CloseState) as LPARAM,
            );
        }
        state.windowed
    }

    fn image_name(entry: &PROCESSENTRY32W) -> String {
        let mut name = String::new();
        for unit in entry.szExeFile.iter() {
            if *unit == 0 {
                break;
            }
            name.push(char::from_u32(*unit as u32).unwrap_or('\u{fffd}'));
        }
        name
    }

    /// Descendants of the given ids that could be doing work. Shells and the
    /// browser's own helpers are not work: they are what the app leaves lying
    /// around, and counting them refused every update. What is left is checked
    /// for actual progress before it counts.
    fn candidates(ids: &BTreeSet<u32>) -> Result<Vec<u32>, String> {
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE {
            return Err(last_error());
        }
        let snap = Handle(raw);
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut tree: Vec<(u32, u32, String)> = Vec::new();
        let mut state = unsafe { Process32FirstW(snap.0, &mut entry) };
        while state != 0 {
            tree.push((
                entry.th32ProcessID,
                entry.th32ParentProcessID,
                image_name(&entry),
            ));
            state = unsafe { Process32NextW(snap.0, &mut entry) };
        }
        let mut frontier: Vec<u32> = ids.iter().copied().collect();
        let mut seen: BTreeSet<u32> = ids.clone();
        let mut found = Vec::new();
        while let Some(parent) = frontier.pop() {
            for (pid, ppid, name) in &tree {
                if *ppid != parent || seen.contains(pid) {
                    continue;
                }
                seen.insert(*pid);
                frontier.push(*pid);
                let helper = name.eq_ignore_ascii_case("msedgewebview2.exe")
                    || name.eq_ignore_ascii_case("cmd.exe")
                    || name.eq_ignore_ascii_case("conhost.exe")
                    || name.eq_ignore_ascii_case("OpenConsole.exe")
                    || name.eq_ignore_ascii_case("WerFault.exe");
                if !helper {
                    found.push(*pid);
                }
            }
        }
        Ok(found)
    }

    fn cpu_ms(pid: u32) -> Option<u64> {
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            return None;
        }
        let process = Handle(raw);
        let mut creation = unsafe { std::mem::zeroed() };
        let mut exit = unsafe { std::mem::zeroed() };
        let mut kernel: FILETIME = unsafe { std::mem::zeroed() };
        let mut user: FILETIME = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            GetProcessTimes(
                process.0,
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        };
        if ok == 0 {
            return None;
        }
        let ms = |time: FILETIME| {
            (((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64) / 10_000
        };
        Some(ms(kernel) + ms(user))
    }

    /// True when something under the app is getting on with work. The old app
    /// leaves its own startup checks behind, and those sit at zero CPU waiting on
    /// the network; a deploy, patch or build keeps using the processor. A
    /// quarter second of processor time over five seconds is the line.
    fn working(ids: &BTreeSet<u32>) -> Result<bool, String> {
        let candidates = candidates(ids)?;
        if candidates.is_empty() {
            return Ok(false);
        }
        let before: Vec<Option<u64>> = candidates.iter().map(|pid| cpu_ms(*pid)).collect();
        std::thread::sleep(Duration::from_secs(5));
        for (pid, was) in candidates.iter().zip(before) {
            if let (Some(was), Some(now)) = (was, cpu_ms(*pid)) {
                if now.saturating_sub(was) > 250 {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    fn terminate(pid: u32) {
        let raw = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if raw.is_null() {
            return;
        }
        let process = Handle(raw);
        unsafe {
            TerminateProcess(process.0, 1);
        }
    }

    /// Closes the old app the way the owner does: one WM_CLOSE at the window he
    /// sees. A cold first launch measured 33 seconds to finish shutting down, so
    /// the wait is generous. If the window is gone but the process lingers, it
    /// has already finished with the screen; it is stopped only when it has no
    /// child process of its own, because a job it started must not be orphaned
    /// by an update.
    fn close_old(canonical: &Path) -> Result<bool, String> {
        let ids = pids(canonical)?;
        if ids.is_empty() {
            return Ok(false);
        }
        let mut state = CloseState {
            ids: ids.clone(),
            windowed: false,
        };
        unsafe {
            EnumWindows(
                Some(close_window),
                (&mut state as *mut CloseState) as LPARAM,
            );
        }
        let until = Instant::now() + Duration::from_secs(60);
        while Instant::now() < until {
            if pids(canonical)?.is_empty() {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let remaining = pids(canonical)?;
        if remaining.is_empty() {
            return Ok(true);
        }
        if windowed(&remaining) {
            return Err("The current app is still open. No installation was changed.".into());
        }
        if working(&remaining)? {
            return Err(
                "A job started from the app is still running. Reopen Osler Instance Manager from its shortcut, and run the update again once that job has finished."
                    .into(),
            );
        }
        for pid in &remaining {
            terminate(*pid);
        }
        let until = Instant::now() + Duration::from_secs(15);
        while Instant::now() < until {
            if pids(canonical)?.is_empty() {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Err("The current app did not close. No installation was changed.".into())
    }

    /// The message the owner sees in the installer box is short by design; this
    /// keeps the full reason next to his settings so a failed update can be
    /// explained without guessing. Cleared by the next update that works.
    fn record_error(config: &Path, result: &Result<(), String>) {
        let file = config.join("last-transition-error.txt");
        match result {
            Ok(()) => {
                let _ = fs::remove_file(&file);
            }
            Err(error) => {
                let _ = fs::write(&file, format!("{error}\n"));
            }
        }
    }

    /// The saved preferences, read straight from the copy of the old Local
    /// Storage database: no window, no browser, nothing to wait for.
    fn read_saved_preferences(
        stage: &Path,
    ) -> Result<osler_core::profile_bridge::TauriProfile, osler_core::local_storage::ReadError> {
        let dir = stage
            .join("webview-copy")
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        let preferences = osler_core::local_storage::read_preferences(&dir)?;
        let mut profile = serde_json::Map::new();
        profile.insert("format".into(), "osler-tauri-profile".into());
        profile.insert("version".into(), 1.into());
        for (key, field) in [
            ("osler-admin-lang", "lang"),
            ("osler-admin-theme", "theme"),
            ("osler-admin-project-root", "projectRoot"),
            ("osler-admin-console-base", "adminConsoleBase"),
            ("osler-actions-repo", "actionsRepo"),
            ("osler-actions-ref", "actionsRef"),
            ("osler-actions-instance", "actionsInstance"),
            ("osler-admin-migrate-repo", "migrateRepo"),
            ("osler-admin-migrate-ref", "migrateRef"),
        ] {
            if let Some(value) = preferences.get(key) {
                profile.insert(field.into(), value.clone().into());
            }
        }
        let json = serde_json::Value::Object(profile).to_string();
        osler_core::profile_bridge::TauriProfile::parse(json.as_bytes())
            .map_err(|why| osler_core::local_storage::ReadError::Unreadable(why.to_string()))
    }

    /// The fallback for an installation with no Local Storage database to read:
    /// the small window that reads the same preferences through the browser.
    fn read_preferences_with_the_window(
        stage: &Path,
        bridge: &Path,
        config: &Path,
        roots: &osler_core::desktop_transition::Roots,
    ) -> Result<Option<osler_core::desktop_transition::SettingsStage>, String> {
        // The bridge runs without a window, so its own words are the only way to
        // tell a slow start from a broken one.
        let log = config.join("profile-bridge.log");
        let out = fs::File::create(&log).map_err(|e| e.to_string())?;
        let err = out.try_clone().map_err(|e| e.to_string())?;
        let mut child = Command::new(bridge)
            .arg(stage)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err))
            .spawn()
            .map_err(|e| e.to_string())?;
        if let Err(error) = wait(&mut child, Duration::from_secs(75)) {
            let said = fs::read_to_string(&log).unwrap_or_default();
            let said = said.trim();
            return Err(if said.is_empty() {
                error
            } else {
                format!("{error} {said}")
            });
        }
        let exported = fs::read(stage.join("legacy-ui.json"))
            .map_err(|_| "No valid profile export was produced.")?;
        let profile = TauriProfile::parse(&exported)?;
        desktop_transition::stage_profile(roots, &profile)
    }

    fn wait(child: &mut Child, time: Duration) -> Result<(), String> {
        let deadline = Instant::now() + time;
        while Instant::now() < deadline {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                return if status.success() {
                    Ok(())
                } else {
                    Err(format!(
                        "A transition check stopped with exit {}.",
                        status.code().unwrap_or(-1)
                    ))
                };
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        child.kill().map_err(|e| e.to_string())?;
        child.wait().map_err(|e| e.to_string())?;
        Err("The transition check timed out.".into())
    }

    fn copy_storage(local: &Path, stage: &Path) -> Result<bool, String> {
        let source_dir = local.join(APP_ID);
        if !source_dir.exists() {
            return Ok(false);
        }
        let mut source = source_dir;
        let mut dest = stage.join("webview-copy");
        directory(&source)?;
        fs::create_dir(&dest).map_err(|e| e.to_string())?;
        for part in ["EBWebView", "Default", "Local Storage", "leveldb"] {
            source = source.join(part);
            dest = dest.join(part);
            // No fallback to a new empty profile if this installation has an
            // unrecognized WebView storage layout.
            directory(&source)?;
            fs::create_dir(&dest).map_err(|e| e.to_string())?;
        }
        if !source.join("CURRENT").is_file() {
            return Err("The old WebView profile could not be validated.".into());
        }
        let mut total = 0u64;
        for entry in fs::read_dir(&source).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let meta = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.file_attributes() & 0x400 != 0 {
                return Err("The old WebView storage contains an unsupported path.".into());
            }
            total = total
                .checked_add(meta.len())
                .ok_or("The old profile is too large.")?;
            if total > 128 * 1024 * 1024 {
                return Err("The old profile is too large for automatic transfer.".into());
            }
            let target = dest.join(entry.file_name());
            if target.exists() {
                return Err("Duplicate WebView profile path.".into());
            }
            fs::copy(entry.path(), target).map_err(|e| e.to_string())?;
        }
        Ok(true)
    }

    fn probe(
        exe: &Path,
        scratch: &Path,
        expected_version: &str,
        log: &Path,
    ) -> Result<(), String> {
        let ready = scratch.join("native-probe.ready");
        if ready.exists() {
            return Err("The candidate probe marker already exists.".into());
        }
        // The window it starts says nothing by itself; keep what it prints.
        let out = fs::File::create(log).map_err(|e| e.to_string())?;
        let err = out.try_clone().map_err(|e| e.to_string())?;
        let mut child = Command::new(exe)
            .arg("--transition-probe")
            .arg(scratch)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err))
            .spawn()
            .map_err(|e| e.to_string())?;
        if let Err(error) = wait(&mut child, Duration::from_secs(35)) {
            let said = fs::read_to_string(log).unwrap_or_default();
            let said = said.trim();
            return Err(if said.is_empty() {
                error
            } else {
                format!("{error} {said}")
            });
        }
        let actual = fs::read_to_string(&ready)
            .map_err(|_| "The native window did not report a successful launch.")?;
        if actual.trim() != format!("native-ready:{expected_version}") {
            return Err("The window did not report the candidate version.".into());
        }
        fs::remove_file(&ready).map_err(|e| e.to_string())
    }

    pub fn run() -> Result<(), String> {
        let _mutex = mutex()?;
        let stage = env::current_exe()
            .map_err(|e| e.to_string())?
            .parent()
            .ok_or("The packaged transition stage is missing.")?
            .to_owned();
        directory(&stage)?;
        let candidate = stage.join("candidate.exe");
        let bridge = stage.join("osler-profile-bridge.exe");
        let old_hash = expected(OLD_SHA)?;
        let new_hash = expected(
            option_env!("OSLER_TRANSITION_GUI_SHA256")
                .ok_or("The transition package has no candidate digest.")?,
        )?;
        let bridge_hash = expected(
            option_env!("OSLER_TRANSITION_BRIDGE_SHA256")
                .ok_or("The transition package has no profile reader digest.")?,
        )?;
        let version = option_env!("OSLER_TRANSITION_VERSION")
            .ok_or("The transition package has no version.")?;
        if digest(&candidate)? != new_hash || digest(&bridge)? != bridge_hash {
            return Err("The transition package is incomplete or corrupt.".into());
        }
        let install = registered_install()?;
        let registered_exe = install.join(LEGACY_GUI);
        if digest(&registered_exe)? != old_hash {
            return Err("The installed app does not match the supported v0.5.0 setup.".into());
        }
        let old = registered_exe.canonicalize().map_err(|e| e.to_string())?;
        let local = directories::BaseDirs::new()
            .ok_or("Could not locate the installing user's profile.")?;
        let config = local.config_dir().join(APP_ID);
        if !config.exists() {
            fs::create_dir(&config).map_err(|e| e.to_string())?;
        }
        let roots = Roots::existing(&install, &config)?;
        let had_old_window = match close_old(&old) {
            Ok(value) => value,
            Err(error) => {
                record_error(&config, &Err(error.clone()));
                return Err(error);
            }
        };
        let result = (|| {
            let settings = if copy_storage(local.data_local_dir(), &stage)? {
                match read_saved_preferences(&stage) {
                    Ok(profile) => desktop_transition::stage_profile(&roots, &profile)?,
                    Err(osler_core::local_storage::ReadError::Missing) => {
                        read_preferences_with_the_window(&stage, &bridge, &config, &roots)?
                    }
                    Err(error) => return Err(error.to_string()),
                }
            } else {
                None
            };
            match desktop_transition::transition(
                &roots,
                &candidate,
                old_hash,
                new_hash,
                settings.as_ref(),
                |exe, settings| {
                    let smoke = stage.join("preflight-probe");
                    fs::create_dir(&smoke).map_err(|e| e.to_string())?;
                    if let Some(settings) = settings {
                        fs::copy(settings, smoke.join("new-settings.json"))
                            .map_err(|e| e.to_string())?;
                    }
                    probe(exe, &smoke, version, &config.join("probe.log"))
                },
                |exe| probe(exe, &stage, version, &config.join("probe.log")),
            )? {
                Outcome::Installed => {
                    desktop_transition::cleanup(&roots)?;
                    Command::new(&old).spawn().map_err(|e| format!("The native app was installed and verified, but could not be reopened: {e}"))?;
                    Ok(())
                }
                Outcome::RolledBack(error) => {
                    desktop_transition::cleanup(&roots)?;
                    Err(format!(
                        "The transition was undone. The existing app is intact. {error}"
                    ))
                }
                Outcome::RecoveryNeeded(error) => Err(error),
            }
        })();
        if result.is_err() && had_old_window && digest(&old).ok() == Some(old_hash) {
            let _ = Command::new(&old).spawn();
        }
        record_error(&config, &result);
        result
    }
}

fn main() {
    #[cfg(windows)]
    if let Err(error) = windows::run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
    #[cfg(not(windows))]
    std::process::exit(2);
}
