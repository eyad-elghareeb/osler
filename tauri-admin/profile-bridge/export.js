// Run only in the local legacy Tauri origin. Export exactly the preferences
// that were owned by the legacy UI, not arbitrary localStorage or credentials.
(async () => {
  const keys = {
    lang: "osler-admin-lang",
    theme: "osler-admin-theme",
    projectRoot: "osler-admin-project-root",
    adminConsoleBase: "osler-admin-console-base",
    actionsRepo: "osler-actions-repo",
    actionsRef: "osler-actions-ref",
    actionsInstance: "osler-actions-instance",
    migrateRepo: "osler-admin-migrate-repo",
    migrateRef: "osler-admin-migrate-ref",
  };
  const result = { format: "osler-tauri-profile", version: 1 };
  try {
    if (location.origin !== "http://tauri.localhost") throw new Error("wrong origin");
    for (const [field, key] of Object.entries(keys)) {
      const value = localStorage.getItem(key);
      if (value !== null && value.trim() !== "") result[field] = value;
    }
    await window.__TAURI__.core.invoke("profile_read", { json: JSON.stringify(result) });
  } catch (_) {
    await window.__TAURI__.core.invoke("profile_failed");
  }
})();
