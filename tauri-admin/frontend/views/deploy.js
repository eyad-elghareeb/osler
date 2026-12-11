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
  const { el, svgIcon, escapeHtml, t, runState, missingDeploySettings, errorText } = helpers;

  /* ─── Provider metadata ──────────────────────────────────────────── */
  //
  // Labels live here as i18n *keys*, not translated strings. This table is a
  // module-level constant, so calling t() here froze every provider name,
  // field label and hint in whatever language was active at script-load
  // time — switching to Arabic left the Deploy tab half-translated. The keys
  // are resolved in `providerCard()` at render time instead.

  const PROVIDERS = [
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
  ];

  // Providers that used to be here. Only used to say what the app cleaned up.
  let removedProviders = [];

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
      // The backend strips the blocks of providers that no longer exist, so no
      // dead credential stays on disk. It reports what it removed once.
      removedProviders = Array.isArray(savedConfig._removedProviders) ? savedConfig._removedProviders : [];
      delete savedConfig._removedProviders;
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
      toast(t("toast.error", { msg: errorText(e) }), "error");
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
      toast(t("toast.error", { msg: errorText(e) }), "error");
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
      toast(t("toast.error", { msg: errorText(e) }), "error");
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
  /* ─── Deploy via GitHub Actions — the guarded path ────────────────── */
  //
  // The app asks GitHub to run .github/workflows/deploy.yml on a named branch,
  // then reads the run back. Nothing executes on this computer, and the
  // Cloudflare credential lives in the workflow's environment secret, never in
  // this app. The repository, branch and instance are shown on screen before
  // either button can be pressed, because a deploy goes to a live address.

  const ACTIONS_STORAGE = {
    repo: "osler-actions-repo",
    ref: "osler-actions-ref",
    instance: "osler-actions-instance",
  };
  const actionsTarget = { repo: "", ref: "", instance: "" };
  let actionsRun = null;
  let actionsTimer = null;

  function loadActionsTarget() {
    try {
      actionsTarget.repo = localStorage.getItem(ACTIONS_STORAGE.repo) || "";
      actionsTarget.ref = localStorage.getItem(ACTIONS_STORAGE.ref) || "";
      actionsTarget.instance = localStorage.getItem(ACTIONS_STORAGE.instance) || "";
    } catch (e) {
      /* storage unavailable: the fields still work, they just will not stick */
    }
  }

  function saveActionsTarget() {
    try {
      localStorage.setItem(ACTIONS_STORAGE.repo, actionsTarget.repo);
      localStorage.setItem(ACTIONS_STORAGE.ref, actionsTarget.ref);
      localStorage.setItem(ACTIONS_STORAGE.instance, actionsTarget.instance);
    } catch (e) {
      /* ignore */
    }
  }

  // Read the target out of the project so the person sees the real repository,
  // branch and address instead of typing them. Anything already entered wins.
  async function detectActionsTarget() {
    // The instance's linked repository comes first: it is the one the app was
    // told to run from, and it is what the migrations view dispatches to.
    if (!actionsTarget.repo) {
      try {
        const state = await invoke("project_state");
        if (state && state.root) {
          const linked = await invoke("instances_repo", { path: state.root });
          if (linked && linked.repo) {
            actionsTarget.repo = linked.repo;
            if (!actionsTarget.ref) actionsTarget.ref = linked.branch || "main";
            saveActionsTarget();
          }
        }
      } catch (e) {
        /* no instance linked yet */
      }
    }
    if (!actionsTarget.repo || !actionsTarget.ref) {
      try {
        const info = await invoke("git_remote");
        const remote = (info && info.remote) || "";
        const m = remote.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
        if (!actionsTarget.repo && m) actionsTarget.repo = m[1] + "/" + m[2];
        if (!actionsTarget.ref && info && info.branch) actionsTarget.ref = info.branch;
      } catch (e) {
        /* no project picked yet */
      }
    }
    if (!actionsTarget.instance) {
      try {
        const cfg = await invoke("read_config");
        const url = cfg && cfg.site && cfg.site.url;
        if (typeof url === "string" && url.trim()) actionsTarget.instance = url.trim();
      } catch (e) {
        /* config not written yet */
      }
    }
  }

  function actionsField(labelKey, valueKey, hintKey) {
    const input = el("input", {
      class: "input",
      type: "text",
      value: actionsTarget[valueKey],
      spellcheck: "false",
    });
    input.addEventListener("input", () => {
      actionsTarget[valueKey] = input.value.trim();
      saveActionsTarget();
    });
    const field = el(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: "0.25rem", flex: "1 1 11rem", minWidth: "11rem" } },
      el("div", { class: "label" }, t(labelKey)),
      input
    );
    if (hintKey) {
      field.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", lineHeight: "1.5" } }, t(hintKey)));
    }
    return field;
  }

  function actionsTargetRow() {
    const row = el("div", { style: { display: "flex", gap: "0.75rem", flexWrap: "wrap", marginBottom: "1rem" } });
    row.appendChild(actionsField("deploy.actions.repo", "repo", null));
    row.appendChild(actionsField("deploy.actions.ref", "ref", null));
    row.appendChild(actionsField("deploy.actions.instance", "instance", "deploy.actions.instanceHint"));
    return row;
  }

  function parseActionsRepo() {
    const m = (actionsTarget.repo || "").trim().match(/^([^/\s]+)\/([^/\s]+)$/);
    return m ? { owner: m[1], repo: m[2] } : null;
  }

  function actionsStatusLine(run) {
    if (!run) {
      return el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("deploy.actions.noRun"));
    }
    const finished = run.status === "completed";
    const color = run.conclusion === "success"
      ? "var(--success)"
      : finished
        ? "var(--danger)"
        : "var(--info)";
    const line = el("div", { style: { display: "flex", gap: "0.625rem", alignItems: "center", flexWrap: "wrap", fontSize: "0.8125rem" } });
    line.appendChild(el("span", { style: { fontWeight: "600", color } }, runState(run.status, run.conclusion)));
    if (run.number) line.appendChild(el("span", { style: { color: "var(--text-muted)" } }, "#" + run.number));
    if (run.branch) line.appendChild(el("span", { style: { color: "var(--text-muted)" } }, run.branch));
    if (run.htmlUrl) {
      line.appendChild(el("a", { href: run.htmlUrl, target: "_blank", rel: "noopener", style: { color: "var(--accent)" } },
        t("deploy.actions.openRun")));
    }
    return line;
  }

  function actionsJobsBlock(data) {
    const box = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.5rem", marginTop: "0.75rem" } });
    const jobs = (data && data.jobs) || [];
    if (!jobs.length) return box;
    box.appendChild(el("div", { class: "label" }, t("deploy.actions.jobs")));
    for (const job of jobs) {
      const card = el("div", { style: { border: "1px solid var(--border)", borderRadius: "6px", padding: "0.5rem 0.625rem" } });
      const head = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", fontSize: "0.8125rem" } });
      head.appendChild(el("span", { style: { fontWeight: "600" } }, job.name || ""));
      head.appendChild(el("span", { style: { color: "var(--text-muted)" } }, runState(job.status, job.conclusion)));
      card.appendChild(head);
      const steps = (job.steps || []).filter((step) => step.status !== "queued");
      if (steps.length) {
        const list = el("div", { style: { marginTop: "0.375rem", display: "flex", flexDirection: "column", gap: "0.125rem" } });
        for (const step of steps) {
          const mark = step.conclusion === "success" ? "✓" : step.conclusion ? "✕" : "·";
          const color = step.conclusion === "success"
            ? "var(--success)"
            : step.conclusion
              ? "var(--danger)"
              : "var(--text-muted)";
          list.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } },
            el("span", { style: { color, marginRight: "0.375rem" } }, mark),
            step.name || ""));
        }
        card.appendChild(list);
      }
      box.appendChild(card);
    }
    return box;
  }

  function renderActionsStatus() {
    const box = document.getElementById("actions-status");
    if (!box) return;
    box.innerHTML = "";
    box.appendChild(actionsStatusLine(actionsRun && actionsRun.run));
    box.appendChild(actionsRefusalNote(actionsRun));
    box.appendChild(actionsJobsBlock(actionsRun));
  }

  // A run GitHub refuses before it starts fails with a job that has no steps,
  // so the jobs list is empty and the window used to show "failed" with nothing
  // else. The production environment only accepts one branch; a dispatch from
  // any other branch is rejected before the first step runs.
  function actionsRefusalNote(data) {
    const run = data && data.run;
    // The reason the guard published on the commit beats any sentence this
    // window could write about a failure: it is what actually refused.
    if (data && data.reason) {
      return el("div", {
        style: {
          marginTop: "0.625rem",
          padding: "0.625rem 0.75rem",
          border: "1px solid color-mix(in oklch, var(--danger) 45%, transparent)",
          borderRadius: "6px",
          fontSize: "0.8125rem",
        },
      }, t("run.reasonPublished", { reason: data.reason }));
    }
    if (!run || !data.noSteps || run.conclusion !== "failure") return el("div", {});
    return el("div", {
      style: {
        marginTop: "0.625rem",
        padding: "0.625rem 0.75rem",
        border: "1px solid color-mix(in oklch, var(--danger) 45%, transparent)",
        borderRadius: "6px",
        fontSize: "0.8125rem",
      },
    }, t("run.refusedBeforeStart", { branch: run.branch || actionsTarget.ref || "" }));
  }

  function stopActionsPolling() {
    if (actionsTimer) {
      clearTimeout(actionsTimer);
      actionsTimer = null;
    }
  }

  function startActionsPolling() {
    if (actionsTimer) return;
    actionsTimer = setTimeout(async () => {
      actionsTimer = null;
      await refreshActionsStatus(true);
    }, 5000);
  }

  async function refreshActionsStatus(silent) {
    const target = parseActionsRepo();
    if (!target || !actionsTarget.ref) {
      if (!silent) toast(t("deploy.actions.needsTarget"), "error");
      return;
    }
    try {
      const data = await invoke("gh_deploy_run_status", {
        owner: target.owner,
        repo: target.repo,
        gitRef: actionsTarget.ref,
      });
      actionsRun = data && data.found ? data : null;
      renderActionsStatus();
      const status = actionsRun && actionsRun.run ? actionsRun.run.status : "";
      if (status && status !== "completed") startActionsPolling();
      else stopActionsPolling();
    } catch (e) {
      if (!silent) toast(t("toast.error", { msg: errorText(e) }), "error");
      stopActionsPolling();
    }
  }

  // Empty when the repository has what a real deploy reads, otherwise the
  // sentence to show. A dry run needs none of it: it builds and stops, which is
  // what makes it the right first thing to press on a fresh repository.
  async function dispatchRefusal(target) {
    const state = await loadSetupState().catch(() => null);
    if (!state || state.error) return "";
    if (state.environmentExists === false) {
      return t("dispatch.missingEnvironment", { environment: state.environment || "production" });
    }
    const missing = missingDeploySettings(state, "deploy");
    if (missing === null) return "";
    if (missing.length) return t("dispatch.missingSettings", { names: missing.join(", ") });
    return "";
  }

  async function dispatchActionsDeploy(dryRun) {
    const target = parseActionsRepo();
    if (!target || !actionsTarget.ref) {
      toast(t("deploy.actions.needsTarget"), "error");
      return;
    }
    if (!dryRun) {
      const refusal = await dispatchRefusal(target);
      if (refusal) {
        toast(refusal, "error", 12000);
        return;
      }
      const ok = window.confirm(t("deploy.actions.confirmReal", {
        repo: actionsTarget.repo,
        ref: actionsTarget.ref,
        instance: actionsTarget.instance || "-",
      }));
      if (!ok) return;
    }
    try {
      await invoke("gh_dispatch_deploy", {
        owner: target.owner,
        repo: target.repo,
        gitRef: actionsTarget.ref,
        dryRun: dryRun,
      });
      toast(t("deploy.actions.dispatched"), "success");
      actionsRun = null;
      renderActionsStatus();
      setTimeout(() => refreshActionsStatus(true), 4000);
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error");
    }
  }

  function actionsCard() {
    const card = el("div", {
      class: "card",
      style: { padding: "1.25rem", marginBottom: "1.5rem", borderColor: "color-mix(in oklch, var(--accent) 40%, transparent)" },
    });
    card.appendChild(el("div", { class: "label", style: { marginBottom: "0.4rem" } }, t("deploy.actions.title")));
    card.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "1rem" } },
      t("deploy.actions.subtitle")));
    card.appendChild(actionsTargetRow());

    const row = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap" } });
    const dryBtn = el("button", { class: "btn btn-sm btn-primary" },
      svgIcon("M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8", 14),
      t("deploy.actions.dryRun"));
    dryBtn.addEventListener("click", () => dispatchActionsDeploy(true));
    row.appendChild(dryBtn);

    const realBtn = el("button", { class: "btn btn-sm", style: { background: "var(--danger)", color: "#fff", border: "none" } },
      svgIcon("M5 12l5 5L20 7", 14), t("deploy.actions.deployReal"));
    realBtn.addEventListener("click", () => dispatchActionsDeploy(false));
    row.appendChild(realBtn);

    const checkBtn = el("button", { class: "btn btn-sm" }, t("deploy.actions.refresh"));
    checkBtn.addEventListener("click", () => refreshActionsStatus(false));
    row.appendChild(checkBtn);
    card.appendChild(row);

    card.appendChild(el("div", { id: "actions-status", style: { marginTop: "1rem" } }));
    return card;
  }

  /* ─── Deploy setup — the settings the workflow reads ──────────────── */
  //
  // Everything the deploy workflow needs, set from here so nobody has to open
  // GitHub settings. The app writes each value straight to GitHub; it keeps
  // none of them. Values are never read back, only whether a name is set.

  const SETUP_ITEMS = [
    {
      id: "CF_ACCOUNT_ID",
      scope: "environment",
      labelKey: "deploy.setup.cfAccountId",
      hintKey: "deploy.setup.cfAccountIdHint",
      placeholder: "abcd1234abcd1234abcd1234abcd1234",
    },
    {
      id: "CF_PAGES_PROJECT",
      scope: "environment",
      labelKey: "deploy.setup.cfPagesProject",
      hintKey: "deploy.setup.cfPagesProjectHint",
      placeholder: "osler-mu61",
    },
    {
      id: "SITE_URL",
      scope: "repository",
      labelKey: "deploy.setup.siteUrl",
      hintKey: "deploy.setup.siteUrlHint",
      placeholder: "https://osler-mu61.pages.dev",
    },
    {
      id: "ALLOW_PRODUCTION_DEPLOY",
      scope: "repository",
      labelKey: "deploy.setup.allowDeploy",
      hintKey: "deploy.setup.allowDeployHint",
      choices: ["true", "false"],
    },
  ];

  let setupState = null;

  async function loadSetupState() {
    const target = parseActionsRepo();
    if (!target) {
      setupState = null;
      return null;
    }
    try {
      setupState = await invoke("gh_deploy_setup_state", { owner: target.owner, repo: target.repo });
    } catch (e) {
      setupState = { error: String(e) };
    }
    return setupState;
  }

  function setupNames(scope) {
    if (!setupState) return [];
    if (scope === "environment") return setupState.envVariables || [];
    return setupState.repoVariables || [];
  }

  function setupBadge(isSet) {
    return el(
      "span",
      {
        style: {
          fontSize: "0.6875rem",
          fontWeight: "600",
          padding: "0.0625rem 0.375rem",
          borderRadius: "999px",
          color: isSet ? "var(--success)" : "var(--text-muted)",
          border: "1px solid " + (isSet ? "var(--success)" : "var(--border)"),
        },
      },
      isSet ? t("deploy.setup.set") : t("deploy.setup.notSet")
    );
  }

  async function saveSetupItem(item, input) {
    const target = parseActionsRepo();
    if (!target) {
      toast(t("deploy.actions.needsTarget"), "error");
      return;
    }
    const value = String(input.value || "").trim();
    if (!value) {
      toast(t("deploy.setup.needsValue"), "error");
      return;
    }
    const command = item.scope === "environment" ? "gh_set_env_variable" : "gh_set_repo_variable";
    try {
      await invoke(command, { owner: target.owner, repo: target.repo, name: item.id, value });
      toast(t("deploy.setup.saved", { name: item.id }), "success");
      input.value = "";
      await loadSetupState();
      renderSetupPanel();
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error");
    }
  }

  function setupRow(item) {
    const isSet = setupNames(item.scope).indexOf(item.id) !== -1;
    const row = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.25rem", padding: "0.5rem 0", borderBottom: "1px solid var(--border)" } });

    const head = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" } });
    head.appendChild(el("span", { style: { fontSize: "0.8125rem", fontWeight: "600" } }, t(item.labelKey)));
    head.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } }, item.id));
    head.appendChild(setupBadge(isSet));
    row.appendChild(head);

    const controls = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" } });
    let input;
    if (item.choices) {
      input = el("select", { class: "input", style: { maxWidth: "10rem" } });
      for (const choice of item.choices) {
        input.appendChild(el("option", { value: choice }, choice));
      }
    } else {
      input = el("input", { class: "input", type: "text", placeholder: item.placeholder || "", style: { flex: "1 1 16rem" } });
    }
    controls.appendChild(input);
    const saveBtn = el("button", { class: "btn btn-sm" }, t("deploy.setup.save"));
    saveBtn.addEventListener("click", () => saveSetupItem(item, input));
    controls.appendChild(saveBtn);
    row.appendChild(controls);

    row.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", lineHeight: "1.5" } },
      t(item.hintKey) + " " + t("deploy.setup.where", {
        scope: item.scope === "environment" ? t("deploy.setup.envScope") : t("deploy.setup.repoScope"),
        env: (setupState && setupState.environment) || "production",
      })));
    return row;
  }

  // The token is typed here, sealed on the Rust side against the production
  // environment's public key, sent once, and dropped. It is never written to
  // disk, never logged, and never read back, so the field clears itself the
  // moment the request finishes, whether it worked or not.
  async function saveSecret(input) {
    const target = parseActionsRepo();
    if (!target) {
      toast(t("deploy.actions.needsTarget"), "error");
      return;
    }
    const value = String(input.value || "").trim();
    if (!value) {
      toast(t("deploy.setup.secretNeedsValue"), "error");
      return;
    }
    try {
      await invoke("gh_set_env_secret", { owner: target.owner, repo: target.repo, secret: value });
      input.value = "";
      toast(t("deploy.setup.secretSaved"), "success");
      await loadSetupState();
      renderSetupPanel();
    } catch (e) {
      input.value = "";
      toast(t("toast.error", { msg: errorText(e) }), "error");
    }
  }

  function secretRow() {
    const row = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.25rem", padding: "0.5rem 0", borderBottom: "1px solid var(--border)" } });
    const isSet = ((setupState && setupState.envSecrets) || []).indexOf("CLOUDFLARE_API_TOKEN") !== -1;
    const head = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" } });
    head.appendChild(el("span", { style: { fontSize: "0.8125rem", fontWeight: "600" } }, t("deploy.setup.secretLabel")));
    head.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } }, "CLOUDFLARE_API_TOKEN"));
    head.appendChild(setupBadge(isSet));
    row.appendChild(head);
    row.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: "1.5" } }, t("deploy.setup.secretHint")));

    const controls = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" } });
    const input = el("input", { class: "input", type: "password", placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxx", autocomplete: "off", spellcheck: "false", style: { flex: "1 1 16rem" } });
    controls.appendChild(input);
    const saveBtn = el("button", { class: "btn btn-sm" }, t("deploy.setup.save"));
    saveBtn.addEventListener("click", () => saveSecret(input));
    controls.appendChild(saveBtn);
    row.appendChild(controls);

    row.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--info)", lineHeight: "1.5" } }, t("deploy.setup.secretPending")));
    return row;
  }

  function renderSetupPanel() {
    const body = document.getElementById("deploy-setup-body");
    if (!body) return;
    body.innerHTML = "";

    if (!setupState) {
      body.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("deploy.actions.needsTarget")));
      return;
    }
    if (setupState.error) {
      body.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--danger)" } }, setupState.error));
      return;
    }
    if (setupState.environmentExists === false) {
      body.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--danger)", marginBottom: "0.5rem" } }, t("deploy.setup.envMissing")));
    }
    body.appendChild(secretRow());
    for (const item of SETUP_ITEMS) body.appendChild(setupRow(item));

    // What the two tokens have to be allowed to do. Without this, the first
    // failure is a 403 from GitHub or Cloudflare that says nothing useful.
    const scopes = el("div", { style: { marginTop: "0.75rem", fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: "1.6" } });
    scopes.appendChild(el("div", { style: { fontWeight: "600", marginBottom: "0.25rem" } }, t("deploy.setup.scopesTitle")));
    scopes.appendChild(el("div", {}, t("deploy.setup.scopesGithub")));
    scopes.appendChild(el("div", {}, t("deploy.setup.scopesCloudflare")));
    scopes.appendChild(el("div", {}, t("deploy.setup.scopesNever")));
    body.appendChild(scopes);

    const notes = setupState.notes || [];
    for (const note of notes) {
      body.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.5rem", lineHeight: "1.5" } }, note));
    }

    const reload = el("button", { class: "btn btn-sm", style: { marginTop: "0.75rem" } }, t("deploy.setup.refresh"));
    reload.addEventListener("click", async () => {
      await loadSetupState();
      renderSetupPanel();
    });
    body.appendChild(reload);
  }

  function setupCard() {
    const card = el("div", { class: "card", style: { padding: "1.25rem", marginBottom: "1.5rem", background: "var(--surface-2)" } });
    card.appendChild(el("div", { class: "label", style: { marginBottom: "0.4rem" } }, t("deploy.setup.title")));
    card.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "0.75rem", lineHeight: "1.6" } },
      t("deploy.setup.intro")));
    card.appendChild(el("div", { id: "deploy-setup-body" }));
    return card;
  }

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

    if (removedProviders.length) {
      wrap.appendChild(el("div", { class: "card", style: { padding: "0.75rem 1rem", marginBottom: "1rem", borderColor: "var(--info)" } },
        el("div", { style: { fontSize: "0.8125rem", color: "var(--info)", lineHeight: "1.6" } },
          t("deploy.migration.removed", { names: removedProviders.join(", ") }))));
    }

    // Quick-deploy panel. Built here, placed further down inside the
    // "run it on this computer" section: the guarded GitHub path comes first,
    // because it needs no credential on this machine.
    const panel = el("div", { class: "card", id: "deploy-panel", style: { marginBottom: "1rem" } });
    updateDeployPanel();

    // GitHub Actions deploy — the guarded path. Repository, branch and
    // instance are resolved and shown before either button can be pressed.
    stopActionsPolling();
    loadActionsTarget();
    await detectActionsTarget();
    wrap.appendChild(actionsCard());
    renderActionsStatus();
    refreshActionsStatus(true);

    // Setup panel — the settings the workflow reads, written to GitHub from here.
    await loadSetupState();
    wrap.appendChild(setupCard());

    // Everything that runs on this computer lives behind one disclosure, closed
    // by default: it needs Node, npm and a wrangler sign-in here, which is the
    // thing the GitHub path exists to avoid.
    const localSection = el("details", { class: "card", style: { padding: "1rem 1.25rem", marginBottom: "1.5rem" } });
    localSection.appendChild(el("summary", { style: { cursor: "pointer", fontSize: "0.8125rem", fontWeight: "600" } },
      t("deploy.actions.localToggle")));
    localSection.appendChild(el("p", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "0.5rem 0 0.75rem", lineHeight: "1.6" } },
      t("deploy.actions.localToggleNote")));
    localSection.appendChild(panel);

    // Cloudflare CLI 1-Click Deploy Actions Card
    const cliCard = el("div", { class: "card", style: { padding: "1.25rem", marginBottom: "1.5rem", background: "var(--surface-2)" } });
    cliCard.appendChild(el("div", { class: "label", style: { marginBottom: "0.4rem" } }, t("deploy.actions.localCli")));
    cliCard.appendChild(el("p", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "1rem" } }, t("deploy.actions.localCliNote")));

    const cliActions = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap" } });
    const pagesBtn = el("button", { class: "btn btn-sm btn-primary" }, svgIcon("M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5", 14), t("deploy.pagesBtn"));
    pagesBtn.addEventListener("click", async () => {
      try {
        await invoke("deploy_pages_cli");
        toast(t("deploy.pagesStarted"), "success");
        startPolling();
      } catch (e) {
        toast(t("toast.error", { msg: errorText(e) }), "error");
      }
    });
    cliActions.appendChild(pagesBtn);

    const workerBtn = el("button", { class: "btn btn-sm btn-primary" }, svgIcon("M13 10V3L4 14h7v7l9-11h-7z", 14), t("deploy.workerBtn"));
    workerBtn.addEventListener("click", async () => {
      try {
        await invoke("deploy_worker_cli");
        toast(t("deploy.workerStarted"), "success");
        startPolling();
      } catch (e) {
        toast(t("toast.error", { msg: errorText(e) }), "error");
      }
    });
    cliActions.appendChild(workerBtn);

    cliCard.appendChild(cliActions);
    localSection.appendChild(cliCard);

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

    wrap.appendChild(localSection);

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

    // The setup panel is filled only now: renderSetupPanel writes into a node it
    // looks up by id, so running it before the view is in the document left the
    // panel permanently empty.
    renderSetupPanel();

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
