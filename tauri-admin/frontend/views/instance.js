// views/instance.js — Advanced Step-by-Step Instance Generator & Cloudflare Deployer.
//
// Features:
//   1. Step-by-step wizard (Prerequisites -> Identity & Engines -> Cloudflare Stack -> Automated Deploy -> Actions)
//   2. Cloud-enabled instance setup (D1 SQL database, R2 content storage, Worker backend, Pages frontend)
//   3. Live execution pipeline with real-time logs
//   4. Direct CLI actions: "npm run deploy:pages", "npm run deploy:worker", admin seed command

(function () {
  "use strict";

  const { invoke, toast, helpers } = window.OslerAdmin;
  const { el, svgIcon, t, escapeHtml } = helpers;

  // Single source of truth lives in constants.js (window.OslerConstants).
  // Fall back to the inline copies only when the script failed to load.
  const FALLBACK_ENGINES = [
    { id: "quiz", label: "Quiz" },
    { id: "bank", label: "Question Bank" },
    { id: "written", label: "Written" },
    { id: "flashcard", label: "Flashcards" },
    { id: "osce", label: "OSCE" },
    { id: "library", label: "Library" },
    { id: "video", label: "Videos" },
    { id: "exam", label: "Exams" },
  ];
  const FALLBACK_THEMES = [
    { id: "dark", name: "Dark", variant: "dark" },
    { id: "light", name: "Light", variant: "light" },
    { id: "forest-rounds", name: "Forest Rounds", variant: "dark" },
    { id: "crimson-ed", name: "Crimson ED", variant: "dark" },
    { id: "midnight", name: "Midnight", variant: "dark" },
    { id: "slate", name: "Slate", variant: "dark" },
    { id: "warm-sand", name: "Warm Sand", variant: "light" },
    { id: "sky-blue", name: "Sky Blue", variant: "dark" },
    { id: "starlight", name: "Starlight", variant: "dark" },
  ];
  const ENGINES = (window.OslerConstants && window.OslerConstants.ENGINES) || FALLBACK_ENGINES;
  const THEME_PRESETS = (window.OslerConstants && window.OslerConstants.THEME_PRESETS) || FALLBACK_THEMES;
  // Plain-language one-liners for non-technical owners (i18n: instance.engineDesc.<id>).
  const ENGINE_DESC_KEY = Object.fromEntries(ENGINES.map((e) => [e.id, "instance.engineDesc." + e.id]));

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.instance = async function (view) {
    const wrap = el("div", { class: "view osler-fade-in" });

    wrap.appendChild(
      el(
        "div",
        { class: "view-header" },
        el(
          "div",
          {},
          el("h1", {}, t("instance.title")),
          el("p", { class: "subtitle" }, t("instance.subtitle"))
        )
      )
    );

    const state = {
      step: 1, // 1: Prereqs, 2: Identity, 3: Cloud config, 4: Deploy pipeline, 5: Done
      targetDir: "",
      siteName: "",
      shortName: "",
      tagline: "",
      githubRepo: "https://github.com/eyad-elghareeb/osler",
      organisation: "",
      supportEmail: "",
      siteUrl: "",
      enabledEngines: ENGINES.map((e) => e.id),
      defaultTheme: "dark",
      defaultLang: "en",
      includeSampleContent: true, // A brand-new instance with five empty categories reads as broken
      cloud: {
        enabled: true,
        workerUrl: "",
        workerName: "osler-cloud",
        projectName: "osler",
        d1Name: "osler-cloud",
        r2Name: "osler-content",
        allowedOrigin: "http://localhost:3000",
        turnstileSiteKey: "",
        googleClientId: "",
        googleClientSecret: "",
        googleConfigured: false,
      },
      email: { provider: "none", gmailUser: "", gmailAppPassword: "", fromName: "", url: "", useServiceBinding: false },
      adminUsername: "",
      health: null,
      prereqReport: null,
      deployLogs: [],
      deployRunning: false,
      provisioning: "idle",
      result: null,
      // Which optional step-3 sections the user expanded. Defaults keep
      // Google / email / advanced settings hidden so non-technical owners
      // only see what they must fill in.
      ui: { showAdvanced: false, showGoogle: false, showEmail: false, showR2: false, showWorkers: false },
    };

    function slugifyName(s) {
      const slug = (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
      return slug || "my-school";
    }

    // Fill the technical Cloudflare names from the site name, but only for
    // fields the user never touched (still holding the generic defaults),
    // so a hand-edited name is never overwritten.
    function autofillCloudNames() {
      const slug = slugifyName(state.siteName);
      if (state.cloud.projectName === "osler") state.cloud.projectName = slug;
      if (state.cloud.workerName === "osler-cloud") state.cloud.workerName = slug + "-cloud";
      if (state.cloud.d1Name === "osler-cloud") state.cloud.d1Name = slug + "-db";
      if (state.cloud.r2Name === "osler-content") state.cloud.r2Name = slug + "-content";
      if (state.cloud.allowedOrigin === "http://localhost:3000") state.cloud.allowedOrigin = "https://" + slug + ".pages.dev";
    }

    // Step indicator bar
    const stepBar = el("div", { class: "step-indicator-bar", style: { display: "flex", gap: "0.5rem", marginBottom: "1.5rem" } });
    wrap.appendChild(stepBar);

    // Step content container
    const stepHost = el("div", { id: "instance-step-host" });
    wrap.appendChild(stepHost);

    view.appendChild(wrap);

    renderStepBar();
    renderCurrentStep();

    function renderStepBar() {
      stepBar.innerHTML = "";
      const steps = [
        { num: 1, label: t("instance.step.prereqs") },
        { num: 2, label: t("instance.step.identity") },
        { num: 3, label: t("instance.step.cloud") },
        { num: 4, label: t("instance.step.deploy") },
        { num: 5, label: t("instance.step.ready") },
      ];

      for (const s of steps) {
        const item = el(
          "div",
          {
            class: "step-pill" + (state.step === s.num ? " active" : "") + (state.step > s.num ? " completed" : ""),
            style: {
              flex: "1",
              padding: "0.6rem 0.75rem",
              borderRadius: "var(--radius-sm)",
              background: state.step === s.num ? "var(--primary-dim)" : "var(--surface)",
              border: state.step === s.num ? "1px solid var(--primary)" : "1px solid var(--border)",
              fontSize: "0.75rem",
              fontWeight: "600",
              display: "flex",
              alignItems: "center",
              gap: "0.5rem",
              cursor: s.num <= state.step ? "pointer" : "default",
            },
            onClick: () => {
              if (s.num <= state.step) {
                state.step = s.num;
                renderStepBar();
                renderCurrentStep();
              }
            },
          },
          el("span", {
            style: {
              width: "18px",
              height: "18px",
              borderRadius: "50%",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              background: state.step >= s.num ? "var(--primary)" : "var(--border)",
              color: "#fff",
              fontSize: "0.6875rem",
            },
          }, String(s.num)),
          el("span", {}, s.label)
        );
        stepBar.appendChild(item);
      }
    }

    function renderCurrentStep() {
      stepHost.innerHTML = "";
      if (state.step === 1) renderStep1Prereqs();
      else if (state.step === 2) renderStep2Identity();
      else if (state.step === 3) renderStep3Cloud();
      else if (state.step === 4) renderStep4Deploy();
      else if (state.step === 5) renderStep5Ready();
    }

    function googleSetupGuide(callbackUrl = "") {
      const guide = el("div", {
        style: {
          background: "var(--surface-2)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-sm)",
          padding: "1rem",
          marginBottom: "1rem",
        },
      });
      guide.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.8125rem", marginBottom: "0.4rem" } }, t("instance.google.setupTitle")));
      guide.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.5rem" } }, t("instance.google.setupIntro")));
      const steps = [1, 2, 3, 4].map((n) => el("li", { style: { marginBottom: "0.35rem" } }, t(`instance.google.setupStep${n}`)));
      guide.appendChild(el("ol", { style: { margin: "0 0 0.75rem 1.25rem", padding: "0", fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.55 } }, steps));
      if (callbackUrl) {
        guide.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginBottom: "0.35rem" } }, t("instance.google.callbackPrefix")));
        guide.appendChild(el("code", { style: { display: "block", fontSize: "0.6875rem", fontFamily: "var(--font-mono)", background: "var(--surface)", padding: "0.6rem", borderRadius: "var(--radius-sm)", wordBreak: "break-all", marginBottom: "0.35rem" } }, callbackUrl));
        guide.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--warning)", lineHeight: 1.5 } }, t("instance.google.callbackWarning")));
      }
      const consoleBtn = el("button", { class: "btn btn-sm" }, t("instance.google.openConsole"));
      consoleBtn.addEventListener("click", () => invoke("open_external", { url: "https://console.cloud.google.com/apis/credentials" }).catch((e) => toast(t("toast.error", { msg: String(e) }), "error")));
      guide.appendChild(consoleBtn);
      return guide;
    }

    // ── STEP 1: PREREQUISITES ──────────────────────────────────────────
    // Plain-language check for non-technical users: every missing tool gets
    // a one-click fix (download page, auto-install, or login) and a "Check
    // again" button. Next stays enabled — scaffolding works without tools;
    // only publishing needs them, which the warning banner says outright.
    const PREREQ_DOWNLOADS = {
      node: "https://nodejs.org/en/download",
      git: "https://git-scm.com/downloads",
    };
    const PREREQ_WHY = {
      node: "why.node",
      git: "why.git",
      wrangler: "why.wrangler",
      cloudflare_auth: "why.cf",
    };
    async function renderStep1Prereqs() {
      // Clears here too: the "Check again" button and the post-fix refresh
      // re-invoke this renderer directly (same pattern as steps 2–3).
      stepHost.innerHTML = "";
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { fontSize: "1.125rem", margin: "0 0 0.5rem" } }, t("instance.prereqs.title")));
      card.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", margin: "0 0 0.5rem" } }, t("instance.prereqs.desc")));
      card.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", margin: "0 0 1.25rem" } }, t("instance.prereqs.intro")));

      const warnBanner = el("div", { style: { display: "none", background: "rgba(234, 179, 8, 0.1)", border: "1px solid rgba(234, 179, 8, 0.3)", borderRadius: "var(--radius-sm)", padding: "0.75rem 1rem", marginBottom: "1rem", fontSize: "0.8125rem" } });
      card.appendChild(warnBanner);

      const listContainer = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.75rem", marginBottom: "1.5rem" } });
      listContainer.innerHTML = `<div style="display:flex;align-items:center;gap:0.75rem;padding:1rem;color:var(--text-muted);"><div class="spinner"></div><span>${escapeHtml(t("common.loading"))}</span></div>`;
      card.appendChild(listContainer);

      const navRow = el("div", { style: { display: "flex", justifyContent: "space-between", gap: "0.5rem" } });
      const recheckBtn = el("button", { class: "btn" }, svgIcon("M21 12a9 9 0 1 1-9-9c2.39 0 4.68.94 6.36 2.64L21 9", 14), t("instance.prereqs.recheck"));
      recheckBtn.addEventListener("click", () => renderStep1Prereqs());
      const installAllBtn = el("button", { class: "btn" }, t("instance.prereqs.installAll"));
      installAllBtn.addEventListener("click", async () => {
        // One shot: Node.js → Git → Wrangler, in dependency order, then a
        // fresh check. Login still needs the browser, so it is skipped here.
        installAllBtn.disabled = true;
        try {
          for (const name of ["node", "git", "wrangler"]) {
            const item = (state.prereqReport?.items || []).find((i) => i.name === name);
            if (item && !item.satisfied) {
              toast(t("instance.prereqs.installing", { name: item.label }), "info");
              try {
                const res = await invoke("install_prerequisite", { name });
                toast(res.message || t("toast.saved"), "success");
              } catch (e) {
                toast(t("toast.error", { msg: String(e) }), "error");
              }
            }
          }
        } finally {
          installAllBtn.disabled = false;
          renderStep1Prereqs();
        }
      });
      const nextBtn = el("button", { class: "btn btn-primary" }, t("common.next"), svgIcon("M9 5l7 7-7 7", 14));
      nextBtn.addEventListener("click", () => {
        state.step = 2;
        renderStepBar();
        renderCurrentStep();
      });
      navRow.append(recheckBtn, installAllBtn, nextBtn);
      card.appendChild(navRow);

      stepHost.appendChild(card);

      async function runFix(name, btn, doneLabel) {
        btn.disabled = true;
        btn.textContent = t("common.loading");
        try {
          const res = await invoke("install_prerequisite", { name });
          toast(res.message || t("toast.saved"), "success");
          setTimeout(renderStep1Prereqs, 2500);
        } catch (e) {
          toast(t("toast.error", { msg: String(e) }), "error");
        } finally {
          btn.disabled = false;
          btn.textContent = doneLabel;
        }
      }

      try {
        const rep = await invoke("check_prerequisites");
        state.prereqReport = rep;
        listContainer.innerHTML = "";
        let blocksPublish = false;
        for (const item of rep.items || []) {
          if (!item.satisfied && ["node", "wrangler", "cloudflare_auth"].includes(item.name)) blocksPublish = true;
          const whyKey = PREREQ_WHY[item.name];
          const row = el(
            "div",
            {
              style: {
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "0.75rem",
                flexWrap: "wrap",
                padding: "0.75rem 1rem",
                background: "var(--surface-2)",
                borderRadius: "var(--radius-sm)",
              },
            },
            el(
              "div",
              { style: { display: "flex", alignItems: "center", gap: "0.75rem", flex: "1", minWidth: "220px" } },
              el("span", { class: "badge " + (item.satisfied ? "badge-success" : "badge-danger") }, item.satisfied ? "✓" : "✗"),
              el(
                "div",
                {},
                el("div", { style: { fontWeight: "600", fontSize: "0.875rem" } }, item.label),
                el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, helpers.prereqDetail(item)),
                whyKey ? el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.15rem" } }, t("instance.prereqs." + whyKey)) : null
              )
            ),
            el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" } },
              el("span", { style: { fontFamily: "var(--font-mono)", fontSize: "0.75rem" } }, item.version)
            )
          );
          const actions = row.lastChild;
          if (!item.satisfied && PREREQ_DOWNLOADS[item.name]) {
            // One-click winget install first (PATH refresh makes the
            // re-check accurate without an app restart); the official
            // download stays as a manual fallback.
            const autoBtn = el("button", { class: "btn btn-sm btn-primary" }, t("instance.prereqs.autoInstall"));
            autoBtn.addEventListener("click", () => runFix(item.name, autoBtn, t("instance.prereqs.autoInstall")));
            actions.appendChild(autoBtn);
            const dlBtn = el("button", { class: "btn btn-sm" }, t("instance.prereqs.download"));
            dlBtn.addEventListener("click", () => invoke("open_external", { url: PREREQ_DOWNLOADS[item.name] }));
            actions.appendChild(dlBtn);
          } else if (!item.satisfied && item.name === "cloudflare_auth") {
            const loginBtn = el("button", { class: "btn btn-sm btn-primary" }, t("instance.prereqs.login"));
            loginBtn.addEventListener("click", () => runFix(item.name, loginBtn, t("instance.prereqs.login")));
            const signupBtn = el("button", { class: "btn btn-sm" }, t("instance.prereqs.createAccount"));
            signupBtn.addEventListener("click", () => invoke("open_external", { url: "https://dash.cloudflare.com/sign-up" }));
            actions.append(loginBtn, signupBtn);
          } else if (!item.satisfied && item.fixable) {
            const fixBtn = el("button", { class: "btn btn-sm btn-primary" }, t("prereq.fix"));
            fixBtn.addEventListener("click", () => runFix(item.name, fixBtn, t("prereq.fix")));
            actions.appendChild(fixBtn);
          }
          listContainer.appendChild(row);
        }
        if (blocksPublish) {
          warnBanner.style.display = "";
          warnBanner.textContent = "⚠️ " + t("instance.prereqs.warnMissing");
        }
      } catch (e) {
        // The message can carry Rust command stderr (a failed deploy step, a
        // missing binary) — text, not markup, so it is escaped like every
        // other interpolated value on this page.
        listContainer.innerHTML = `<div style="color:var(--danger);font-size:0.8125rem;">${escapeHtml(t("toast.error", { msg: String(e) }))}</div>`;
      }
    }

    // ── STEP 2: IDENTITY & ENGINES ─────────────────────────────────────
    function renderStep2Identity() {
      // NOTE: this renderer clears stepHost itself (not just via
      // renderCurrentStep) because the engine tiles below re-invoke it
      // directly on every toggle — without this the step duplicates below
      // the current one on each click.
      stepHost.innerHTML = "";
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { fontSize: "1.125rem", margin: "0 0 0.5rem" } }, t("instance.identity.title")));

      // Target Directory Picker
      card.appendChild(el("div", { class: "label", style: { marginBottom: "0.4rem" } }, t("instance.targetDir")));
      const dirRow = el("div", { style: { display: "flex", gap: "0.5rem", marginBottom: "0.5rem" } });
      const isWindows = typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent || "");
      const dirInput = el("input", {
        type: "text",
        class: "input",
        value: state.targetDir,
        placeholder: isWindows ? "C:\\Osler\\my-school" : "~/Documents/my-school",
        style: { flex: "1", fontFamily: "var(--font-mono)", fontSize: "0.8125rem" },
      });
      dirInput.addEventListener("input", () => (state.targetDir = dirInput.value));
      const dirBtn = el("button", { class: "btn btn-sm" }, t("instance.browse"));
      dirBtn.addEventListener("click", async () => {
        try {
          const folder = await invoke("plugin:dialog|open", {
            options: { directory: true, title: t("instance.browse"), multiple: false },
          });
          if (typeof folder === "string" && folder) {
            state.targetDir = folder;
            dirInput.value = folder;
          }
        } catch (e) {
          toast(t("toast.error", { msg: String(e) }), "error");
        }
      });
      dirRow.append(dirInput, dirBtn);
      card.appendChild(dirRow);
      card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "1rem" } }, t("instance.targetDirHint")));

      // Site Identity Grid
      const idGrid = el("div", { class: "grid grid-2", style: { marginBottom: "1rem" } });
      function field(label, val, set, ph, type = "text") {
        const c = el("div", {});
        c.appendChild(el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)", marginBottom: "0.25rem" } }, label));
        const inp = el("input", { type, class: "input", value: val, placeholder: ph || "" });
        inp.addEventListener("input", () => set(inp.value));
        c.appendChild(inp);
        return c;
      }

      idGrid.appendChild(field(t("instance.siteName"), state.siteName, (v) => { state.siteName = v; if (!state.shortName) state.shortName = v.slice(0, 4).toUpperCase(); }, "My Medical School"));
      idGrid.appendChild(field(t("instance.shortName"), state.shortName, (v) => (state.shortName = v), "MMS"));
      idGrid.appendChild(field(t("instance.tagline"), state.tagline, (v) => (state.tagline = v), "Medical Learning Platform"));
      idGrid.appendChild(field(t("instance.organisation"), state.organisation, (v) => (state.organisation = v), "Faculty of Medicine"));
      idGrid.appendChild(field(t("instance.supportEmail"), state.supportEmail, (v) => (state.supportEmail = v), "support@my-school.edu"));
      idGrid.appendChild(field(t("instance.siteUrl"), state.siteUrl, (v) => (state.siteUrl = v), "https://my-school.pages.dev"));
      card.appendChild(idGrid);

      // GitHub repo — optional. Most owners don't have GitHub; the default
      // link just credits the Osler project and needs no account.
      const ghCell = el("div", { style: { marginBottom: "1rem" } });
      ghCell.appendChild(el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)", marginBottom: "0.25rem" } }, t("instance.githubRepo") + " · " + t("instance.optional")));
      const ghInput = el("input", { type: "text", class: "input", value: state.githubRepo, placeholder: "https://github.com/eyad-elghareeb/osler", style: { width: "100%", fontSize: "0.8125rem" } });
      ghInput.addEventListener("input", () => (state.githubRepo = ghInput.value));
      ghCell.appendChild(ghInput);
      ghCell.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.25rem" } }, t("instance.githubRepoHint")));
      card.appendChild(ghCell);

      // Engines selection
      card.appendChild(el("div", { class: "label", style: { marginBottom: "0.4rem" } }, t("instance.engines")));
      card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "0.5rem" } }, t("instance.enginesHint")));
      const egGrid = el("div", { class: "grid grid-3", style: { marginBottom: "1rem" } });
      for (const e of ENGINES) {
        const enabled = state.enabledEngines.includes(e.id);
        const tile = el(
          "button",
          {
            class: "card",
            style: {
              padding: "0.6rem",
              cursor: "pointer",
              textAlign: "start",
              fontSize: "0.8125rem",
              border: enabled ? "2px solid var(--primary)" : "1px solid var(--border)",
              background: enabled ? "var(--primary-dim)" : "var(--surface)",
            },
            onClick: () => {
              const idx = state.enabledEngines.indexOf(e.id);
              if (idx >= 0) state.enabledEngines.splice(idx, 1);
              else state.enabledEngines.push(e.id);
              renderStep2Identity();
            },
          },
          el("div", { style: { display: "flex", alignItems: "center", gap: "0.4rem", fontWeight: "600" } },
            el("span", {}, enabled ? "✓ " : "○ "),
            el("span", {}, e.label)
          ),
          el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.2rem", fontWeight: "400" } }, t(ENGINE_DESC_KEY[e.id]))
        );
        egGrid.appendChild(tile);
      }
      card.appendChild(egGrid);

      // Theme & Language
      const tlRow = el("div", { class: "grid grid-2", style: { marginBottom: "1.5rem" } });
      const themeCell = el("div", {});
      themeCell.appendChild(el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)", marginBottom: "0.25rem" } }, t("instance.theme")));
      const themeSel = el("select", { class: "input" });
      for (const th of THEME_PRESETS) {
        const opt = el("option", { value: th.id }, th.name);
        if (th.id === state.defaultTheme) opt.selected = true;
        themeSel.appendChild(opt);
      }
      themeSel.addEventListener("change", () => (state.defaultTheme = themeSel.value));
      themeCell.appendChild(themeSel);
      tlRow.appendChild(themeCell);

      const langCell = el("div", {});
      langCell.appendChild(el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)", marginBottom: "0.25rem" } }, t("instance.language")));
      const langSel = el("select", { class: "input" });
      for (const l of [{ id: "en", label: "English" }, { id: "ar", label: "العربية" }]) {
        const o = el("option", { value: l.id }, l.label);
        if (l.id === state.defaultLang) o.selected = true;
        langSel.appendChild(o);
      }
      langSel.addEventListener("change", () => (state.defaultLang = langSel.value));
      langCell.appendChild(langSel);
      tlRow.appendChild(langCell);
      card.appendChild(tlRow);

      const sampleRow = el("label", { style: { display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "1.5rem", cursor: "pointer", fontSize: "0.8125rem" } });
      const sampleCheck = el("input", { type: "checkbox" });
      sampleCheck.checked = state.includeSampleContent;
      sampleCheck.addEventListener("change", () => (state.includeSampleContent = sampleCheck.checked));
      sampleRow.append(sampleCheck, el("span", {}, t("instance.includeSample")));
      card.appendChild(sampleRow);
      // Say what happens next: the single biggest "is this thing broken?"
      // moment in a new instance is finding every category empty.
      card.appendChild(
        el("p", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginTop: "-1rem" } }, t("instance.contentNote"))
      );

      // Nav
      const navRow = el("div", { style: { display: "flex", justifyContent: "space-between" } });
      const prevBtn = el("button", { class: "btn btn-ghost" }, svgIcon("M15 19l-7-7 7-7", 14), t("common.prev"));
      prevBtn.addEventListener("click", () => { state.step = 1; renderStepBar(); renderCurrentStep(); });
      const nextBtn = el("button", { class: "btn btn-primary" }, t("common.next"), svgIcon("M9 5l7 7-7 7", 14));
      nextBtn.addEventListener("click", () => {
        if (!state.targetDir.trim()) { toast(t("instance.err.noDir"), "error"); return; }
        if (!state.siteName.trim()) { toast(t("instance.err.noName"), "error"); return; }
        if (state.enabledEngines.length === 0) { toast(t("instance.err.noEngines"), "error"); return; }
        autofillCloudNames();
        state.step = 3;
        renderStepBar();
        renderCurrentStep();
      });
      navRow.append(prevBtn, nextBtn);
      card.appendChild(navRow);

      stepHost.appendChild(card);
    }

    // ── STEP 3: CLOUDFLARE CONFIGURATION ──────────────────────────────
    function renderStep3Cloud() {
      // Same idempotency note as step 2: the cloud toggle + email radios
      // re-invoke this renderer directly, so it must clear stepHost itself.
      stepHost.innerHTML = "";
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { fontSize: "1.125rem", margin: "0 0 0.5rem" } }, t("instance.cloud.title")));
      card.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", margin: "0 0 0.5rem" } }, t("instance.cloud.intro")));
      card.appendChild(el("p", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "0 0 1.25rem" } }, t("instance.cloud.desc")));

      // Cloud enabled toggle
      const toggleRow = el("label", { style: { display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.5rem", cursor: "pointer", fontWeight: "600" } });
      const chk = el("input", { type: "checkbox" });
      chk.checked = state.cloud.enabled;
      chk.addEventListener("change", () => {
        state.cloud.enabled = chk.checked;
        renderStep3Cloud();
      });
      toggleRow.append(chk, el("span", {}, t("instance.cloud.enableFullStack")));
      card.appendChild(toggleRow);
      card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "1rem" } },
        state.cloud.enabled ? t("instance.cloud.enabledHint") : t("instance.cloud.localOnly")));

      if (state.cloud.enabled) {
        // No-account helper: free signup + login without leaving the wizard.
        const cfHelp = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap", background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", padding: "0.75rem 1rem", marginBottom: "1rem", fontSize: "0.8125rem" } });
        cfHelp.appendChild(el("span", { style: { color: "var(--text-muted)" } }, t("instance.cloud.noAccount")));
        const signupBtn = el("button", { class: "btn btn-sm" }, t("instance.prereqs.createAccount"));
        signupBtn.addEventListener("click", () => invoke("open_external", { url: "https://dash.cloudflare.com/sign-up" }));
        const loginBtn = el("button", { class: "btn btn-sm" }, t("instance.prereqs.login"));
        loginBtn.addEventListener("click", async () => {
          loginBtn.disabled = true;
          try {
            const res = await invoke("install_prerequisite", { name: "cloudflare_auth" });
            toast(res.message || t("toast.saved"), "success");
          } catch (e) {
            toast(t("toast.error", { msg: String(e) }), "error");
          } finally {
            loginBtn.disabled = false;
          }
        });
        cfHelp.append(loginBtn, signupBtn);
        card.appendChild(cfHelp);

        card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "0.75rem" } }, t("instance.cloud.namesAuto")));
        const cloudGrid = el("div", { class: "grid grid-2", style: { marginBottom: "1.25rem" } });
        function field(label, val, set, ph, type = "text") {
          const c = el("div", {});
          c.appendChild(el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)", marginBottom: "0.25rem" } }, label));
          const inp = el("input", { type, class: "input", value: val, placeholder: ph || "" });
          inp.addEventListener("input", () => set(inp.value));
          c.appendChild(inp);
          return c;
        }

        cloudGrid.appendChild(field(t("instance.cloud.projectName"), state.cloud.projectName, (v) => {
          const previous = state.cloud.projectName;
          if (state.cloud.allowedOrigin === `https://${previous}.pages.dev`) state.cloud.allowedOrigin = `https://${v}.pages.dev`;
          state.cloud.projectName = v;
        }, "my-school"));
        cloudGrid.appendChild(field(t("instance.cloud.workerName"), state.cloud.workerName, (v) => state.cloud.workerName = v, "my-school-cloud"));
        cloudGrid.appendChild(field(t("instance.cloud.d1Name"), state.cloud.d1Name, (v) => state.cloud.d1Name = v, "my-school-db"));
        cloudGrid.appendChild(field(t("instance.cloud.r2Name"), state.cloud.r2Name, (v) => state.cloud.r2Name = v, "my-school-content"));
        card.appendChild(cloudGrid);

        // R2 Note banner
        const r2Banner = el(
          "div",
          {
            style: {
              background: "rgba(59, 130, 246, 0.08)",
              border: "1px solid rgba(59, 130, 246, 0.2)",
              borderRadius: "var(--radius-sm)",
              padding: "0.75rem 1rem",
              marginBottom: "1.25rem",
              fontSize: "0.8125rem",
              color: "var(--text-muted)",
            },
          },
          "☁️ " + t("instance.cloud.r2HostingNote")
        );
        card.appendChild(r2Banner);

        // ── R2 account setup guide (bucket creation fails without it) ──
        const r2Btn = el("button", { class: "btn btn-sm", style: { marginBottom: "0.75rem" } }, (state.ui.showR2 ? "▾ " : "▸ ") + t("instance.r2.title"));
        r2Btn.addEventListener("click", () => { state.ui.showR2 = !state.ui.showR2; renderStep3Cloud(); });
        card.appendChild(r2Btn);
        if (state.ui.showR2) {
          const r2Card = el("div", {
            style: {
              background: "var(--surface-2)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "1rem",
              marginBottom: "1.25rem",
            },
          });
          r2Card.appendChild(
            el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.75rem" } }, t("instance.r2.intro"))
          );
          const r2Steps = [1, 2, 3, 4].map((n) => el("li", { style: { marginBottom: "0.35rem" } }, t(`instance.r2.step${n}`)));
          r2Card.appendChild(el("ol", { style: { margin: "0 0 0.75rem 1.25rem", padding: "0", fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.55 } }, r2Steps));
          const r2Row = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" } });
          const r2DashBtn = el("button", { class: "btn btn-sm" }, t("instance.r2.openDash"));
          r2DashBtn.addEventListener("click", () => invoke("open_external", { url: "https://dash.cloudflare.com/" }).catch((e) => toast(t("toast.error", { msg: String(e) }), "error")));
          const r2VerifyBtn = el("button", { class: "btn btn-sm btn-primary" }, t("instance.r2.verify"));
          const r2Out = el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, "");
          r2VerifyBtn.addEventListener("click", async () => {
            r2VerifyBtn.disabled = true;
            r2Out.textContent = "…";
            try {
              const res = await invoke("check_r2_access");
              r2Out.textContent = (res.ok ? "✓ " : "✗ ") + res.message;
              r2Out.style.color = res.ok ? "var(--success)" : "var(--danger)";
            } catch (e) {
              r2Out.textContent = "✗ " + String(e).slice(0, 120);
              r2Out.style.color = "var(--danger)";
            } finally {
              r2VerifyBtn.disabled = false;
            }
          });
          r2Row.append(r2DashBtn, r2VerifyBtn, r2Out);
          r2Card.appendChild(r2Row);
          card.appendChild(r2Card);
        }

        // ── Workers guide (nothing to buy, but the subdomain is worth showing) ──
        const wkBtn = el("button", { class: "btn btn-sm", style: { marginBottom: "0.75rem" } }, (state.ui.showWorkers ? "▾ " : "▸ ") + t("instance.workers.title"));
        wkBtn.addEventListener("click", () => { state.ui.showWorkers = !state.ui.showWorkers; renderStep3Cloud(); });
        card.appendChild(wkBtn);
        if (state.ui.showWorkers) {
          const wkCard = el("div", {
            style: {
              background: "var(--surface-2)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "1rem",
              marginBottom: "1.25rem",
            },
          });
          wkCard.appendChild(
            el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.75rem" } }, t("instance.workers.intro"))
          );
          const wkSteps = [1, 2, 3].map((n) => el("li", { style: { marginBottom: "0.35rem" } }, t(`instance.workers.step${n}`)));
          wkCard.appendChild(el("ol", { style: { margin: "0 0 0.75rem 1.25rem", padding: "0", fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.55 } }, wkSteps));
          const wkRow = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" } });
          const wkDashBtn = el("button", { class: "btn btn-sm" }, t("instance.workers.openDash"));
          wkDashBtn.addEventListener("click", () => invoke("open_external", { url: "https://dash.cloudflare.com/" }).catch((e) => toast(t("toast.error", { msg: String(e) }), "error")));
          wkRow.appendChild(wkDashBtn);
          wkCard.appendChild(wkRow);
          card.appendChild(wkCard);
        }

        // ── Advanced (allowed origin + Turnstile): safe to skip ──
        const advBtn = el("button", { class: "btn btn-sm", style: { marginBottom: "0.75rem" } }, (state.ui.showAdvanced ? "▾ " : "▸ ") + t("instance.cloud.advanced"));
        advBtn.addEventListener("click", () => { state.ui.showAdvanced = !state.ui.showAdvanced; renderStep3Cloud(); });
        card.appendChild(advBtn);
        if (state.ui.showAdvanced) {
          const advGrid = el("div", { class: "grid grid-2", style: { marginBottom: "0.75rem" } });
          advGrid.appendChild(field(t("instance.cloud.allowedOrigin"), state.cloud.allowedOrigin, (v) => state.cloud.allowedOrigin = v, "https://school.pages.dev"));
          advGrid.appendChild(field(t("instance.cloud.turnstileKey"), state.cloud.turnstileSiteKey, (v) => state.cloud.turnstileSiteKey = v, t("instance.cloud.optional")));
          card.appendChild(advGrid);
          // Turnstile setup mini-guide: where the two keys come from.
          const tsGuide = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "1.25rem" } });
          tsGuide.appendChild(el("div", {}, t("instance.ts.hint")));
          const tsSteps = [1, 2, 3].map((n) => el("li", { style: { marginBottom: "0.25rem" } }, t(`instance.ts.step${n}`)));
          tsGuide.appendChild(el("ol", { style: { margin: "0.4rem 0 0.6rem 1.25rem", padding: "0" } }, tsSteps));
          const tsDashBtn = el("button", { class: "btn btn-sm" }, t("instance.ts.openDash"));
          tsDashBtn.addEventListener("click", () => invoke("open_external", { url: "https://dash.cloudflare.com/" }).catch((e) => toast(t("toast.error", { msg: String(e) }), "error")));
          tsGuide.appendChild(tsDashBtn);
          card.appendChild(tsGuide);
        }

        // ── Google Sign-In (optional, collapsed) ──
        const gBtn = el("button", { class: "btn btn-sm", style: { marginBottom: "0.75rem" } }, (state.ui.showGoogle ? "▾ " : "▸ ") + t("instance.google.title") + " · " + t("instance.optional"));
        gBtn.addEventListener("click", () => { state.ui.showGoogle = !state.ui.showGoogle; renderStep3Cloud(); });
        card.appendChild(gBtn);
        if (state.ui.showGoogle) {
          const googleCard = el("div", {
            style: {
              background: "var(--surface-2)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "1rem",
              marginBottom: "1.25rem",
            },
          });
          googleCard.appendChild(
            el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.75rem" } }, t("instance.google.hint"))
          );
          googleCard.appendChild(googleSetupGuide());
          const googleGrid = el("div", { class: "grid grid-2" });
          googleGrid.appendChild(field(t("instance.google.clientId"), state.cloud.googleClientId, (v) => state.cloud.googleClientId = v, "1234567890-abc.apps.googleusercontent.com"));
          googleGrid.appendChild(field(t("instance.google.clientSecret"), state.cloud.googleClientSecret, (v) => state.cloud.googleClientSecret = v, "GOCSPX-…", "password"));
          googleCard.appendChild(googleGrid);
          googleCard.appendChild(
            el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.5rem" } }, t("instance.google.postDeployNote"))
          );
          card.appendChild(googleCard);
        } else {
          card.appendChild(el("div", { style: { height: "0.25rem" } }));
        }

        // ── Email delivery (optional, collapsed) ──
        const eBtn = el("button", { class: "btn btn-sm", style: { marginBottom: "0.75rem" } }, (state.ui.showEmail ? "▾ " : "▸ ") + t("instance.email.title") + " · " + t("instance.optional"));
        eBtn.addEventListener("click", () => { state.ui.showEmail = !state.ui.showEmail; renderStep3Cloud(); });
        card.appendChild(eBtn);
        if (state.ui.showEmail) {
          const emailCard = el("div", {
            style: {
              background: "var(--surface-2)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "1rem",
              marginBottom: "1.25rem",
            },
          });
          emailCard.appendChild(
            el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.75rem" } }, t("instance.email.hint"))
          );
          const radioRow = el("div", { style: { display: "flex", gap: "1.5rem", marginBottom: "0.75rem" } });
          for (const option of [
            { id: "none", label: t("instance.email.none") },
            { id: "gmail", label: t("instance.email.gmail") },
          ]) {
            const radioLabel = el("label", { style: { display: "flex", alignItems: "center", gap: "0.4rem", cursor: "pointer", fontSize: "0.8125rem" } });
            const radio = el("input", { type: "radio", name: "email-provider", checked: state.email.provider === option.id });
            radio.addEventListener("change", () => { state.email.provider = option.id; renderStep3Cloud(); });
            radioLabel.append(radio, el("span", {}, option.label));
            radioRow.appendChild(radioLabel);
          }
          emailCard.appendChild(radioRow);
          if (state.email.provider === "gmail") {
            const eGrid = el("div", { class: "grid grid-2" });
            eGrid.appendChild(field(t("instance.email.gmailAddress"), state.email.gmailUser, (v) => state.email.gmailUser = v, "you@gmail.com"));
            eGrid.appendChild(field(t("instance.email.appPassword"), state.email.gmailAppPassword, (v) => state.email.gmailAppPassword = v, "abcd efgh ijkl mnop", "password"));
            const eName = el("div", { style: { marginTop: "0.75rem" } });
            eName.appendChild(field(t("instance.email.fromName"), state.email.fromName, (v) => state.email.fromName = v, t("instance.email.fromNamePh")));
            eGrid.appendChild(eName);
            emailCard.appendChild(eGrid);
            emailCard.appendChild(
              el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.5rem", lineHeight: 1.6 } }, t("instance.email.appPasswordHint"))
            );
            const bindRow = el("label", { style: { display: "flex", alignItems: "center", gap: "0.5rem", marginTop: "0.75rem", cursor: "pointer", fontSize: "0.75rem", color: "var(--text-muted)" } });
            const bindCheck = el("input", { type: "checkbox" });
            bindCheck.checked = state.email.useServiceBinding;
            bindCheck.addEventListener("change", () => (state.email.useServiceBinding = bindCheck.checked));
            bindRow.append(bindCheck, el("span", {}, t("instance.email.binding")));
            emailCard.appendChild(bindRow);
            emailCard.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.35rem", lineHeight: 1.6 } }, t("term.binding")));
          }
          card.appendChild(emailCard);
        }
      }

      // Nav
      const navRow = el("div", { style: { display: "flex", justifyContent: "space-between" } });
      const prevBtn = el("button", { class: "btn btn-ghost" }, svgIcon("M15 19l-7-7 7-7", 14), t("common.prev"));
      prevBtn.addEventListener("click", () => { state.step = 2; renderStepBar(); renderCurrentStep(); });
      const nextBtn = el("button", { class: "btn btn-primary" }, state.cloud.enabled ? t("instance.deployBtn") : t("instance.generate"), svgIcon("M13 10V3L4 14h7v7l9-11h-7z", 14));
      nextBtn.addEventListener("click", () => {
        const requiredCloudPrereqs = ["node", "wrangler", "cloudflare_auth"];
        const missingCloudPrereq = requiredCloudPrereqs.some((name) => !(state.prereqReport?.items || []).find((item) => item.name === name)?.satisfied);
        if (state.cloud.enabled && missingCloudPrereq) {
          toast(t("instance.prereqs.warnMissing"), "error");
          state.step = 1;
          renderStepBar();
          renderCurrentStep();
          return;
        }
        if (state.cloud.enabled) {
          const resourceNames = [state.cloud.projectName, state.cloud.workerName, state.cloud.d1Name, state.cloud.r2Name];
          // Cloudflare requires these names to be lowercase. A case-INSENSITIVE check
          // let "MySchool-Cloud" pass here, which the generator then sanitised to
          // lowercase — and the deploy pipeline rewrote the file back to the raw
          // mixed-case value, so wrangler rejected it at the very last step.
          if (resourceNames.some((name) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name.trim()))) {
            toast(t("instance.err.cloudName"), "error");
            return;
          }
          try {
            const origin = new URL(state.cloud.allowedOrigin.trim());
            if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || (origin.pathname !== "/" && origin.pathname !== "")) throw new Error("invalid origin");
          } catch {
            toast(t("instance.err.origin"), "error");
            return;
          }
        }
        state.step = 4;
        renderStepBar();
        renderCurrentStep();
        startDeployPipeline();
      });
      navRow.append(prevBtn, nextBtn);
      card.appendChild(navRow);

      stepHost.appendChild(card);
    }

    // ── STEP 4: DEPLOY PIPELINE & EXECUTION ───────────────────────────
    function renderStep4Deploy() {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { fontSize: "1.125rem", margin: "0 0 0.5rem" } }, t("instance.pipeline.title")));
      card.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", margin: "0 0 1.25rem" } }, t("instance.pipeline.desc")));

      // Pipeline progress status
      const pipeBox = el("div", { id: "pipeline-status-box", style: { marginBottom: "1rem" } });
      card.appendChild(pipeBox);

      // Terminal Log output
      const term = el("div", {
        id: "pipeline-terminal",
        style: {
          background: "#0d1117",
          color: "#c9d1d9",
          borderRadius: "var(--radius-sm)",
          padding: "1rem",
          fontFamily: "var(--font-mono)",
          fontSize: "0.75rem",
          maxHeight: "280px",
          overflowY: "auto",
          marginBottom: "1.25rem",
        },
      });
      card.appendChild(term);

      const navRow = el("div", { id: "deploy-nav-row", style: { display: "flex", justifyContent: "flex-end", gap: "0.5rem" } });
      if (state.provisioning === "failed") {
        const retryBtn = el("button", { class: "btn" }, t("instance.retryDeploy"));
        retryBtn.addEventListener("click", () => startDeployPipeline());
        const editBtn = el("button", { class: "btn btn-ghost" }, t("instance.editSetup"));
        editBtn.addEventListener("click", () => { state.step = 3; renderStepBar(); renderCurrentStep(); });
        navRow.append(retryBtn, editBtn);
      }
      const finishBtn = el("button", { class: "btn btn-primary", id: "pipeline-finish-btn", disabled: state.provisioning !== "succeeded" && !(!state.cloud.enabled && state.provisioning === "idle") }, t("instance.viewActions"), svgIcon("M9 5l7 7-7 7", 14));
      finishBtn.addEventListener("click", () => {
        state.step = 5;
        renderStepBar();
        renderCurrentStep();
      });
      navRow.appendChild(finishBtn);
      card.appendChild(navRow);

      stepHost.appendChild(card);
    }

    async function startDeployPipeline() {
      state.provisioning = "running";
      const term = document.getElementById("pipeline-terminal");
      const pipeBox = document.getElementById("pipeline-status-box");
      const finishBtn = document.getElementById("pipeline-finish-btn");

      function addLog(msg, color = "#c9d1d9") {
        if (!term) return;
        const line = el("div", { style: { color, marginBottom: "0.2rem" } }, msg);
        term.appendChild(line);
        term.scrollTop = term.scrollHeight;
      }

      addLog(t("instance.log.scaffolding"), "#58a6ff");
      try {
        const genOpts = {
          targetDir: state.targetDir,
          siteName: state.siteName,
          shortName: state.shortName || state.siteName,
          tagline: state.tagline || "Medical Platform",
          githubRepo: state.githubRepo,
          organisation: state.organisation || "Osler",
          supportEmail: state.supportEmail || "",
          siteUrl: state.siteUrl || "",
          enabledEngines: state.enabledEngines,
          defaultTheme: state.defaultTheme,
          defaultLang: state.defaultLang,
          includeSampleContent: state.includeSampleContent,
          emailEnabled: state.email.provider === "gmail",
          cloud: state.cloud.enabled ? state.cloud : null,
        };

        const res = state.result || await invoke("generate_instance", { opts: genOpts });
        state.result = res;
        if (!state.result?.reused) addLog(t("instance.log.scaffolded", { count: String(res.files?.length || 0), dir: state.targetDir }), "#3fb950");

        if (state.cloud.enabled) {
          // Dependencies first: the build step needs the instance's own
          // node_modules, and a fresh scaffold has none. Abort here with a
          // clear message instead of failing midway through the deploy.
          addLog(t("instance.log.installingDeps"), "#58a6ff");
          try {
            const inst = await invoke("install_project_dependencies", { targetDir: state.targetDir });
            addLog(inst.skipped ? t("instance.log.depsPresent") : t("instance.log.depsInstalled"), "#3fb950");
          } catch (err) {
            state.provisioning = "failed";
            addLog(t("instance.log.depsFailed", { msg: String(err) }), "#f85149");
            toast(t("toast.error", { msg: String(err) }), "error");
            renderCurrentStep();
            return;
          }
          addLog(t("instance.log.cloudInit"), "#58a6ff");
          const depRes = await invoke("deploy_cloudflare_full_stack", {
            targetDir: state.targetDir,
            origin: state.cloud.allowedOrigin || "http://localhost:3000",
            project: state.cloud.projectName,
            workerUrl: state.cloud.workerUrl || null,
            workerName: state.cloud.workerName,
            d1: state.cloud.d1Name,
            r2: state.cloud.r2Name,
          });
          addLog(t("instance.log.pipelineTriggered", { name: String(depRes.pipeline) }), "#3fb950");

          // Poll deploy logs
          pollDeployStatus(addLog, finishBtn);
        } else {
          addLog(`📦 [2/3] ${t("instance.installingDeps")}`, "#58a6ff");
          try {
            await invoke("install_project_dependencies", { targetDir: state.targetDir });
            addLog(`✓ ${t("instance.depsInstalled")}`, "#3fb950");
          } catch (err) {
            state.provisioning = "failed";
            addLog(t("instance.log.depsFailed", { msg: String(err) }), "#f85149");
            toast(t("toast.error", { msg: String(err) }), "error");
            renderCurrentStep();
            return;
          }
          state.provisioning = "succeeded";
          addLog(t("instance.log.localReadyShort"), "#3fb950");
          // Pages publishes out/, which only exists after a build. Running it
          // here means the Deploy Pages button can never publish nothing — or
          // publish a stale out/ from an earlier build.
          addLog(`🔨 [3/4] ${t("instance.building")}`, "#58a6ff");
          try {
            await invoke("build_project", { targetDir: state.targetDir });
            // The build runs in the background; log the outcome as it lands.
            const buildWatch = setInterval(async () => {
              const st = await invoke("deploy_status").catch(() => null);
              if (!st || st.running) return;
              clearInterval(buildWatch);
              if (st.success) {
                addLog("✓ " + t("instance.buildDone"), "#3fb950");
              } else {
                state.provisioning = "failed";
                addLog(`✗ ${String(st.error || t("toast.error", { msg: "" })).slice(0, 200)}`, "#f85149");
                renderCurrentStep();
              }
            }, 1200);
          } catch (err) {
            state.provisioning = "failed";
            addLog(t("instance.log.buildFailed", { msg: String(err) }), "#f85149");
            toast(t("toast.error", { msg: String(err) }), "error");
            renderCurrentStep();
            return;
          }
          if (finishBtn) finishBtn.disabled = false;
          addLog(`✓ [4/4] ${t("instance.localReady")}`, "#3fb950");
        }
      } catch (err) {
        state.provisioning = "failed";
        addLog(t("instance.log.genFailed", { msg: String(err) }), "#f85149");
        toast(t("toast.error", { msg: String(err) }), "error");
        renderCurrentStep();
      }
    }

    function pollDeployStatus(addLog, finishBtn) {
      let pollCount = 0;
      // Clear any previous deploy poller so navigating mid-deploy never
      // leaves two timers appending to the same log (Apple-design: every
      // animation/loop must be interruptible and re-targetable).
      if (state.deployTimer) { try { clearInterval(state.deployTimer); } catch {} }
      const timer = setInterval(async () => {
        pollCount++;
        try {
          const st = await invoke("deploy_status");
          if (st.logs && st.logs.length > state.deployLogs.length) {
            for (let i = state.deployLogs.length; i < st.logs.length; i++) {
              const l = st.logs[i];
              const c = l.stream === "error" ? "#f85149" : l.stream === "success" ? "#3fb950" : l.stream === "warn" ? "#d29922" : "#c9d1d9";
              addLog(l.text, c);
            }
            state.deployLogs = st.logs;
          }
          if (!st.running) {
            clearInterval(timer); if (state.deployTimer === timer) state.deployTimer = null;
            if (st.success) {
              try {
                await invoke("set_project_root", { root: state.targetDir });
                const config = await invoke("read_config");
                state.cloud.workerUrl = config?.cloud?.apiUrl || "";
                if (!state.cloud.workerUrl) throw new Error(t("instance.workerUrlMissing"));
              } catch (e) {
                state.provisioning = "failed";
                addLog(`✗ ${String(e)}`, "#f85149");
                toast(t("toast.error", { msg: String(e) }), "error");
                renderCurrentStep();
                return;
              }
              state.provisioning = "succeeded";
              addLog(t("instance.log.stackDone"), "#3fb950");
              toast(t("instance.deployComplete"), "success");
              // Post-deploy setup: the Worker is live, so optional secrets
              // collected in step 3 (Google OAuth) can be written now.
              try {
                if (state.cloud.enabled && state.cloud.googleClientId.trim() && state.cloud.googleClientSecret.trim()) {
                  addLog(t("instance.log.writingSecrets"), "#58a6ff");
                  await invoke("setup_write_secrets", {
                    targetDir: state.targetDir,
                    secrets: [
                      { name: "GOOGLE_CLIENT_ID", value: state.cloud.googleClientId },
                      { name: "GOOGLE_CLIENT_SECRET", value: state.cloud.googleClientSecret },
                    ],
                  });
                  state.cloud.googleConfigured = true;
                  addLog(t("instance.log.googleReady"), "#3fb950");
                }
              } catch (e) {
                addLog(`⚠️ ${t("instance.google.saveFailed")}: ${String(e)}`, "#d29922");
              }
              // Email delivery: deploy the Gmail relay worker and wire it to
              // the main Worker (EMAIL_WORKER_URL/TOKEN secrets).
              if (state.email.provider === "gmail") {
                if (!state.email.gmailUser.trim() || !state.email.gmailAppPassword.trim()) {
                  addLog(`⚠️ ${t("instance.email.missing")}`, "#d29922");
                } else {
                  try {
                    addLog(t("instance.log.emailWorker"), "#58a6ff");
                    const appOrigin = state.cloud.allowedOrigin;
                    const res = await invoke("deploy_email_worker", {
                      targetDir: state.targetDir,
                      setup: {
                        gmailUser: state.email.gmailUser.trim(),
                        gmailAppPassword: state.email.gmailAppPassword.trim(),
                        fromName: state.email.fromName.trim() || null,
                        appOrigin,
                        d1Name: state.cloud.d1Name || "osler-cloud",
                        useServiceBinding: !!state.email.useServiceBinding,
                      },
                    });
                    state.email.url = res.url;
                    addLog(t("instance.log.relayLive", { url: String(res.url), sender: String(res.relay_sender) }), "#3fb950");
                    addLog(res.mode === "binding"
                      ? `✅ Main Worker rewired over the private service binding (APP_ORIGIN=${appOrigin}) — send a test mail from Admin → Email`
                      : `✅ Main Worker wired to the relay over HTTPS (APP_ORIGIN=${appOrigin}) — send a test mail from Admin → Email`, "#3fb950");
                    for (const w of res.warnings || []) addLog(`⚠️ ${w}`, "#d29922");
                  } catch (e) {
                    addLog(`⚠️ ${t("instance.email.deployFailed")}: ${String(e)}`, "#d29922");
                  }
                }
              }
            } else {
              state.provisioning = "failed";
              addLog(`✗ ${t("instance.deployFailed")}: ${st.error || t("instance.deployUnknownFailure")}`, "#f85149");
              toast(t("instance.deployFailed"), "error");
              renderCurrentStep();
              return;
            }
            if (finishBtn) finishBtn.disabled = false;
          }
        } catch (e) {
          if (pollCount > 10) { clearInterval(timer); if (state.deployTimer === timer) state.deployTimer = null; }
        }
      }, 1000);
      state.deployTimer = timer;
    }

    // ── STEP 5: READY & ACTIONS ───────────────────────────────────────
    function renderStep5Ready() {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { fontSize: "1.25rem", margin: "0 0 0.5rem", color: "var(--success)" } }, "🎉 " + t("instance.ready.title")));
      card.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", margin: "0 0 1.25rem" } }, t("instance.ready.desc")));

      // Summary details
      const summaryGrid = el("div", { style: { background: "var(--surface-2)", borderRadius: "var(--radius-sm)", padding: "1rem", marginBottom: "1.5rem" } });
      summaryGrid.appendChild(el("div", { style: { fontSize: "0.8125rem", marginBottom: "0.4rem" } }, `📁 Location: ${state.targetDir}`));
      let workerUrl = `https://${state.cloud.workerName || "osler-cloud"}.workers.dev`;
      if (state.cloud.enabled) {
        workerUrl = state.cloud.workerUrl || workerUrl;
        summaryGrid.appendChild(el("div", { style: { fontSize: "0.8125rem", marginBottom: "0.4rem" } }, `🌐 Pages Project: https://${state.cloud.projectName}.pages.dev`));
        summaryGrid.appendChild(el("div", { style: { fontSize: "0.8125rem" } }, `⚡ Worker: ${workerUrl}`));
        if (state.email.provider === "gmail" && state.email.url) {
          summaryGrid.appendChild(el("div", { style: { fontSize: "0.8125rem" } }, `📧 Email relay: ${state.email.url}`));
        }
      }
      card.appendChild(summaryGrid);

      // ── Finish setup (cloud instances) ──
      if (state.cloud.enabled) {
        const setupCard = el("div", {
          style: {
            background: "var(--surface-2)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-sm)",
            padding: "1rem",
            marginBottom: "1.5rem",
          },
        });
        setupCard.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.875rem", marginBottom: "0.75rem" } }, "🧭 " + t("instance.setup.title")));

        // 1) Health check
        const healthRow = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.75rem" } });
        const healthBtn = el("button", { class: "btn btn-sm" }, t("instance.setup.checkHealth"));
        const healthOut = el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, "");
        healthBtn.addEventListener("click", async () => {
          healthOut.textContent = "…";
          healthOut.style.color = "var(--text-muted)";
          try {
            const res = await invoke("setup_check_health", { workerUrl });
            state.health = res;
            healthOut.textContent = res.ok ? `✓ ${t("instance.setup.healthy")}` : `✗ ${res.status}`;
            healthOut.style.color = res.ok ? "var(--success)" : "var(--danger)";
          } catch (e) {
            state.health = { ok: false };
            healthOut.textContent = `✗ ${String(e).slice(0, 80)}`;
            healthOut.style.color = "var(--danger)";
          }
        });
        healthRow.append(healthBtn, healthOut);
        setupCard.appendChild(healthRow);

        // 2) Google Sign-In (if not already configured during deploy)
        if (!state.cloud.googleConfigured) {
          const gLabel = (txt) => el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)", margin: "0.6rem 0 0.25rem" } }, txt);
          setupCard.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.8125rem" } }, "🔐 " + t("instance.google.title")));
          setupCard.appendChild(googleSetupGuide(`${workerUrl}/v1/auth/google/callback`));
          const gId = el("input", { type: "text", class: "input", value: state.cloud.googleClientId, placeholder: "…apps.googleusercontent.com", style: { marginBottom: "0.5rem" } });
          const gSecret = el("input", { type: "text", class: "input", value: state.cloud.googleClientSecret, placeholder: "GOCSPX-…" });
          setupCard.append(gLabel(t("instance.google.clientId")), gId, gLabel(t("instance.google.clientSecret")), gSecret);
          const gSave = el("button", { class: "btn btn-sm", style: { marginTop: "0.6rem" } }, t("instance.google.save"));
          const gOut = el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginLeft: "0.5rem" } }, "");
          gSave.addEventListener("click", async () => {
            if (!gId.value.trim() || !gSecret.value.trim()) { toast(t("instance.google.missing"), "error"); return; }
            gOut.textContent = "…";
            try {
              await invoke("setup_write_secrets", {
                targetDir: state.targetDir,
                secrets: [
                  { name: "GOOGLE_CLIENT_ID", value: gId.value.trim() },
                  { name: "GOOGLE_CLIENT_SECRET", value: gSecret.value.trim() },
                ],
              });
              state.cloud.googleConfigured = true;
              gOut.textContent = "✓ " + t("instance.setup.saved");
              gOut.style.color = "var(--success)";
              toast(t("instance.setup.googleDone"), "success");
            } catch (e) {
              gOut.textContent = "✗ " + String(e).slice(0, 80);
              gOut.style.color = "var(--danger)";
            }
          });
          setupCard.append(gSave, gOut);
        }

        // 2b) Turnstile bot protection secret (site key already saved at
        // generation when provided — the secret can only be set post-deploy).
        {
          const tsLabel = (txt) => el("div", { style: { fontSize: "0.6875rem", textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-muted)", margin: "0.6rem 0 0.25rem" } }, txt);
          setupCard.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.8125rem" } }, "🛡️ " + t("instance.turnstile.title")));
          setupCard.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.25rem" } }, t("instance.turnstile.hint")));
          const tsSecret = el("input", { type: "password", class: "input", placeholder: "0x4AAAAAA-…" });
          setupCard.append(tsLabel(t("instance.turnstile.secret")), tsSecret);
          const tsSave = el("button", { class: "btn btn-sm", style: { marginTop: "0.6rem" } }, t("instance.turnstile.save"));
          const tsOut = el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginLeft: "0.5rem" } }, "");
          tsSave.addEventListener("click", async () => {
            if (!tsSecret.value.trim()) { toast(t("instance.turnstile.missing"), "error"); return; }
            tsOut.textContent = "…";
            tsSave.disabled = true;
            try {
              // The Worker reads TURNSTILE_ENABLED as a flag, so the secret
              // alone leaves it switched off while the app still asks for a
              // challenge. Flag, secret and redeploy have to move together.
              await invoke("setup_set_turnstile", {
                targetDir: state.targetDir,
                enabled: true,
                secret: tsSecret.value.trim(),
              });
              tsSecret.value = "";
              tsOut.textContent = "✓ " + t("instance.setup.saved");
              tsOut.style.color = "var(--success)";
              toast(t("instance.turnstile.done"), "success");
            } catch (e) {
              tsOut.textContent = "✗ " + String(e).slice(0, 120);
              tsOut.style.color = "var(--danger)";
              toast(t("toast.error", { msg: String(e) }), "error");
            } finally {
              tsSave.disabled = false;
            }
          });
          setupCard.append(tsSave, tsOut);
        }

        // 3) First administrator. The owner creates a COMPLETE account here — the
        // same fields the sign-up page asks for — and the app registers it
        // through the instance's own API, then stamps it verified and admin.
        // Previously this was "register in the browser, then type the username
        // here to promote", which split one job across two screens and left the
        // owner hunting for a promote box after signing up.
        setupCard.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.8125rem", margin: "0.75rem 0 0.25rem" } }, "👤 " + t("instance.admin.title")));
        setupCard.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.5rem" } }, t("instance.admin.hint")));
        const adminGrid = el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.5rem", marginBottom: "0.5rem" } });
        const aUser = el("input", { type: "text", class: "input", value: state.adminUsername, placeholder: t("instance.admin.username"), autocomplete: "username" });
        const aName = el("input", { type: "text", class: "input", placeholder: t("instance.admin.displayName"), autocomplete: "name" });
        const aEmail = el("input", { type: "email", class: "input", placeholder: t("instance.admin.email"), autocomplete: "email" });
        const aPass = el("input", { type: "password", class: "input", placeholder: t("instance.admin.password"), autocomplete: "new-password" });
        aUser.addEventListener("input", () => state.adminUsername = aUser.value);
        adminGrid.append(aUser, aName, aEmail, aPass);
        setupCard.appendChild(adminGrid);
        setupCard.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", lineHeight: 1.5, marginBottom: "0.5rem" } }, t("instance.admin.passwordRule")));
        const adminRow = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center" } });
        const adminBtn = el("button", { class: "btn btn-sm btn-primary" }, t("instance.admin.create"));
        const adminOut = el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, "");
        adminBtn.addEventListener("click", async () => {
          const username = aUser.value.trim();
          const password = aPass.value;
          if (!username || !password) { toast(t("instance.admin.missing"), "error"); return; }
          adminBtn.disabled = true;
          adminOut.textContent = "…";
          try {
            const res = await invoke("setup_create_admin", {
              targetDir: state.targetDir,
              d1Name: state.cloud.d1Name || "osler-cloud",
              workerUrl: state.cloud.workerUrl,
              origin: state.cloud.allowedOrigin || state.cloud.workerUrl,
              username,
              email: aEmail.value.trim(),
              displayName: aName.value.trim(),
              password,
            });
            // Never leave the password sitting in the form after it is used.
            aPass.value = "";
            adminOut.textContent = "✓ " + t("instance.admin.done", { name: res.username });
            adminOut.style.color = "var(--success)";
            adminBtn.disabled = true;
            toast(t("instance.admin.done", { name: res.username }), "success");
          } catch (e) {
            adminOut.textContent = "✗ " + String(e).slice(0, 160);
            adminOut.style.color = "var(--danger)";
            toast(t("toast.error", { msg: String(e) }), "error");
            adminBtn.disabled = false;
          }
        });
        adminRow.append(adminBtn, adminOut);
        setupCard.appendChild(adminRow);

        card.appendChild(setupCard);
      }

      // Direct Deploy & Management Actions
      card.appendChild(el("div", { class: "label", style: { marginBottom: "0.6rem" } }, t("instance.quickActions")));
      const actionRow = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "1.5rem" } });

      if (state.cloud.enabled) {
        const openSiteBtn = el("button", { class: "btn btn-sm btn-primary" }, t("instance.openSite"));
        openSiteBtn.addEventListener("click", () => invoke("open_external", { url: state.cloud.allowedOrigin || `https://${state.cloud.projectName}.pages.dev` }));
        actionRow.appendChild(openSiteBtn);
      }

      // Redeploying only makes sense for an instance that was actually deployed to
      // Cloudflare. Offering it for a local-only instance published into
      // whatever Pages project the template happened to name — so the button is
      // gated on the same condition as the rest of the cloud actions.
      if (state.cloud.enabled) {
        const deployPagesBtn = el("button", { class: "btn btn-sm btn-primary" }, svgIcon("M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5", 14), t("instance.redeploy.pages"));
        deployPagesBtn.addEventListener("click", async () => {
          try {
            await invoke("set_project_root", { root: state.targetDir });
            await invoke("deploy_pages_cli");
            toast(t("instance.redeploy.pagesStarted"), "success");
          } catch (e) {
            toast(t("toast.error", { msg: String(e) }), "error");
          }
        });
        actionRow.appendChild(deployPagesBtn);

        const deployWorkerBtn = el("button", { class: "btn btn-sm btn-primary" }, svgIcon("M13 10V3L4 14h7v7l9-11h-7z", 14), t("instance.redeploy.worker"));
        deployWorkerBtn.addEventListener("click", async () => {
          try {
            await invoke("set_project_root", { root: state.targetDir });
            await invoke("deploy_worker_cli");
            toast(t("instance.redeploy.workerStarted"), "success");
          } catch (e) {
            toast(t("toast.error", { msg: String(e) }), "error");
          }
        });
        actionRow.appendChild(deployWorkerBtn);
      }

      const switchBtn = el("button", { class: "btn btn-sm" }, t("instance.result.switchProject"));
      switchBtn.addEventListener("click", async () => {
        try {
          await invoke("set_project_root", { root: state.targetDir });
          try { localStorage.setItem("osler-admin-project-root", state.targetDir); } catch {}
          await window.OslerAdmin.refreshProjectState();
          toast(t("project.state.connected"), "success");
          window.OslerAdmin.navigate("dashboard");
        } catch (e) {
          toast(t("toast.error", { msg: String(e) }), "error");
        }
      });
      actionRow.appendChild(switchBtn);

      const openDirBtn = el("button", { class: "btn btn-sm" }, t("instance.result.openDir"));
      openDirBtn.addEventListener("click", () => {
        invoke("open_external", { url: state.targetDir });
      });
      actionRow.appendChild(openDirBtn);

      card.appendChild(actionRow);
      stepHost.appendChild(card);
    }
  };
})();
