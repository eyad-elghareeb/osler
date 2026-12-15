// views/settings.js — UI language, theme, project root.

(function () {
  "use strict";

  const { invoke, toast, helpers, pickProjectRoot, refreshProjectState } = window.OslerAdmin;
  const { el, svgIcon, escapeHtml, t, formatWhen } = helpers;

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.settings = async function (view) {
    const projectState = window.OslerAdmin.projectState;
    const wrap = el("div", { class: "view osler-fade-in" });
    wrap.appendChild(el("div", { class: "view-header" },
      el("div", {},
        el("h1", {}, t("settings.title")),
        el("p", { class: "subtitle" }, t("settings.subtitle"))
      )
    ));

    // Language card
    const langCard = el("div", { class: "card", style: { marginBottom: "1rem" } });
    langCard.appendChild(el("div", { class: "label", style: { marginBottom: "0.5rem" } }, t("settings.section.language")));
    langCard.appendChild(el("div", { style: { fontSize: "0.875rem", marginBottom: "0.75rem" } }, t("settings.language.uiLangDesc")));

    const langGrid = el("div", { class: "grid grid-2", style: { maxWidth: "480px" } });
    const currentLang = window.OslerAdminI18n.lang;
    for (const opt of [
      { id: "en", label: t("settings.language.enName"), native: "English", dir: "LTR" },
      { id: "ar", label: t("settings.language.arName"), native: "العربية", dir: "RTL" },
    ]) {
      const active = currentLang === opt.id;
      const btn = el("button", {
        class: "card" + (active ? " active-lang" : ""),
        style: {
          textAlign: "start",
          cursor: "pointer",
          display: "flex",
          gap: "0.75rem",
          alignItems: "center",
          padding: "0.75rem",
          border: active ? "2px solid var(--primary)" : "1px solid var(--border)",
          background: active ? "var(--primary-dim)" : "var(--surface)",
        },
      });
      const mark = el("div", {
        class: "brand-mark",
        style: { width: "36px", height: "36px", background: active ? "var(--primary)" : "var(--surface-2)", color: active ? "var(--primary-foreground)" : "var(--text-muted)" },
      }, opt.id === "ar" ? "ع" : "EN");
      btn.appendChild(mark);
      btn.appendChild(el("div", {},
        el("div", { style: { fontWeight: "600", fontSize: "0.875rem" } }, opt.label),
        el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" }, dir: opt.id === "ar" ? "rtl" : "ltr", lang: opt.id }, opt.native + " · " + opt.dir)
      ));
      btn.addEventListener("click", () => window.OslerAdminI18n.setLang(opt.id));
      langGrid.appendChild(btn);
    }
    langCard.appendChild(langGrid);

    langCard.appendChild(el("div", {
      style: { marginTop: "1rem", padding: "0.75rem", borderRadius: "var(--radius-sm)", background: "var(--surface-2)", fontSize: "0.75rem", color: "var(--text-muted)" },
    }, el("strong", {}, "ℹ ") , t("settings.language.rtlNote")));
    wrap.appendChild(langCard);

    // Theme card
    const themeCard = el("div", { class: "card", style: { marginBottom: "1rem" } });
    themeCard.appendChild(el("div", { class: "label", style: { marginBottom: "0.5rem" } }, t("settings.section.theme")));
    const currentTheme = document.documentElement.getAttribute("data-theme") || "dark";
    const themeGrid = el("div", { style: { display: "flex", gap: "0.5rem" } });
    for (const opt of [
      { id: "dark", label: t("settings.theme.dark") },
      { id: "light", label: t("settings.theme.light") },
    ]) {
      const active = currentTheme === opt.id;
      const btn = el("button", {
        class: "btn " + (active ? "btn-primary" : ""),
        onClick: () => {
          document.documentElement.setAttribute("data-theme", opt.id);
          try { localStorage.setItem("osler-admin-theme", opt.id); } catch {}
          window.OslerAdmin.navigate("settings");
        },
      }, opt.label);
      themeGrid.appendChild(btn);
    }
    themeCard.appendChild(themeGrid);
    wrap.appendChild(themeCard);

    // Project card
    const projCard = el("div", { class: "card" });
    projCard.appendChild(el("div", { class: "label", style: { marginBottom: "0.5rem" } }, t("settings.section.project")));
    const rootRow = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", marginBottom: "0.75rem", flexWrap: "wrap" } });
    rootRow.appendChild(el("div", { style: { flex: "1", minWidth: "200px" } },
      el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.09em", color: "var(--text-muted)" }, }, t("settings.project.root")),
      el("div", { style: { fontFamily: "var(--font-mono)", fontSize: "0.8125rem", wordBreak: "break-all" } }, projectState && projectState.root ? projectState.root : "—")
    ));
    const changeBtn = el("button", { class: "btn btn-sm" }, t("settings.project.change"));
    changeBtn.addEventListener("click", async () => {
      await pickProjectRoot();
      window.OslerAdmin.navigate("settings");
    });
    rootRow.appendChild(changeBtn);
    projCard.appendChild(rootRow);

    if (projectState && projectState.root) {
      const meta = el("div", { class: "grid grid-2", style: { marginTop: "0.5rem" } });
      meta.appendChild(el("div", {},
        el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.09em", color: "var(--text-muted)" }, }, t("settings.project.gitRemote")),
        el("div", { style: { fontFamily: "var(--font-mono)", fontSize: "0.8125rem", wordBreak: "break-all" } }, projectState.gitRemote || "—")
      ));
      meta.appendChild(el("div", {},
        el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.09em", color: "var(--text-muted)" }, }, t("settings.project.gitBranch")),
        el("div", { style: { fontFamily: "var(--font-mono)", fontSize: "0.8125rem" } }, projectState.gitBranch || "—")
      ));
      projCard.appendChild(meta);
    }
    wrap.appendChild(projCard);

    // Diagnostics card: one button, one file. He has no terminal, so this is
    // the only way he can hand over the state of an instance when something is
    // wrong, and it is written where he chooses rather than somewhere hidden.
    const diagCard = el("div", { class: "card", style: { marginTop: "1rem" } });
    diagCard.appendChild(el("div", { class: "label", style: { marginBottom: "0.5rem" } }, t("settings.section.diagnostics")));
    diagCard.appendChild(el("div", { style: { fontSize: "0.875rem", marginBottom: "0.75rem", lineHeight: 1.5 } }, t("settings.diagnostics.desc")));
    const diagBtn = el("button", { class: "btn btn-primary" }, t("settings.diagnostics.save"));
    diagBtn.addEventListener("click", async () => {
      diagBtn.disabled = true;
      try {
        const today = new Date().toISOString().slice(0, 10);
        const chosen = await invoke("plugin:dialog|save", {
          options: {
            title: t("settings.diagnostics.save"),
            defaultPath: "osler-diagnostics-" + today + ".txt",
            filters: [{ name: "Text", extensions: ["txt"] }],
          },
        });
        const target = typeof chosen === "string" ? chosen : null;
        if (!target) return;
        const res = await invoke("save_diagnostics", { path: target });
        toast(t("settings.diagnostics.saved", { path: res.path }), "success", 9000);
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error", 9000);
      } finally {
        diagBtn.disabled = false;
      }
    });
    diagCard.appendChild(diagBtn);
    diagCard.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.5rem", lineHeight: 1.5 } },
      t("settings.diagnostics.privacy")));
    wrap.appendChild(diagCard);

    // About card: which build this is, and whether a newer one exists.
    //
    // Check and notify only. This window downloads nothing and installs
    // nothing; the button opens the release page and he runs the installer the
    // way he installed this build. Tauri's in-place updater needs a signing key
    // that would have to be kept forever, so it is not used here.
    const aboutCard = el("div", { class: "card", style: { marginTop: "1rem" } });
    aboutCard.appendChild(el("div", { class: "label", style: { marginBottom: "0.5rem" } }, t("settings.section.about")));
    const aboutLine = el("div", { style: { fontSize: "0.875rem", marginBottom: "0.5rem" } }, t("settings.about.running", { version: runningVersion() }));
    aboutCard.appendChild(aboutLine);
    const aboutResult = el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "0.75rem", lineHeight: 1.5 } });
    aboutCard.appendChild(aboutResult);
    const aboutRow = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" } });
    const checkBtn = el("button", { class: "btn btn-sm" }, t("settings.about.check"));
    aboutRow.appendChild(checkBtn);

    // One click: download this platform's asset from the release and open it.
    // Windows runs the installer, Linux opens the AppImage, and a macOS archive
    // is saved and shown in its folder, because there is no signed app to run.
    const fetchBtn = el("button", { class: "btn btn-sm btn-primary", style: { display: "none" } }, "");
    aboutRow.appendChild(fetchBtn);

    let fetched = null;

    function downloadLabel(kind) {
      if (kind === "installer") return t("settings.about.downloadInstaller");
      if (kind === "appimage") return t("settings.about.downloadAppimage");
      if (kind === "package") return t("settings.about.downloadPackage");
      return t("settings.about.saveArchive");
    }

    // What actually happened, in the card's own words. Never "updated": the
    // app wrote a file and opened it, and the installer does the rest.
    // Refusals arrive as codes so both languages can say them. Anything else is
    // a transport failure and keeps its detail.
    function updateRefusal(error) {
      const raw = String(error);
      if (raw.startsWith("update_unverified_no_digest")) return t("settings.about.refusedNoDigest");
      if (raw.startsWith("update_unverified_no_size")) return t("settings.about.refusedNoSize");
      if (raw.startsWith("update_size_mismatch")) return t("settings.about.refusedSize");
      if (raw.startsWith("update_digest_mismatch")) return t("settings.about.refusedDigest");
      if (raw.startsWith("update_no_asset")) return t("settings.about.refusedNoAsset");
      if (raw.startsWith("update_no_file_id") || raw.startsWith("update_no_file_name")) return t("settings.about.refusedNoFile");
      if (raw.startsWith("update_signature_not_configured")) return t("settings.about.refusedSigNotConfigured");
      if (raw.startsWith("update_signature_bad_pubkey")) return t("settings.about.refusedSigBadPubkey");
      if (raw.startsWith("update_signature_bad_signature")) return t("settings.about.refusedSigBadSignature");
      if (raw.startsWith("update_signature_mismatch")) return t("settings.about.refusedSigMismatch");
      if (raw.startsWith("update_signature_feature_disabled")) return t("settings.about.refusedSigFeatureDisabled");
      if (raw.startsWith("update_signature_read_failed:")) return t("settings.about.refusedSigReadFailed", { msg: raw.slice("update_signature_read_failed:".length).trim() });
      if (raw.startsWith("update_signature_download_failed:")) return t("settings.about.refusedSigDownloadFailed", { msg: raw.slice("update_signature_download_failed:".length).trim() });
      if (raw.startsWith("update_download_failed:")) return raw.slice("update_download_failed:".length).trim();
      return raw;
    }

    function downloadResult(res, kind) {
      const path = (res && res.path) || "";
      if (!res || res.opened === "none") return t("settings.about.downloadedNotOpened", { path });
      if (kind === "archive") return t("settings.about.downloadedArchive", { path });
      if (kind === "package") return t("settings.about.downloadedPackage", { path });
      if (kind === "appimage") return t("settings.about.downloadedAppimage", { path });
      return t("settings.about.downloadedInstaller", { path });
    }

    function showFetchButton(picked) {
      fetched = picked || null;
      if (!picked) {
        fetchBtn.style.display = "none";
        return;
      }
      fetchBtn.textContent = downloadLabel(picked.kind);
      fetchBtn.style.display = "";
    }

    fetchBtn.addEventListener("click", async () => {
      if (!fetched) return;
      fetchBtn.disabled = true;
      aboutResult.textContent = t("settings.about.downloading");
      try {
        // The window sends nothing: the backend resolves the release, fetches
        // the asset by its id and checks it against the digest GitHub published
        // before anything is opened.
        const res = await invoke("app_update_install", {});
        const short = String((res && res.sha256) || "").slice(0, 12);
        const checked = res && res.signature === "verified"
          ? t("settings.about.verifiedSigned", { short })
          : t("settings.about.verified", { short });
        aboutResult.textContent = checked + " " + downloadResult(res, fetched.kind);
        if (res && res.signature === "unsigned") aboutResult.textContent += " " + t("settings.about.verifiedUnsigned");
      } catch (e) {
        aboutResult.textContent = t("settings.about.failed", { msg: updateRefusal(e) });
      } finally {
        fetchBtn.disabled = false;
      }
    });
    aboutCard.appendChild(aboutRow);
    aboutCard.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.5rem", lineHeight: 1.5 } },
      t("settings.about.manual")));

    // Whether this build checks signatures at all. Asked once when the card
    // renders; a failed ask reads as digest-only, which is the safe claim.
    const signingLine = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.5rem", lineHeight: 1.5 } }, "");
    aboutCard.appendChild(signingLine);
    invoke("app_update_signing_enabled")
      .then((on) => { signingLine.textContent = on === true ? t("settings.about.signedBuild") : t("settings.about.digestOnlyBuild"); })
      .catch(() => { signingLine.textContent = t("settings.about.digestOnlyBuild"); });

    function runningVersion() {
      const node = document.getElementById("app-version");
      return (node && node.textContent ? node.textContent : "").replace(/^v/, "") || "—";
    }

    function showReleaseLink(url) {
      const existing = aboutRow.querySelector("a");
      if (existing) existing.remove();
      if (!url) return;
      aboutRow.appendChild(el("a", {
        href: url,
        target: "_blank",
        rel: "noopener noreferrer",
        class: "btn btn-sm btn-primary",
      }, t("settings.about.open") + " ↗"));
    }

    checkBtn.addEventListener("click", async () => {
      checkBtn.disabled = true;
      aboutResult.textContent = t("settings.about.checking");
      try {
        const res = await invoke("update_check");
        if (!res || res.checked !== true) {
          aboutResult.textContent = t("settings.about.failed", { msg: (res && res.error) || "" });
          return;
        }
        if (res.newer) {
          const when = res.published ? formatWhen(Math.floor(Date.parse(res.published) / 1000)) : "";
          aboutResult.textContent = t("settings.about.available", { latest: res.latest, date: when });
          showReleaseLink(res.url);
          showFetchButton(res.picked);
          if (!res.picked) {
            aboutResult.textContent += " " + t("settings.about.noAsset", { platform: res.platform || "" });
          }
        } else if (res.none) {
          aboutResult.textContent = t("settings.about.noRelease", { repo: res.repo || "" });
          showReleaseLink("");
        } else {
          aboutResult.textContent = t("settings.about.upToDate", { version: res.current });
          showReleaseLink("");
          showFetchButton(null);
        }
      } catch (e) {
        aboutResult.textContent = t("settings.about.failed", { msg: String(e) });
      } finally {
        checkBtn.disabled = false;
      }
    });
    wrap.appendChild(aboutCard);

    view.appendChild(wrap);
  };
})();
