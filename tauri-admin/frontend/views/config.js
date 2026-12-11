// views/config.js — osler.config.json editor.
//
// A structured editor for the project's osler.config.json file. Surfaces
// every section of the config schema with form-style controls:
//   - Site identity (name, short name, tagline, github repo, organisation,
//     support email, site URL)
//   - Engine plugins (toggle enabled + override label/singular/color/icon)
//   - Themes (default + custom palette editor)
//   - Defaults (landing view, language, quiz, AI, sync)
//   - Cloud (enabled, Worker URL, Turnstile key, sync scopes)
//   - Email (master on/off switch; relay wiring lives in Cloud services)
//   - Curriculum (courses → lectures with dates, links + to-dos that students
//     import into the study tracker)
//   - Wizard state (read-only status strip)
//
// Also includes a raw JSON tab for power users who want to edit the file
// directly. Save writes via the Tauri backend's `write_config` command.

(function () {
  "use strict";

  const { invoke, toast, helpers, requireProject } = window.OslerAdmin;
  const { el, svgIcon, escapeHtml, t } = helpers;

  const ENGINES = [
    { id: "quiz",      label: "Quiz",           defaultLabel: "Quiz",           defaultColor: "oklch(0.62 0.16 250)", defaultIcon: "clipboard" },
    { id: "bank",      label: "Bank",           defaultLabel: "Question Bank",  defaultColor: "oklch(0.58 0.14 245)", defaultIcon: "book" },
    { id: "written",   label: "Written",        defaultLabel: "Written",        defaultColor: "oklch(0.78 0.16 80)",  defaultIcon: "pen-tool" },
    { id: "flashcard", label: "Flashcards",     defaultLabel: "Flashcards",     defaultColor: "oklch(0.7 0.18 145)",  defaultIcon: "layers" },
    { id: "osce",      label: "OSCE",           defaultLabel: "OSCE",           defaultColor: "oklch(0.7 0.2 16)",    defaultIcon: "activity" },
    { id: "library",   label: "Library",        defaultLabel: "Library",        defaultColor: "oklch(0.65 0.15 280)", defaultIcon: "book-open" },
    { id: "video",     label: "Videos",         defaultLabel: "Videos",         defaultColor: "oklch(0.68 0.18 195)", defaultIcon: "video" },
    { id: "exam",      label: "Exams",          defaultLabel: "Exams",          defaultColor: "oklch(0.62 0.2 25)",   defaultIcon: "file-badge" },
  ];

  const VIEW_OPTIONS = [
    "dashboard", "learn", "library", "qbank", "flashcards", "osce", "videos", "profile", "settings",
  ];

  const QUIZ_METHODS = ["network", "qr", "file"];

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.config = async function (view) {
    const wrap = el("div", { class: "view osler-fade-in" });
    wrap.appendChild(el("div", { class: "view-header" },
      el("div", {},
        el("h1", {}, t("config.title")),
        el("p", { class: "subtitle" }, t("config.subtitle"))
      )
    ));

    if (!requireProject()) {
      view.appendChild(wrap);
      return;
    }

    // Config state — the in-memory mirror of osler.config.json.
    let cfg = null;
    let dirty = false;
    let activeTab = "site"; // site | engines | themes | defaults | cloud | email | raw

    // Load existing config (or default skeleton if missing).
    let configBroken = false;
    try {
      cfg = await invoke("read_config");
    } catch (e) {
      // Two very different failures land here: "no config file yet" (fine,
      // start from defaults) and "the file exists but is not valid JSON"
      // (anything we save now would DESTROY the owner's branding, engines,
      // themes and cloud wiring with no way back). So the second case loads the
      // editor read-only instead of silently offering a fresh skeleton to
      // overwrite.
      // read_config only succeeds when the file exists AND parses. Every
      // failure except the explicit "not found" sentinel means the owner's
      // file is present but unusable — never offer to overwrite it.
      configBroken = !/Config file not found/i.test(String(e));
      cfg = {
        schemaVersion: 1,
        site: {
          name: "Osler", shortName: "Osler", tagline: "Medical Study Platform",
          githubRepo: "https://github.com/eyad-elghareeb/osler", organisation: "Osler Team",
        },
        engines: Object.fromEntries(ENGINES.map((e) => [e.id, { enabled: true }])),
        themes: { default: "dark", custom: [] },
        defaults: {
          view: "dashboard",
          language: { ui: "en", content: "all" },
          quiz: { questionCount: 10, secondsPerQuestion: 60, tutorMode: false, shuffle: true },
          ai: { model: "gemini-3.5-flash-lite", enabled: true, temperature: 0.4 },
          sync: { method: "network", defaultRoom: "osler-default" },
        },
        cloud: {
          enabled: false,
          apiUrl: "",
          syncQbank: true,
          syncFlashcards: true,
          syncContent: true,
        },
        email: { enabled: true },
        wizard: { completed: false, version: 1 },
      };
      toast(configBroken ? t("config.unreadableHint") : t("config.noConfigLoaded"), configBroken ? "error" : "info");
    }

    // Normalise: older files may predate the cloud/email sections (or carry
    // a partial defaults tree). Fill gaps from schema defaults so every tab
    // renders — never crash on a missing section.
    (function normalise() {
      cfg.site = cfg.site || {};
      cfg.engines = cfg.engines || {};
      cfg.themes = cfg.themes || { default: "dark", custom: [] };
      if (!Array.isArray(cfg.themes.custom)) cfg.themes.custom = [];
      cfg.curriculum = cfg.curriculum && typeof cfg.curriculum === "object" ? cfg.curriculum : { courses: [] };
      if (!Array.isArray(cfg.curriculum.courses)) cfg.curriculum.courses = [];
      // The nested tree and tracks are owned by the R2 curriculum doc and the
      // web admin's Curriculum editor. Never drop them when saving a config —
      // the legacy flat courses editor below only touches `courses`.
      if (!Array.isArray(cfg.curriculum.tree)) cfg.curriculum.tree = [];
      if (!Array.isArray(cfg.curriculum.tracks)) cfg.curriculum.tracks = [];
      cfg.defaults = cfg.defaults || {};
      cfg.defaults.language = cfg.defaults.language || { ui: "en", content: "all" };
      cfg.defaults.quiz = cfg.defaults.quiz || { questionCount: 10, secondsPerQuestion: 60, tutorMode: false, shuffle: true };
      cfg.defaults.ai = cfg.defaults.ai || { model: "gemini-3.5-flash-lite", enabled: true, temperature: 0.4 };
      cfg.defaults.sync = cfg.defaults.sync || { method: "network", defaultRoom: "osler-default" };
      cfg.cloud = cfg.cloud || { enabled: false, apiUrl: "", syncQbank: true, syncFlashcards: true, syncContent: true };
      if (cfg.cloud.syncQbank == null) cfg.cloud.syncQbank = true;
      if (cfg.cloud.syncFlashcards == null) cfg.cloud.syncFlashcards = true;
      if (cfg.cloud.syncContent == null) cfg.cloud.syncContent = true;
      cfg.email = cfg.email || { enabled: true };
      cfg.wizard = cfg.wizard || { completed: false, version: 1 };
    })();

    // Where the "this file could not be parsed" warning is mounted.
    const resultHost = el("div");
    if (configBroken) {
      resultHost.appendChild(
        el("div", { class: "card", style: { padding: "1rem", border: "1px solid var(--danger)", marginBottom: "1rem" } },
          el("div", { style: { color: "var(--danger)", fontWeight: "600", marginBottom: "0.35rem" } }, t("config.unreadableTitle")),
          el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("config.unreadableHint"))
        )
      );
    }

    // ── Tab bar ─────────────────────────────────────────────────────
    const tabBar = el("div", { style: { display: "flex", gap: "0.25rem", borderBottom: "1px solid var(--border)", marginBottom: "1rem", flexWrap: "wrap" } });
    const tabs = [
      { id: "site",     label: t("config.tab.site") },
      { id: "engines",  label: t("config.tab.engines") },
      { id: "themes",   label: t("config.tab.themes") },
      { id: "defaults", label: t("config.tab.defaults") },
      { id: "cloud",    label: t("config.tab.cloud") },
      { id: "email",    label: t("config.tab.email") },
      { id: "curriculum", label: t("config.tab.curriculum") },
      { id: "raw",      label: t("config.tab.raw") },
    ];
    tabs.forEach((tab) => {
      const btn = el("button", {
        class: "config-tab",
        style: {
          padding: "0.5rem 0.875rem",
          background: "transparent",
          border: "none",
          borderBottom: activeTab === tab.id ? "2px solid var(--primary)" : "2px solid transparent",
          color: activeTab === tab.id ? "var(--primary)" : "var(--text-muted)",
          cursor: "pointer",
          fontSize: "0.8125rem",
          fontWeight: "600",
        },
        onClick: () => { activeTab = tab.id; renderTabs(); renderBody(); },
      }, tab.label);
      tabBar.appendChild(btn);
    });
    wrap.appendChild(resultHost);
    wrap.appendChild(tabBar);

    function renderTabs() {
      tabBar.querySelectorAll(".config-tab").forEach((btn, i) => {
        const id = tabs[i].id;
        btn.style.borderBottom = activeTab === id ? "2px solid var(--primary)" : "2px solid transparent";
        btn.style.color = activeTab === id ? "var(--primary)" : "var(--text-muted)";
      });
    }

    // ── Body container ──────────────────────────────────────────────
    const body = el("div", {});
    // Read-only setup-wizard status strip (schemaVersion + completion state).
    (function wizardStrip() {
      const w = cfg.wizard || {};
      const done = !!w.completed;
      const strip = el("div", {
        style: {
          display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap",
          fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "1rem",
          padding: "0.5rem 0.75rem", background: "var(--surface-2)",
          border: "1px solid var(--border)", borderRadius: "var(--radius-sm)",
        },
      });
      const dot = el("span", {
        style: {
          width: "8px", height: "8px", borderRadius: "50%",
          background: done ? "var(--success)" : "var(--warning)",
        },
      });
      strip.appendChild(dot);
      const stripText = el("span", {},
        (done ? t("config.wizard.done") : t("config.wizard.pendingPlain")) +
        (w.completedAt ? " · " + w.completedAt : "")
      );
      strip.appendChild(stripText);
      // The file's own version, kept visible but second: he never needs it to
      // finish setup, and a version number alone tells him nothing.
      strip.appendChild(el("span", { style: { color: "var(--text-muted)", fontSize: "0.75rem", marginInlineStart: "0.5rem" } },
        t("config.wizard.schema", { version: String(cfg.schemaVersion ?? 1) })));
      if (!done) {
        const finish = el("button", { class: "btn btn-sm", style: { marginInlineStart: "0.75rem" }, type: "button" }, t("config.wizard.finish"));
        finish.addEventListener("click", () => {
          window.__oslerStartTab = "wizard";
          window.OslerAdmin.navigate("start");
        });
        strip.appendChild(finish);
      }
      wrap.appendChild(strip);
    })();
    wrap.appendChild(body);

    // ── Save bar (sticky at the bottom) ─────────────────────────────
    const saveBar = el("div", { style: { display: "flex", justifyContent: "flex-end", gap: "0.5rem", marginTop: "1.5rem", paddingTop: "1rem", borderTop: "1px solid var(--border)" } });
    const resetBtn = el("button", { class: "btn btn-ghost" }, t("config.reset"));
    resetBtn.addEventListener("click", async () => {
      // Re-load from disk, discarding local edits.
      try {
        cfg = await invoke("read_config");
        dirty = false;
        renderBody();
        updateSaveBar();
        toast(t("config.resetDone"), "info");
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    const saveBtn = el("button", { class: "btn btn-primary" }, t("config.save"));
    saveBtn.addEventListener("click", async () => {
      // The existing file could not be parsed, so this write would replace the
      // owner's settings with the defaults shown above.
      if (configBroken) {
        toast(t("config.unreadableSaveBlocked"), "error");
        return;
      }
      try {
        await invoke("write_config", { config: cfg });
        dirty = false;
        updateSaveBar();
        toast(t("config.saved"), "success");
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    saveBar.appendChild(resetBtn);
    saveBar.appendChild(saveBtn);
    wrap.appendChild(saveBar);

    function updateSaveBar() {
      saveBtn.textContent = dirty ? t("config.save") + " *" : t("config.save");
      saveBtn.disabled = !dirty;
    }

    function renderBody() {
      body.innerHTML = "";
      switch (activeTab) {
        case "site":     renderSite(body); break;
        case "engines":  renderEngines(body); break;
        case "themes":   renderThemes(body); break;
        case "defaults": renderDefaults(body); break;
        case "cloud":    renderCloud(body); break;
        case "email":    renderEmail(body); break;
        case "curriculum": renderCurriculum(body); break;
        case "raw":      renderRaw(body); break;
      }
      updateSaveBar();
    }

    function markDirty() {
      dirty = true;
      updateSaveBar();
    }

    // ── Field helpers ───────────────────────────────────────────────

    function labeled(label, inputNode, hint) {
      const cell = el("div", { style: { marginBottom: "1rem" } });
      // Sentence case here, not the app's uppercase label: these are the fields
      // he fills in most, and a label that shouts is harder to read than one
      // that speaks.
      cell.appendChild(el("div", { class: "label", style: { marginBottom: "0.4rem", textTransform: "none", letterSpacing: "normal", fontSize: "0.8125rem", fontWeight: "600" } }, label));
      cell.appendChild(inputNode);
      if (hint) cell.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.25rem" } }, hint));
      return cell;
    }

    function textInput(value, onChange) {
      const inp = el("input", { type: "text", class: "input", value: value || "", style: { width: "100%" } });
      inp.addEventListener("input", () => { onChange(inp.value); markDirty(); });
      return inp;
    }

    function numberInput(value, onChange, opts) {
      opts = opts || {};
      const inp = el("input", { type: "number", class: "input", value: String(value ?? 0), style: { width: opts.width || "120px" } });
      if (opts.min != null) inp.min = String(opts.min);
      if (opts.step != null) inp.step = String(opts.step);
      inp.addEventListener("input", () => { onChange(Number(inp.value) || 0); markDirty(); });
      return inp;
    }

    function toggle(value, onChange) {
      // The captured argument never changes when the body isn't re-rendered,
      // so keep the current value in the closure and flip it on every click.
      let current = value;
      const btn = el("button", {
        type: "button",
        style: {
          width: "40px", height: "22px", borderRadius: "11px",
          background: current ? "var(--primary)" : "var(--border)",
          position: "relative", cursor: "pointer", border: "none", padding: "0",
          transition: "background 0.2s",
        },
        onClick: () => {
          current = !current;
          onChange(current);
          btn.style.background = current ? "var(--primary)" : "var(--border)";
          btn.querySelector("span").style.transform = current ? "translateX(18px)" : "translateX(0)";
          markDirty();
        },
      });
      const dot = el("span", { style: { position: "absolute", top: "2px", left: "2px", width: "18px", height: "18px", borderRadius: "50%", background: "white", transform: current ? "translateX(18px)" : "translateX(0)", transition: "transform 0.2s" } });
      btn.appendChild(dot);
      return btn;
    }

    function selectInput(value, options, onChange) {
      const sel = el("select", { class: "input" });
      for (const opt of options) {
        const o = el("option", { value: opt.value }, opt.label);
        if (opt.value === value) o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener("change", () => { onChange(sel.value); markDirty(); });
      return sel;
    }

    // ── Site tab ────────────────────────────────────────────────────

    function renderSite(parent) {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { marginBottom: "0.75rem" } }, t("config.tab.site")));
      // Each field says what it feeds and what happens when it is left empty.
      // A value he has to guess at is a value he will either fear or get wrong.
      card.appendChild(labeled(t("config.site.name"), textInput(cfg.site.name, (v) => cfg.site.name = v), t("config.site.nameHelp")));
      card.appendChild(labeled(t("config.site.shortName"), textInput(cfg.site.shortName, (v) => cfg.site.shortName = v), t("config.site.shortNameHelp")));
      card.appendChild(labeled(t("config.site.tagline"), textInput(cfg.site.tagline, (v) => cfg.site.tagline = v), t("config.site.taglineHelp")));
      card.appendChild(labeled(t("config.site.githubRepo"), textInput(cfg.site.githubRepo, (v) => cfg.site.githubRepo = v), t("config.site.githubRepoHelp")));
      card.appendChild(labeled(t("config.site.organisation"), textInput(cfg.site.organisation, (v) => cfg.site.organisation = v), t("config.site.organisationHelp")));
      card.appendChild(labeled(t("config.site.supportEmail"), textInput(cfg.site.supportEmail || "", (v) => cfg.site.supportEmail = v), t("config.site.supportEmailHelp")));
      card.appendChild(labeled(t("config.site.url"), textInput(cfg.site.url || "", (v) => cfg.site.url = v), t("config.site.urlHelp")));
      parent.appendChild(card);
    }

    // ── Engines tab ─────────────────────────────────────────────────

    function renderEngines(parent) {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { marginBottom: "0.75rem" } }, t("config.tab.engines")));
      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", marginBottom: "1rem" } }, t("config.engines.desc")));

      for (const e of ENGINES) {
        const entry = cfg.engines[e.id] || (cfg.engines[e.id] = { enabled: true });
        if (!entry || typeof entry !== "object") {
          cfg.engines[e.id] = { enabled: !!entry };
        }
        const row = el("div", { class: "card", style: { padding: "1rem", marginBottom: "0.75rem", background: "var(--surface-2)" } });

        // Header row: label + toggle
        const header = el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem" } });
        header.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.875rem" } }, e.label));
        header.appendChild(el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem" } },
          el("span", { style: { fontSize: "0.75rem", color: entry.enabled ? "var(--primary)" : "var(--text-muted)" } }, entry.enabled ? t("config.engines.enabled") : t("config.engines.disabled")),
          toggle(entry.enabled, (v) => { cfg.engines[e.id].enabled = v; header.querySelector("span").textContent = v ? t("config.engines.enabled") : t("config.engines.disabled"); header.querySelector("span").style.color = v ? "var(--primary)" : "var(--text-muted)"; })
        ));
        row.appendChild(header);

        // Override fields (label / singular / color / icon)
        const overrides = el("div", { class: "grid grid-4", style: { marginTop: "0.5rem" } });
        overrides.appendChild(labeled(t("config.engines.overrideLabel"), textInput(entry.label || "", (v) => { cfg.engines[e.id].label = v || undefined; })));
        overrides.appendChild(labeled(t("config.engines.overrideSingular"), textInput(entry.singular || "", (v) => { cfg.engines[e.id].singular = v || undefined; })));
        overrides.appendChild(labeled(t("config.engines.overrideColor"), textInput(entry.color || "", (v) => { cfg.engines[e.id].color = v || undefined; })));
        overrides.appendChild(labeled(t("config.engines.overrideIcon"), textInput(entry.icon || "", (v) => { cfg.engines[e.id].icon = v || undefined; })));
        row.appendChild(overrides);

        card.appendChild(row);
      }

      parent.appendChild(card);
    }

    // ── Themes tab ──────────────────────────────────────────────────

    function renderThemes(parent) {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { marginBottom: "0.75rem" } }, t("config.tab.themes")));

      // Default theme selector
      const allThemeIds = ["dark", "light", ...(cfg.themes.custom || []).map((x) => x.id)];
      const opts = allThemeIds.map((id) => {
        if (id === "dark") return { value: "dark", label: t("config.themeDark") };
        if (id === "light") return { value: "light", label: t("config.themeLight") };
        const ct = (cfg.themes.custom || []).find((x) => x.id === id);
        return { value: id, label: (ct && ct.name) || id };
      });
      card.appendChild(labeled(t("config.themes.default"), selectInput(cfg.themes.default, opts, (v) => cfg.themes.default = v)));

      // Custom themes
      card.appendChild(el("div", { class: "label", style: { marginTop: "1rem", marginBottom: "0.5rem" } }, t("config.themes.custom")));
      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", marginBottom: "1rem" } }, t("config.themes.customDesc")));

      const list = el("div", {});
      function renderList() {
        list.innerHTML = "";
        const custom = cfg.themes.custom || [];
        if (custom.length === 0) {
          list.appendChild(el("div", { style: { padding: "0.75rem", background: "var(--surface-2)", borderRadius: "var(--radius-sm)", fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("config.themes.noCustom")));
        }
        for (let i = 0; i < custom.length; i++) {
          const ct = custom[i];
          const tile = el("div", { class: "card", style: { padding: "0.75rem", marginBottom: "0.5rem", background: "var(--surface-2)" } });
          const header = el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem", marginBottom: "0.5rem" } });
          header.appendChild(el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem" } },
            el("span", { style: { width: "16px", height: "16px", borderRadius: "4px", background: ct.primary || "var(--primary)", border: "1px solid var(--border)" } }),
            el("span", { style: { fontWeight: "600", fontSize: "0.8125rem" } }, ct.name + " "),
            el("span", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.06em" } }, ct.variant + " · " + ct.id)
          ));
          const delBtn = el("button", { class: "btn btn-sm btn-ghost", style: { color: "var(--destructive)" } }, t("common.delete"));
          delBtn.addEventListener("click", () => {
            cfg.themes.custom.splice(i, 1);
            markDirty();
            renderList();
          });
          header.appendChild(delBtn);
          tile.appendChild(header);

          const fields = el("div", { class: "grid grid-3", style: { gap: "0.5rem" } });
          fields.appendChild(labeled("ID", textInput(ct.id, (v) => { ct.id = v; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.name"), textInput(ct.name, (v) => { ct.name = v; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.variant"), selectInput(ct.variant, [{ value: "dark", label: "dark" }, { value: "light", label: "light" }], (v) => { ct.variant = v; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.primary"), textInput(ct.primary || "", (v) => { ct.primary = v || undefined; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.background"), textInput(ct.background || "", (v) => { ct.background = v || undefined; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.foreground"), textInput(ct.foreground || "", (v) => { ct.foreground = v || undefined; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.accent"), textInput(ct.accent || "", (v) => { ct.accent = v || undefined; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.border"), textInput(ct.border || "", (v) => { ct.border = v || undefined; markDirty(); })));
          fields.appendChild(labeled(t("config.themes.field.destructive"), textInput(ct.destructive || "", (v) => { ct.destructive = v || undefined; markDirty(); })));
          tile.appendChild(fields);

          list.appendChild(tile);
        }
      }
      renderList();
      card.appendChild(list);

      const addBtn = el("button", { class: "btn btn-sm", style: { marginTop: "0.75rem" } }, "+ " + t("config.themes.add"));
      addBtn.addEventListener("click", () => {
        const n = (cfg.themes.custom || []).length + 1;
        if (!cfg.themes.custom) cfg.themes.custom = [];
        cfg.themes.custom.push({
          id: "custom-" + n,
          name: "Custom " + n,
          variant: "dark",
          primary: "oklch(0.58 0.14 245)",
          background: "oklch(0.14 0.018 260)",
          foreground: "oklch(0.96 0.005 240)",
        });
        markDirty();
        renderList();
      });
      card.appendChild(addBtn);

      parent.appendChild(card);
    }

    // ── Defaults tab ────────────────────────────────────────────────

    function renderDefaults(parent) {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { marginBottom: "0.75rem" } }, t("config.tab.defaults")));

      const d = cfg.defaults;
      card.appendChild(labeled(t("config.defaults.view"), selectInput(d.view, VIEW_OPTIONS.map((v) => ({ value: v, label: v })), (v) => d.view = v)));
      card.appendChild(labeled(t("config.defaults.uiLang"), selectInput(d.language.ui, [{ value: "en", label: "English" }, { value: "ar", label: "العربية" }], (v) => d.language.ui = v)));
      card.appendChild(labeled(t("config.defaults.contentFilter"), selectInput(d.language.content, [{ value: "all", label: "all" }, { value: "en", label: "en" }, { value: "ar", label: "ar" }], (v) => d.language.content = v)));

      // Quiz defaults
      card.appendChild(el("div", { class: "label", style: { marginTop: "1rem", marginBottom: "0.5rem" } }, t("config.defaults.quiz")));
      const qGrid = el("div", { class: "grid grid-2" });
      qGrid.appendChild(labeled(t("config.defaults.quizCount"), numberInput(d.quiz.questionCount, (v) => d.quiz.questionCount = v, { min: 1 })));
      qGrid.appendChild(labeled(t("config.defaults.quizSecPerQ"), numberInput(d.quiz.secondsPerQuestion, (v) => d.quiz.secondsPerQuestion = v, { min: 0 })));
      qGrid.appendChild(labeled(t("config.defaults.quizTutor"), toggle(d.quiz.tutorMode, (v) => d.quiz.tutorMode = v)));
      qGrid.appendChild(labeled(t("config.defaults.quizShuffle"), toggle(d.quiz.shuffle, (v) => d.quiz.shuffle = v)));
      card.appendChild(qGrid);

      // AI defaults
      card.appendChild(el("div", { class: "label", style: { marginTop: "1rem", marginBottom: "0.5rem" } }, t("config.defaults.ai")));
      const aiGrid = el("div", { class: "grid grid-2" });
      aiGrid.appendChild(labeled(t("config.defaults.aiModel"), textInput(d.ai.model, (v) => d.ai.model = v)));
      aiGrid.appendChild(labeled(t("config.defaults.aiEnabled"), toggle(d.ai.enabled, (v) => d.ai.enabled = v)));
      aiGrid.appendChild(labeled(t("config.defaults.aiTemp"), numberInput(d.ai.temperature, (v) => d.ai.temperature = v, { min: 0, step: 0.1 })));
      card.appendChild(aiGrid);

      // Sync defaults
      card.appendChild(el("div", { class: "label", style: { marginTop: "1rem", marginBottom: "0.5rem" } }, t("config.defaults.sync")));
      const syncGrid = el("div", { class: "grid grid-2" });
      syncGrid.appendChild(labeled(t("config.defaults.syncMethod"), selectInput(d.sync.method, QUIZ_METHODS.map((m) => ({ value: m, label: m })), (v) => d.sync.method = v)));
      syncGrid.appendChild(labeled(t("config.defaults.syncRoom"), textInput(d.sync.defaultRoom, (v) => d.sync.defaultRoom = v)));
      card.appendChild(syncGrid);

      parent.appendChild(card);
    }

    // ── Cloud tab ───────────────────────────────────────────────────

    function renderCloud(parent) {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { marginBottom: "0.75rem" } }, t("config.tab.cloud")));
      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", marginBottom: "1rem" } }, t("config.cloud.desc")));

      const c = cfg.cloud;
      const enableRow = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "1rem" } });
      enableRow.appendChild(toggle(c.enabled, (v) => { cfg.cloud.enabled = v; }));
      enableRow.appendChild(el("span", { style: { fontSize: "0.875rem", fontWeight: "600" } }, t("config.cloud.enabled")));
      card.appendChild(enableRow);

      card.appendChild(labeled(t("config.cloud.apiUrl"), textInput(c.apiUrl || "", (v) => cfg.cloud.apiUrl = v), t("config.cloud.apiUrlHint")));
      card.appendChild(labeled(t("config.cloud.turnstile"), textInput(c.turnstileSiteKey || "", (v) => { cfg.cloud.turnstileSiteKey = v || undefined; }), t("config.cloud.turnstileHint")));

      card.appendChild(el("div", { class: "label", style: { marginTop: "1rem", marginBottom: "0.5rem" } }, t("config.cloud.sync")));
      const syncGrid = el("div", { class: "grid grid-3" });
      syncGrid.appendChild(labeled(t("config.cloud.syncQbank"), toggle(c.syncQbank !== false, (v) => cfg.cloud.syncQbank = v)));
      syncGrid.appendChild(labeled(t("config.cloud.syncFlashcards"), toggle(c.syncFlashcards !== false, (v) => cfg.cloud.syncFlashcards = v)));
      syncGrid.appendChild(labeled(t("config.cloud.syncContent"), toggle(c.syncContent !== false, (v) => cfg.cloud.syncContent = v)));
      card.appendChild(syncGrid);

      parent.appendChild(card);
    }

    // ── Email tab ───────────────────────────────────────────────────

    function renderEmail(parent) {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { marginBottom: "0.75rem" } }, t("config.tab.email")));
      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", marginBottom: "1rem" } }, t("config.email.desc")));

      const e = cfg.email;
      const enableRow = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "1rem" } });
      enableRow.appendChild(toggle(e.enabled !== false, (v) => { cfg.email.enabled = v; }));
      enableRow.appendChild(el("span", { style: { fontSize: "0.875rem", fontWeight: "600" } }, t("config.email.enabled")));
      card.appendChild(enableRow);

      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.75rem", lineHeight: 1.6 } }, t("config.email.relayHint")));
      parent.appendChild(card);
    }

    // ── Curriculum tab ─────────────────────────────────────────────
    //
    // Courses → lectures → links + to-dos. Mirrors the config schema the
    // student app normalizes (src/lib/osler/config.ts): ids are free-form
    // strings, links are Osler kinds or external URLs, dates are YYYY-MM-DD.

    const LINK_KINDS = [
      { value: "qbank",     label: "QBank pack" },
      { value: "flashcard", label: "Flashcard deck" },
      { value: "osce",      label: "OSCE station" },
      { value: "video",     label: "Video" },
      { value: "library",   label: "Library article" },
      { value: "external",  label: "External URL" },
    ];

    function dateInput(value, onChange) {
      const inp = el("input", { type: "date", class: "input", value: value || "", style: { width: "160px" } });
      inp.addEventListener("input", () => { onChange(inp.value || undefined); markDirty(); });
      return inp;
    }

    function renderCurriculum(parent) {
      const card = el("div", { class: "card", style: { padding: "1.5rem" } });
      card.appendChild(el("h2", { style: { marginBottom: "0.75rem" } }, t("config.tab.curriculum")));
      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", marginBottom: "1rem" } }, t("config.curriculum.desc")));
      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.75rem", marginTop: "-0.5rem", marginBottom: "1rem" } }, t("config.curriculum.uidHint")));
      if (Array.isArray(cfg.curriculum.tree) && cfg.curriculum.tree.length > 0) {
        card.appendChild(el("div", {
          style: { background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", padding: "0.75rem", fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "1rem" },
        }, t("config.curriculum.treeNotice")));
      }

      const list = el("div", {});
      const courses = cfg.curriculum.courses;

      function renderList() {
        list.innerHTML = "";
        if (courses.length === 0) {
          list.appendChild(el("div", { style: { padding: "0.75rem", background: "var(--surface-2)", borderRadius: "var(--radius-sm)", fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("config.curriculum.noCourses")));
        }
        courses.forEach((course, ci) => {
          if (!course || typeof course !== "object") return;
          if (!Array.isArray(course.lectures)) course.lectures = [];
          const tile = el("div", { class: "card", style: { padding: "0.75rem", marginBottom: "0.75rem", background: "var(--surface-2)" } });

          // Course header: id + name + delete.
          const head = el("div", { class: "grid grid-3", style: { gap: "0.5rem", marginBottom: "0.5rem", alignItems: "end" } });
          head.appendChild(labeled(t("config.curriculum.courseId"), textInput(course.id, (v) => { course.id = v; })));
          head.appendChild(labeled(t("config.curriculum.courseName"), textInput(course.name, (v) => { course.name = v; })));
          const delCourse = el("button", { class: "btn btn-sm btn-ghost", style: { color: "var(--destructive)", marginBottom: "1rem", whiteSpace: "nowrap" } }, t("common.delete"));
          delCourse.addEventListener("click", () => {
            courses.splice(ci, 1);
            markDirty();
            renderList();
          });
          head.appendChild(delCourse);
          tile.appendChild(head);

          // Lectures.
          const lectureHost = el("div", {});
          function renderLectures() {
            lectureHost.innerHTML = "";
            lectureHost.appendChild(el("div", { class: "label", style: { marginTop: "0.5rem", marginBottom: "0.25rem" } }, t("config.curriculum.lectures") + " (" + course.lectures.length + ")"));
            course.lectures.forEach((lecture, li) => {
              if (!lecture || typeof lecture !== "object") return;
              if (!Array.isArray(lecture.links)) lecture.links = [];
              if (!Array.isArray(lecture.todos)) lecture.todos = [];
              const row = el("div", { style: { border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", padding: "0.5rem", marginBottom: "0.5rem", background: "var(--surface)" } });

              const fields = el("div", { class: "grid grid-3", style: { gap: "0.5rem", alignItems: "end" } });
              fields.appendChild(labeled(t("config.curriculum.lectureId"), textInput(lecture.id, (v) => { lecture.id = v; })));
              fields.appendChild(labeled(t("config.curriculum.lectureName"), textInput(lecture.name, (v) => { lecture.name = v; })));
              const delLec = el("button", { class: "btn btn-sm btn-ghost", style: { color: "var(--destructive)", marginBottom: "1rem", whiteSpace: "nowrap" } }, t("common.delete"));
              delLec.addEventListener("click", () => {
                course.lectures.splice(li, 1);
                markDirty();
                renderLectures();
              });
              fields.appendChild(delLec);
              row.appendChild(fields);

              const meta = el("div", { class: "grid grid-3", style: { gap: "0.5rem", marginTop: "-0.25rem" } });
              meta.appendChild(labeled(t("config.curriculum.subject"), textInput(lecture.subject || "", (v) => { lecture.subject = v || undefined; }), t("config.curriculum.subjectHint")));
              meta.appendChild(labeled(t("config.curriculum.date"), dateInput(lecture.date, (v) => { lecture.date = v; })));
              row.appendChild(meta);

              // Links editor.
              row.appendChild(el("div", { class: "label", style: { marginTop: "0.5rem", marginBottom: "0.25rem" } }, t("config.curriculum.links")));
              const linkHost = el("div", {});
              function renderLinks() {
                linkHost.innerHTML = "";
                lecture.links.forEach((link, ki) => {
                  if (!link || typeof link !== "object") return;
                  const line = el("div", { style: { display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "end", marginBottom: "0.5rem" } });
                  const kindSel = selectInput(link.kind || "qbank", LINK_KINDS, (v) => { link.kind = v; renderLinks(); });
                  kindSel.style.width = "150px";
                  line.appendChild(labeled(t("config.curriculum.linkKind"), kindSel));
                  if (link.kind === "external") {
                    line.appendChild(labeled(t("config.curriculum.linkUrl"), textInput(link.url || "", (v) => { link.url = v; })));
                  } else {
                    line.appendChild(labeled(t("config.curriculum.linkUid"), textInput(link.uid || "", (v) => { link.uid = v; })));
                  }
                  line.appendChild(labeled(t("config.curriculum.linkTitle"), textInput(link.title || "", (v) => { link.title = v || undefined; })));
                  const delLink = el("button", { class: "btn btn-sm btn-ghost", style: { color: "var(--destructive)", marginBottom: "1rem" } }, "×");
                  delLink.addEventListener("click", () => {
                    lecture.links.splice(ki, 1);
                    markDirty();
                    renderLinks();
                  });
                  line.appendChild(delLink);
                  linkHost.appendChild(line);
                });
                const addLink = el("button", { class: "btn btn-sm" }, "+ " + t("config.curriculum.addLink"));
                addLink.addEventListener("click", () => {
                  lecture.links.push({ kind: "qbank", uid: "", title: "" });
                  markDirty();
                  renderLinks();
                });
                linkHost.appendChild(addLink);
              }
              renderLinks();
              row.appendChild(linkHost);

              // To-dos editor (text rows; links on to-dos can be added via raw JSON).
              row.appendChild(el("div", { class: "label", style: { marginTop: "0.75rem", marginBottom: "0.25rem" } }, t("config.curriculum.todos")));
              const todoHost = el("div", {});
              function renderTodos() {
                todoHost.innerHTML = "";
                lecture.todos.forEach((todo, ti) => {
                  if (!todo || typeof todo !== "object") return;
                  const line = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "end", marginBottom: "0.5rem" } });
                  const inp = textInput(todo.text, (v) => { todo.text = v; });
                  inp.placeholder = t("config.curriculum.todoText");
                  line.appendChild(labeled(t("config.curriculum.todoText"), inp));
                  const delTodo = el("button", { class: "btn btn-sm btn-ghost", style: { color: "var(--destructive)", marginBottom: "1rem" } }, "×");
                  delTodo.addEventListener("click", () => {
                    lecture.todos.splice(ti, 1);
                    markDirty();
                    renderTodos();
                  });
                  line.appendChild(delTodo);
                  todoHost.appendChild(line);
                });
                const addTodo = el("button", { class: "btn btn-sm" }, "+ " + t("config.curriculum.addTodo"));
                addTodo.addEventListener("click", () => {
                  lecture.todos.push({ text: "" });
                  markDirty();
                  renderTodos();
                });
                todoHost.appendChild(addTodo);
              }
              renderTodos();
              row.appendChild(todoHost);

              lectureHost.appendChild(row);
            });

            const addLecture = el("button", { class: "btn btn-sm", style: { marginTop: "0.25rem" } }, "+ " + t("config.curriculum.addLecture"));
            addLecture.addEventListener("click", () => {
              course.lectures.push({ id: "lec-" + (ci + 1) + "-" + (course.lectures.length + 1), name: "", links: [], todos: [] });
              markDirty();
              renderLectures();
            });
            lectureHost.appendChild(addLecture);
          }
          renderLectures();
          tile.appendChild(lectureHost);
          list.appendChild(tile);
        });
      }
      renderList();
      card.appendChild(list);

      const addCourse = el("button", { class: "btn btn-sm", style: { marginTop: "0.5rem" } }, "+ " + t("config.curriculum.addCourse"));
      addCourse.addEventListener("click", () => {
        courses.push({ id: "course-" + (courses.length + 1), name: "", lectures: [] });
        markDirty();
        renderList();
      });
      card.appendChild(addCourse);

      parent.appendChild(card);
    }

    // ── Raw JSON tab ────────────────────────────────────────────────

    function renderRaw(parent) {
      const card = el("div", { class: "card", style: { padding: "1rem" } });
      card.appendChild(el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", marginBottom: "0.75rem" } }, t("config.raw.desc")));
      const ta = el("textarea", {
        class: "input",
        style: { width: "100%", minHeight: "480px", fontFamily: "var(--font-mono)", fontSize: "0.75rem" },
      });
      ta.value = JSON.stringify(cfg, null, 2);
      ta.addEventListener("input", () => {
        try {
          const next = JSON.parse(ta.value);
          cfg = next;
          markDirty();
          ta.style.borderColor = "";
        } catch {
          ta.style.borderColor = "var(--destructive)";
        }
      });
      card.appendChild(ta);
      parent.appendChild(card);
    }

    renderBody();
    updateSaveBar();
    view.appendChild(wrap);
  };
})();
