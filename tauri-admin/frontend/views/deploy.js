// views/deploy.js — Connect Provider & Deploy page.
//
// Lets the user connect one or more hosting providers (Vercel, GitHub Pages,
// Cloudflare Pages, Netlify) using Personal Access Tokens, then trigger
// production deploys via the Rust backend in src/deploy.rs.
//
// All token fields are redacted when re-read back from the backend — empty
// submissions preserve the saved token, so users can update non-secret fields
// without re-entering their PAT each time.

(function () {
  "use strict";

  const { invoke, toast, helpers, requireProject } = window.OslerAdmin;
  const { el, svgIcon, escapeHtml, t } = helpers;

  /* ─── Provider metadata ──────────────────────────────────────────── */
  //
  // Labels live here as i18n *keys*, not translated strings. This table is a
  // module-level constant, so calling t() here froze every provider name,
  // field label and hint in whatever language was active at script-load
  // time — switching to Arabic left the Deploy tab half-translated. The keys
  // are resolved in `providerCard()` at render time instead.

  const PROVIDERS = [
    {
      id: "vercel",
      name: "Vercel",
      glyph: "▲",
      logoClass: "vercel",
      descKey: "deploy.vercel.desc",
      fields: [
        { id: "token", labelKey: "deploy.field.token", type: "password", placeholder: "vercel_xxxxxxxxxxxxxxxxxxxx", hintKey: "deploy.vercel.tokenHint" },
        { id: "project_name", labelKey: "deploy.field.projectName", type: "text", placeholder: "osler-web" },
        { id: "branch", labelKey: "deploy.field.branch", type: "text", placeholder: "main", hintKey: "deploy.field.branchHint" },
        { id: "org", labelKey: "deploy.field.org", type: "text", placeholder: "your-username", hintKey: "deploy.vercel.orgHint" },
        { id: "repo", labelKey: "deploy.field.repoOptional", type: "text", placeholder: "osler-web", hintKey: "deploy.vercel.repoHint" },
        { id: "repo_id", labelKey: "deploy.field.repoId", type: "text", placeholder: "12345678", hintKey: "deploy.vercel.repoIdHint" },
      ],
      docsUrl: "https://vercel.com/account/tokens",
    },
    {
      id: "github_pages",
      name: "GitHub Pages",
      glyph: "GH",
      logoClass: "gh",
      descKey: "deploy.gh.desc",
      fields: [
        { id: "token", labelKey: "deploy.field.token", type: "password", placeholder: "ghp_xxxxxxxxxxxxxxxxxxxx", hintKey: "deploy.gh.tokenHint" },
        { id: "owner", labelKey: "deploy.field.owner", type: "text", placeholder: "your-username" },
        { id: "repo", labelKey: "deploy.field.repo", type: "text", placeholder: "your-username.github.io" },
        { id: "branch", labelKey: "deploy.field.branch", type: "text", placeholder: "gh-pages", hintKey: "deploy.gh.branchHint" },
        { id: "source_dir", labelKey: "deploy.field.sourceDir", type: "text", placeholder: "auto", hintKey: "deploy.gh.sourceHint" },
      ],
      docsUrl: "https://github.com/settings/tokens",
    },
    {
      id: "cloudflare_pages",
      name: "Cloudflare (Pages + Worker)",
      glyph: "CF",
      logoClass: "cf",
      descKey: "deploy.cf.desc",
      fields: [
        { id: "api_token", labelKey: "deploy.field.apiToken", type: "password", placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxx", hintKey: "deploy.cf.tokenHint" },
        { id: "account_id", labelKey: "deploy.field.accountId", type: "text", placeholder: "abcd1234abcd1234abcd1234abcd1234" },
        { id: "project_name", labelKey: "deploy.field.projectName", type: "text", placeholder: "osler-web" },
        { id: "branch", labelKey: "deploy.field.branch", type: "text", placeholder: "main" },
        { id: "worker_name", labelKey: "deploy.field.workerName", type: "text", placeholder: "osler-cloud", hintKey: "deploy.cf.workerHint" },
      ],
      docsUrl: "https://dash.cloudflare.com/profile/api-tokens",
    },
    {
      id: "netlify",
      name: "Netlify",
      glyph: "NF",
      logoClass: "netlify",
      descKey: "deploy.netlify.desc",
      fields: [
        { id: "token", labelKey: "deploy.field.token", type: "password", placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxx", hintKey: "deploy.netlify.tokenHint" },
        { id: "site_id", labelKey: "deploy.field.siteId", type: "text", placeholder: "abcd1234-1234-1234-1234-abcdef123456" },
        { id: "deploy_title", labelKey: "deploy.field.deployTitle", type: "text", placeholder: "Osler Admin deploy" },
      ],
      docsUrl: "https://app.netlify.com/user/applications#personal-access-tokens",
    },
  ];

  /* ─── State ──────────────────────────────────────────────────────── */

  let savedConfig = {};
  let pollTimer = null;

  /* ─── Helpers ────────────────────────────────────────────────────── */

  function isConfigured(providerId) {
    const cfg = savedConfig[providerId];
    if (!cfg) return false;
    // A provider is "connected" if at least one token-shaped field is set.
    // The saved config returns redacted tokens as "••••••••" — that counts
    // as configured (the real value is on disk). Empty/missing means not set.
    return Object.keys(cfg).some((k) => {
      if (!(k.includes("token") || k === "api_key")) return false;
      const v = cfg[k];
      // Non-empty string (including redacted "••••••••") counts as configured.
      return typeof v === "string" && v.length > 0;
    });
  }

  function getConfiguredProviders() {
    return PROVIDERS.filter((p) => isConfigured(p.id));
  }

  async function loadConfig() {
    try {
      savedConfig = (await invoke("get_deploy_config")) || {};
    } catch (e) {
      savedConfig = {};
    }
  }

  /* ─── Provider card ──────────────────────────────────────────────── */

  function providerCard(provider) {
    const connected = isConfigured(provider.id);
    const card = el("div", { class: "provider-card" + (connected ? " connected" : ""), "data-provider": provider.id });
    card.classList.add("osler-fade-in");

    const head = el("div", { class: "provider-head" });
    head.appendChild(el("div", { class: "provider-logo " + provider.logoClass }, provider.glyph));
    head.appendChild(el("div", {},
      el("div", { class: "provider-name" }, provider.name),
      el("div", { class: "provider-desc" }, t(provider.descKey))
    ));
    head.appendChild(el("div", { class: "provider-status" },
      connected
        ? el("span", { class: "badge badge-success" }, svgIcon("M9 12l2 2 4-4", 12), t("deploy.connected"))
        : el("span", { class: "badge" }, t("deploy.notConnected"))
    ));
    card.appendChild(head);

    // Fields
    const saved = savedConfig[provider.id] || {};
    for (const field of provider.fields) {
      const isSecret = field.type === "password";
      const value = isSecret && saved[field.id] ? "••••••••" : (saved[field.id] || "");
      const fieldEl = el("div", { class: "field" });
      fieldEl.appendChild(el("label", { class: "label", for: `pf-${provider.id}-${field.id}` }, t(field.labelKey)));
      const input = el("input", {
        class: "input",
        id: `pf-${provider.id}-${field.id}`,
        type: field.type,
        placeholder: field.placeholder || "",
        "data-provider": provider.id,
        "data-field": field.id,
        autocomplete: "off",
        spellcheck: "false",
      });
      if (isSecret) input.setAttribute("autocomplete", "new-password");
      input.value = value;
      fieldEl.appendChild(input);
      if (field.hintKey) {
        fieldEl.appendChild(el("div", { class: "hint" }, t(field.hintKey)));
      }
      card.appendChild(fieldEl);
    }

    // Action row
    const actions = el("div", { class: "fe-toolbar", style: { marginTop: "0.25rem" } });

    const saveBtn = el("button", { class: "btn btn-sm", "data-action": "save" }, svgIcon("M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z", 12), t("deploy.save"));
    saveBtn.addEventListener("click", () => saveProvider(provider));
    actions.appendChild(saveBtn);

    const testBtn = el("button", { class: "btn btn-ghost btn-sm", "data-action": "test" }, svgIcon("M21 12a9 9 0 1 1-9-9c2.39 0 4.68.94 6.36 2.64L21 9", 12), t("deploy.test"));
    testBtn.addEventListener("click", () => testProvider(provider));
    actions.appendChild(testBtn);

    const deployBtn = el("button", { class: "btn btn-primary btn-sm", "data-action": "deploy" }, svgIcon("M5 12h14M13 5l7 7-7 7", 12), t("deploy.deployNow"));
    deployBtn.disabled = !connected;
    deployBtn.addEventListener("click", () => triggerDeploy(provider));
    actions.appendChild(deployBtn);

    if (connected) {
      const clearBtn = el("button", { class: "btn btn-danger btn-sm", "data-action": "clear", style: { marginInlineStart: "auto" } }, svgIcon("M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2", 12), t("deploy.clear"));
      clearBtn.addEventListener("click", () => clearProvider(provider));
      actions.appendChild(clearBtn);
    }

    const docsLink = el("a", { class: "btn btn-ghost btn-sm", href: provider.docsUrl, target: "_blank", rel: "noreferrer" }, svgIcon("M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3", 12), t("deploy.getToken"));
    actions.appendChild(docsLink);

    card.appendChild(actions);
    return card;
  }

  /* ─── Actions ────────────────────────────────────────────────────── */

  function collectFieldValues(provider) {
    const out = {};
    for (const field of provider.fields) {
      const input = document.getElementById(`pf-${provider.id}-${field.id}`);
      if (!input) continue;
      out[field.id] = input.value;
    }
    return out;
  }

  async function saveProvider(provider) {
    const values = collectFieldValues(provider);
    try {
      const res = await invoke("set_deploy_config", {
        config: { [provider.id]: values },
      });
      savedConfig = res || savedConfig;
      toast(t("deploy.toast.saved", { name: provider.name }), "success");
      rerenderProviderCard(provider.id);
      updateDeployPanel();
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    }
  }

  async function testProvider(provider) {
    // Save first so the backend has the latest values, then test.
    await saveProvider(provider);
    toast(t("deploy.toast.testing", { name: provider.name }), "info");
    try {
      const res = await invoke("test_deploy_connection", { provider: provider.id });
      if (res && res.ok) {
        const details = res.details || {};
        const detailStr = Object.keys(details).map((k) => `${k}: ${details[k]}`).join(" · ");
        toast(t("deploy.toast.testOk", { name: provider.name }) + (detailStr ? " — " + detailStr : ""), "success");
      } else {
        toast(t("deploy.toast.testFail", { name: provider.name }) + " — " + (res && res.error || "unknown error"), "error");
      }
    } catch (e) {
      toast(t("deploy.toast.testFail", { name: provider.name }) + " — " + String(e), "error");
    }
  }

  async function clearProvider(provider) {
    if (!confirm(t("deploy.confirmClear", { name: provider.name }))) return;
    try {
      const res = await invoke("clear_deploy_provider", { provider: provider.id });
      savedConfig = res || savedConfig;
      toast(t("deploy.toast.cleared", { name: provider.name }), "info");
      rerenderProviderCard(provider.id);
      updateDeployPanel();
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    }
  }

  async function triggerDeploy(provider) {
    // Persist current field values first so the deploy uses the latest config.
    await saveProvider(provider);
    if (!isConfigured(provider.id)) {
      toast(t("deploy.toast.notConfigured", { name: provider.name }), "error");
      return;
    }
    const skipBuild = document.getElementById("skip-build-checkbox");
    try {
      await invoke("deploy", {
        provider: provider.id,
        skipBuild: !!(skipBuild && skipBuild.checked),
      });
      toast(t("deploy.toast.started", { name: provider.name }), "info");
      startPolling();
      updateDeployPanel();
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    }
  }

  /* ─── Deploy console (live log + status) ─────────────────────────── */

  // Cache the latest status so renderProgress / renderConsole don't each
  // issue a separate invoke() call. The polling loop fetches once per tick
  // and stores the result here; the render functions just read the cache.
  let lastStatus = null;

  function renderConsole() {
    const consoleEl = document.getElementById("deploy-console");
    if (!consoleEl) return;
    const status = lastStatus;
    consoleEl.innerHTML = "";
    if (!status || (!status.logs && !status.running && !status.error)) {
      consoleEl.appendChild(el("div", { class: "empty-state", style: { padding: "2rem 1rem" } },
        el("div", { class: "empty-state-text" }, t("deploy.console.empty"))
      ));
      return;
    }
    if (status.logs && status.logs.length) {
      for (const line of status.logs) {
        const row = el("div", { class: "log-line" });
        const ts = new Date(line.ts).toLocaleTimeString();
        row.appendChild(el("span", { class: "ts" }, ts));
        row.appendChild(el("span", { class: "stream-" + line.stream }, line.text));
        consoleEl.appendChild(row);
      }
      consoleEl.scrollTop = consoleEl.scrollHeight;
    }
  }

  function renderProgress() {
    const progressEl = document.getElementById("deploy-progress");
    if (!progressEl) return;
    const status = lastStatus;
    progressEl.innerHTML = "";
    if (!status || !status.running) return;
    const meta = el("div", { style: { display: "flex", alignItems: "center", gap: "0.625rem", flex: "1", minWidth: "0" } });
    meta.appendChild(el("span", { class: "spinner" }));
    meta.appendChild(el("span", { style: { fontWeight: "500" } }, t("deploy.inProgress", { provider: status.provider })));
    progressEl.appendChild(meta);
    const stopBtn = el("button", { class: "btn btn-danger btn-sm" }, t("common.close"));
    stopBtn.addEventListener("click", async () => {
      await invoke("deploy_stop");
      stopPolling();
      // Refresh status once so the UI reflects the cancelled state.
      try { lastStatus = await invoke("deploy_status"); } catch (e) { /* ignore */ }
      renderProgress();
    });
    progressEl.appendChild(stopBtn);
  }

  function startPolling() {
    if (pollTimer) return;
    // One immediate fetch so the UI shows the "in progress" state without
    // waiting for the first interval tick.
    invoke("deploy_status").then((s) => {
      lastStatus = s;
      renderProgress();
      renderConsole();
    });
    // Poll every 1.5s. Previous code polled every 1.2s AND issued 3
    // separate invoke() calls per tick (renderProgress + renderConsole +
    // the interval callback), which tripled mutex contention on the Rust
    // side and amplified the main-thread blocking bug. Now we issue a
    // single invoke() per tick and cache the result.
    pollTimer = setInterval(() => {
      invoke("deploy_status").then((status) => {
        lastStatus = status;
        renderProgress();
        renderConsole();
        if (!status || !status.running) {
          stopPolling();
          if (status && status.success) {
            toast(t("deploy.toast.success", { provider: status.provider }), "success");
          } else if (status && status.error) {
            toast(t("deploy.toast.failed", { provider: status.provider }) + " — " + status.error, "error");
          }
          updateDeployPanel();
        }
      }).catch((e) => {
        // Don't let a single failed poll kill the whole polling loop;
        // just log it so the user can see something went wrong.
        console.error("deploy_status poll failed:", e);
      });
    }, 1500);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    // One last fetch so the final state shows.
    invoke("deploy_status").then((s) => {
      lastStatus = s;
      renderProgress();
      renderConsole();
    });
  }

  /* ─── Quick-deploy panel ─────────────────────────────────────────── */

  function updateDeployPanel() {
    const panel = document.getElementById("deploy-panel");
    if (!panel) return;
    panel.innerHTML = "";

    const connected = getConfiguredProviders();
    if (connected.length === 0) {
      panel.appendChild(el("div", { class: "empty-state", style: { padding: "2rem 1rem" } },
        el("div", { class: "empty-state-icon" }, svgIcon("M3.5 13.5 12 5l8.5 8.5", 24)),
        el("div", { class: "empty-state-title" }, t("deploy.panel.empty")),
        el("div", { class: "empty-state-text" }, t("deploy.panel.emptyHint"))
      ));
      return;
    }

    const row = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" } });
    row.appendChild(el("span", { class: "label", style: { marginBottom: "0", whiteSpace: "nowrap" } }, t("deploy.panel.quickDeploy")));
    for (const p of connected) {
      const btn = el("button", { class: "btn btn-primary btn-sm" },
        el("span", { class: "provider-logo " + p.logoClass, style: { width: "22px", height: "22px", fontSize: "0.6875rem" } }, p.glyph),
        t("deploy.panel.deployTo", { name: p.name })
      );
      btn.addEventListener("click", () => triggerDeploy(p));
      row.appendChild(btn);
    }
    panel.appendChild(row);

    // Skip-build checkbox
    const skipRow = el("label", { style: { display: "flex", alignItems: "center", gap: "0.5rem", fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.75rem", cursor: "pointer" } });
    const cb = el("input", { type: "checkbox", id: "skip-build-checkbox", checked: false });
    skipRow.appendChild(cb);
    skipRow.appendChild(el("span", {}, t("deploy.panel.skipBuild")));
    panel.appendChild(skipRow);

    // Result URL display — use cached status if available to avoid an
    // extra invoke() round-trip on every panel re-render.
    const showResult = (status) => {
      if (status && status.resultUrl) {
        const result = el("div", { class: "card", style: { marginTop: "0.75rem", background: "var(--success-dim)", borderColor: "color-mix(in oklch, var(--success) 30%, transparent)" } });
        result.appendChild(el("div", { class: "label", style: { color: "var(--success)", marginBottom: "0.25rem" } }, t("deploy.panel.resultUrl")));
        const link = el("a", { href: status.resultUrl, target: "_blank", rel: "noreferrer", style: { color: "var(--success)", fontSize: "0.875rem", wordBreak: "break-all" } }, status.resultUrl);
        result.appendChild(link);
        panel.appendChild(result);
      }
    };
    if (lastStatus) {
      showResult(lastStatus);
    } else {
      invoke("deploy_status").then(showResult).catch(() => {});
    }
  }

  /* ─── Card rerender without losing scroll ────────────────────────── */

  function rerenderProviderCard(providerId) {
    const old = document.querySelector(`.provider-card[data-provider="${providerId}"]`);
    if (!old) return;
    const provider = PROVIDERS.find((p) => p.id === providerId);
    if (!provider) return;
    const fresh = providerCard(provider);
    old.replaceWith(fresh);
  }

  /* ─── View entry point ───────────────────────────────────────────── */

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.deploy = async function (view) {
    if (!requireProject()) {
      window.OslerAdmin.navigate("dashboard");
      return;
    }

    await loadConfig();

    const wrap = el("div", { class: "view osler-fade-in" });

    // Header
    const header = el("div", { class: "view-header" });
    header.appendChild(el("div", {},
      el("h1", {}, t("deploy.title")),
      el("p", { class: "subtitle" }, t("deploy.subtitle"))
    ));
    const headerActions = el("div", { class: "view-header-actions" });
    const refreshBtn = el("button", { class: "btn btn-ghost btn-sm" }, svgIcon("M21 12a9 9 0 1 1-9-9c2.39 0 4.68.94 6.36 2.64L21 9", 14), t("common.refresh"));
    refreshBtn.addEventListener("click", async () => {
      await loadConfig();
      window.OslerAdmin.navigate("deploy");
    });
    headerActions.appendChild(refreshBtn);
    header.appendChild(headerActions);
    wrap.appendChild(header);

    // Quick-deploy panel
    const panel = el("div", { class: "card", id: "deploy-panel", style: { marginBottom: "1rem" } });
    wrap.appendChild(panel);
    updateDeployPanel();

    // Cloudflare CLI 1-Click Deploy Actions Card
    const cliCard = el("div", { class: "card", style: { padding: "1.25rem", marginBottom: "1.5rem", background: "var(--surface-2)" } });
    cliCard.appendChild(el("div", { class: "label", style: { marginBottom: "0.4rem" } }, "⚡ Cloudflare CLI Direct Deployments"));
    cliCard.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "1rem" } }, "Directly trigger npm deployment scripts against your configured Cloudflare Pages and Workers."));

    const cliActions = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap" } });
    const pagesBtn = el("button", { class: "btn btn-sm btn-primary" }, svgIcon("M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5", 14), "Deploy Pages (npm run deploy:pages)");
    pagesBtn.addEventListener("click", async () => {
      try {
        await invoke("deploy_pages_cli");
        toast("Deploy Pages started", "success");
        startPolling();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    cliActions.appendChild(pagesBtn);

    const workerBtn = el("button", { class: "btn btn-sm btn-primary" }, svgIcon("M13 10V3L4 14h7v7l9-11h-7z", 14), "Deploy Worker (npm run deploy:worker)");
    workerBtn.addEventListener("click", async () => {
      try {
        await invoke("deploy_worker_cli");
        toast("Deploy Worker started", "success");
        startPolling();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    cliActions.appendChild(workerBtn);

    cliCard.appendChild(cliActions);
    wrap.appendChild(cliCard);

    // Progress
    const progress = el("div", { class: "deploy-progress", id: "deploy-progress" });
    wrap.appendChild(progress);

    // Provider cards — 2×2 grid
    const grid = el("div", { class: "deploy-grid" });
    for (const provider of PROVIDERS) {
      grid.appendChild(providerCard(provider));
    }
    wrap.appendChild(grid);

    // Console
    wrap.appendChild(el("div", { class: "label", style: { marginTop: "1rem" } }, t("deploy.console.title")));
    const consoleEl = el("div", { class: "deploy-console", id: "deploy-console" });
    wrap.appendChild(consoleEl);

    // Security note
    wrap.appendChild(el("div", { class: "card", style: { marginTop: "1rem", background: "var(--info-dim)", borderColor: "color-mix(in oklch, var(--info) 30%, transparent)" } },
      el("div", { style: { display: "flex", gap: "0.625rem", alignItems: "flex-start" } },
        el("div", { style: { color: "var(--info)", flexShrink: "0" } }, svgIcon("M12 16v-4M12 8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z", 18)),
        el("div", {},
          el("div", { style: { fontWeight: "600", color: "var(--info)", fontSize: "0.8125rem", marginBottom: "0.25rem" } }, t("deploy.security.title")),
          el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: "1.6" } }, t("deploy.security.body"))
        )
      )
    ));

    view.appendChild(wrap);

    // Initial render: fetch status once, populate the cache, then render.
    // (Previous code called renderProgress() + renderConsole() before any
    // status was fetched, which each triggered their own invoke() call.)
    try {
      lastStatus = await invoke("deploy_status");
    } catch (e) {
      lastStatus = null;
    }
    renderProgress();
    renderConsole();
    // If a deploy is in-flight, resume polling.
    if (lastStatus && lastStatus.running) startPolling();
  };
})();
