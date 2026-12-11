// views/instances.js — every Osler instance this computer has, in one place.
//
// The app used to remember one project folder at a time. This view is the list
// that survives a restart: add a folder that already holds an instance, open
// one, forget one. Creating a new one still goes through the instance view, and
// the folder it defaults to is shown here so changing it is one glance away.

(function () {
  "use strict";

  const { invoke, toast, navigate, helpers } = window.OslerAdmin;
  const { el, svgIcon, t } = helpers;

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.instances = async function (view) {
    let rows = [];
    let defaultRoot = "";
    let busy = false;

    const wrap = el("div", { class: "view osler-fade-in" });

    const header = el("div", { class: "view-header" },
      el("div", {},
        el("h1", { class: "view-title" }, svgIcon("M3 7h18M3 12h18M3 17h10", 20), " " + t("instances.title")),
        el("p", { class: "view-subtitle" }, t("instances.subtitle"))));
    wrap.appendChild(header);

    const actions = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "1rem" } });

    const addBtn = el("button", { class: "btn btn-sm btn-primary" }, t("instances.addFolder"));
    addBtn.addEventListener("click", () => addFolder());
    actions.appendChild(addBtn);

    const newBtn = el("button", { class: "btn btn-sm" }, t("instances.newInstance"));
    newBtn.addEventListener("click", () => navigate("instance"));
    actions.appendChild(newBtn);

    const refreshBtn = el("button", { class: "btn btn-sm btn-ghost" }, t("common.refresh"));
    refreshBtn.addEventListener("click", () => load());
    actions.appendChild(refreshBtn);

    // Updating an instance has two shapes, and they are not equally safe.
    //
    // The repository one opens a pull request in the instance's own repository:
    // the merge is a review, nothing is written to this computer, and the run
    // has a number and a log. That is the one that stays in plain sight.
    //
    // The local one writes the upstream changes straight into the folder. It is
    // the right tool when the instance has no repository yet, and it is kept
    // behind a disclosure so it is a deliberate choice rather than the button
    // next to the other one.
    const ghUpdateBtn = el("button", { class: "btn btn-sm btn-primary" }, t("instances.updateOnGithub"));
    actions.appendChild(ghUpdateBtn);

    const advanced = el("details", { style: { marginTop: "0.5rem" } });
    advanced.appendChild(el("summary", { style: { cursor: "pointer", fontSize: "0.8125rem", color: "var(--text-muted)" } },
      t("instances.advanced")));
    const localLine = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "0.5rem 0" } },
      t("instances.updateLocalHint"));
    advanced.appendChild(localLine);
    const updateBtn = el("button", { class: "btn btn-sm" }, t("instances.updateFromMain"));
    updateBtn.addEventListener("click", () => planUpdates(updateBtn));
    advanced.appendChild(updateBtn);
    actions.appendChild(advanced);

    wrap.appendChild(actions);

    const needsLink = el("div", { style: { display: "none", fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "0.75rem" } }, "");
    wrap.appendChild(needsLink);

    const defaultLine = el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "1rem" } });
    wrap.appendChild(defaultLine);

    const planPanel = el("div", {});
    wrap.appendChild(planPanel);

    const body = el("div", {});
    wrap.appendChild(body);
    view.appendChild(wrap);

    function stateText(row) {
      if (row.state === "current") return t("instances.stateCurrent");
      if (row.state === "behind") {
        return t("instances.stateBehind", { changed: String(row.changed || 0), added: String(row.added || 0) });
      }
      if (row.state === "blocked") return t("instances.stateBlocked", { why: row.blocker || "" });
      if (row.state === "updated") {
        return t("instances.stateUpdated", { changed: String(row.updated || 0), added: String(row.added || 0) });
      }
      if (row.state === "failed") return t("instances.stateFailed", { why: row.error || "" });
      return t("instances.stateMissing");
    }

    // Ask main what it has for each instance, show it, and only then offer to
    // write anything. The plan is thrown away when the panel closes, so a stale
    // plan can never be applied to a folder that changed since.
    async function planUpdates(btn) {
      btn.disabled = true;
      planPanel.innerHTML = "";
      planPanel.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "1rem" } },
        t("common.loading")));
      try {
        const res = await invoke("instances_plan_updates", { repo: null, branch: null });
        renderPlan(res.instances || [], res.repo, res.branch);
      } catch (e) {
        planPanel.innerHTML = "";
        toast(t("toast.error", { msg: String(e) }), "error");
      } finally {
        btn.disabled = false;
      }
    }

    // An instance that is linked to a repository updates there. With more than
    // one linked instance the first one is used, and the button names it.
    // Whether the repository button can do anything is decided by the list, not
    // by the click: a disabled button with a reason next to it is honest, a
    // button that toasts "link a repository first" after being pressed is not.
    function syncRepoButton() {
      const linked = rows.filter((row) => row.repo);
      ghUpdateBtn.disabled = linked.length === 0;
      ghUpdateBtn.title = linked.length ? "" : t("instances.updateOnGithubNeedsRepo");
      ghUpdateBtn.onclick = () => updateOnGitHub(updateTarget(), ghUpdateBtn);
      needsLink.textContent = linked.length ? "" : t("instances.updateOnGithubNoLink");
      needsLink.style.display = linked.length ? "none" : "block";
    }

    // Which instance the toolbar button acts on: the first one the launch check
    // says is behind, because that is the badge the person just read. With
    // nothing behind, the first linked instance, whose run will say "nothing to
    // update" rather than pretending.
    function updateTarget() {
      const linked = rows.filter((row) => row.repo);
      if (!linked.length) return null;
      const behind = linked.find((row) => {
        const ahead = window.OslerAdminUpstream ? window.OslerAdminUpstream.stateFor(row.path) : null;
        return ahead && ahead.behind > 0;
      });
      return behind || linked[0];
    }

    async function updateOnGitHub(row, btn) {
      if (!row || !row.repo) {
        toast(t("instances.updateOnGithubNeedsRepo"), "error", 7000);
        return;
      }
      const parts = String(row.repo).split("/");
      if (parts.length !== 2) {
        toast(t("instances.updateOnGithubNeedsRepo"), "error", 7000);
        return;
      }
      const ok = window.confirm(t("instances.updateOnGithubConfirm", { repo: row.repo, name: row.name }));
      if (!ok) return;
      btn.disabled = true;
      try {
        await invoke("gh_dispatch_update", {
          owner: parts[0],
          repo: parts[1],
          gitRef: row.branch || "main",
          upstream: null,
          branch: row.branch || "main",
        });
        toast(t("instances.updateOnGithubStarted", { repo: row.repo }), "success", 7000);
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error", 9000);
      } finally {
        btn.disabled = false;
      }
    }

    function renderPlan(rows, repo, branch) {
      planPanel.innerHTML = "";
      const card = el("div", { class: "card", style: { padding: "1.25rem", marginBottom: "1rem" } });
      card.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.9375rem" } }, t("instances.planTitle")));
      card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "0.75rem" } },
        t("instances.planSource", { repo: repo || "", branch: branch || "" })));

      for (const row of rows) {
        const line = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", fontSize: "0.8125rem", marginBottom: "0.25rem" } });
        line.appendChild(el("span", { style: { fontWeight: "600" } }, row.name));
        line.appendChild(el("span", { style: { color: row.state === "behind" ? "var(--warning, var(--info))" : "var(--text-muted)" } },
          stateText(row)));
        card.appendChild(line);
      }

      const behind = rows.filter((r) => r.state === "behind");
      const foot = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", marginTop: "0.875rem" } });
      if (behind.length) {
        const go = el("button", { class: "btn btn-sm btn-primary" }, t("instances.updateThese", { count: String(behind.length) }));
        go.addEventListener("click", () => applyUpdates(go));
        foot.appendChild(go);
      } else {
        foot.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--success)" } }, t("instances.nothingToUpdate")));
      }
      const close = el("button", { class: "btn btn-sm btn-ghost" }, t("instances.planClose"));
      close.addEventListener("click", () => { planPanel.innerHTML = ""; });
      foot.appendChild(close);
      card.appendChild(foot);
      planPanel.appendChild(card);
    }

    async function applyUpdates(btn) {
      const ok = window.confirm(t("instances.updateConfirm"));
      if (!ok) return;
      btn.disabled = true;
      btn.textContent = t("common.loading");
      try {
        const res = await invoke("instances_update_all", { repo: null, branch: null });
        const results = (res && res.results) || [];
        const failed = results.filter((r) => r.state === "failed").length;
        toast(failed ? t("instances.updateSomeFailed", { count: String(failed) }) : t("instances.updateDone"),
          failed ? "error" : "success", failed ? 7000 : 4000);
        renderPlan(results, res.repo, res.branch);
        await load();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      } finally {
        btn.disabled = false;
      }
    }

    async function addFolder() {
      try {
        const folder = await invoke("plugin:dialog|open", {
          options: { directory: true, title: t("instances.addFolder"), multiple: false },
        });
        if (typeof folder !== "string" || !folder) return;
        await invoke("instances_add", { path: folder });
        toast(t("instances.added", { name: folder }), "success");
        await load();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    }

    async function openInstance(row) {
      try {
        await invoke("set_project_root", { root: row.path });
        await window.OslerAdmin.refreshProjectState();
        toast(t("instances.opened", { name: row.name }), "success");
        navigate("dashboard");
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    }

    async function forget(row) {
      const ok = window.confirm(t("instances.removeConfirm", { name: row.name, path: row.path }));
      if (!ok) return;
      try {
        await invoke("instances_remove", { path: row.path });
        toast(t("instances.removed", { name: row.name }), "success");
        await load();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    }

    function stateChip(row) {
      const ok = row.exists && row.isInstance;
      return el("span", {
        style: {
          fontSize: "0.6875rem",
          fontWeight: "600",
          padding: "0.125rem 0.5rem",
          borderRadius: "999px",
          color: ok ? "var(--success)" : "var(--danger)",
          background: ok ? "rgba(34, 197, 94, 0.12)" : "rgba(239, 68, 68, 0.12)",
        },
      }, ok ? t("instances.ready") : t("instances.broken"));
    }

    function rowCard(row) {
      const card = el("div", { class: "card", style: { padding: "1rem 1.25rem", marginBottom: "0.75rem" } });
      const top = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" } });
      top.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.9375rem" } }, row.name));
      top.appendChild(stateChip(row));
      // The launch check asks GitHub whether main is ahead of this instance's
      // repository. Only a real "yes" puts a badge here.
      const ahead = window.OslerAdminUpstream ? window.OslerAdminUpstream.stateFor(row.path) : null;
      if (ahead) {
        // The badge is the action, not a label next to one: following it opens
        // this instance's update in its own repository, in one click.
        const badge = el("button", {
          type: "button",
          title: t("instances.upstreamAction", { name: row.name }),
          style: {
            fontSize: "0.6875rem",
            fontWeight: "600",
            padding: "0.125rem 0.5rem",
            borderRadius: "999px",
            border: "1px solid transparent",
            cursor: row.repo ? "pointer" : "help",
            color: "var(--warning, var(--info))",
            background: "rgba(250, 204, 21, 0.14)",
          },
        }, t(window.OslerAdminUpstream.badgeKey(ahead), { count: String(ahead.behind) }));
        badge.addEventListener("click", () => {
          if (!row.repo) {
            toast(t("instances.upstreamNeedsRepo", { name: row.name }), "error", 9000);
            return;
          }
          updateOnGitHub(row, badge);
        });
        top.appendChild(badge);
      }
      if (row.coreVersion) {
        top.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } },
          String(row.coreVersion).slice(0, 7)));
      }
      card.appendChild(top);
      card.appendChild(el("div", {
        style: { fontSize: "0.75rem", color: "var(--text-muted)", fontFamily: "var(--font-mono)", marginTop: "0.25rem", wordBreak: "break-all" },
      }, row.path));

      // Where the instance lives on GitHub. Typing it here is the link step:
      // deploys, migrations and updates run as workflows in that repository,
      // so the Cloudflare credential never has to exist on this computer.
      const repoLine = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center", marginTop: "0.5rem" } });
      repoLine.appendChild(el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } },
        t("instances.repoLabel")));
      const repoInput = el("input", {
        type: "text",
        class: "input",
        value: row.repo || "",
        placeholder: t("instances.repoPlaceholder"),
        style: { flex: "1", minWidth: "12rem" },
      });
      const branchInput = el("input", {
        type: "text",
        class: "input",
        value: row.branch || "main",
        placeholder: t("instances.repoBranch"),
        style: { width: "7rem" },
      });
      const saveRepo = el("button", { class: "btn btn-sm" }, t("instances.repoSave"));
      saveRepo.addEventListener("click", async () => {
        saveRepo.disabled = true;
        try {
          const res = await invoke("instances_set_repo", {
            path: row.path,
            repo: repoInput.value,
            branch: branchInput.value,
          });
          toast(t("instances.repoSaved", { repo: res.repo || t("instances.repoNone"), name: row.name }), "success");
          await load();
        } catch (e) {
          toast(t("toast.error", { msg: String(e) }), "error", 7000);
        } finally {
          saveRepo.disabled = false;
        }
      });
      repoLine.appendChild(repoInput);
      repoLine.appendChild(el("span", { class: "label", style: { whiteSpace: "nowrap" } }, t("instances.repoBranchLabel")));
      repoLine.appendChild(branchInput);
      repoLine.appendChild(saveRepo);
      card.appendChild(repoLine);
      if (row.repo) {
        card.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.25rem" } },
          t("instances.repoLinked", { repo: row.repo, branch: row.branch || "main" })));
      }

      const btns = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", marginTop: "0.75rem" } });
      const openBtn = el("button", { class: "btn btn-sm", disabled: !row.isInstance ? true : false }, t("instances.open"));
      openBtn.addEventListener("click", () => openInstance(row));
      btns.appendChild(openBtn);
      const removeBtn = el("button", { class: "btn btn-sm btn-ghost" }, t("instances.remove"));
      removeBtn.addEventListener("click", () => forget(row));
      btns.appendChild(removeBtn);
      card.appendChild(btns);
      return card;
    }

    // The first thing a new window shows. An empty list with one sentence told
    // him nothing about what to do, so this spells out the three moves in the
    // order they make sense, and says that skipping any of them loses nothing.
    function firstRunPanel() {
      const card = el("div", { class: "card", style: { padding: "1.25rem" } });
      card.appendChild(el("div", { style: { fontWeight: "600", fontSize: "1rem", marginBottom: "0.35rem" } }, t("firstRun.title")));
      card.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "1rem" } }, t("firstRun.intro")));

      const steps = [
        { title: "firstRun.newTitle", body: "firstRun.newBody", action: "firstRun.newAction", go: () => navigate("instance") },
        { title: "firstRun.addTitle", body: "firstRun.addBody", action: "firstRun.addAction", go: () => addFolder() },
        { title: "firstRun.gitTitle", body: "firstRun.gitBody", action: "firstRun.gitAction", go: () => navigate("git") },
      ];

      steps.forEach((step, i) => {
        const row = el("div", {
          class: "first-run-step",
          style: {
            display: "flex", gap: "0.75rem", alignItems: "flex-start",
            padding: "0.75rem 0",
            borderTop: i === 0 ? "none" : "1px solid var(--border)",
          },
        });
        row.appendChild(el("div", {
          style: {
            flex: "0 0 auto", width: "1.5rem", height: "1.5rem", borderRadius: "999px",
            display: "flex", alignItems: "center", justifyContent: "center",
            background: "var(--primary-dim)", color: "var(--primary)",
            fontSize: "0.75rem", fontWeight: "600",
          },
        }, String(i + 1)));
        const text = el("div", { style: { flex: "1 1 auto" } });
        text.appendChild(el("div", { style: { fontWeight: "600", marginBottom: "0.15rem" } }, t(step.title)));
        text.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t(step.body)));
        row.appendChild(text);
        const btn = el("button", { class: "btn btn-sm" }, t(step.action));
        btn.addEventListener("click", step.go);
        row.appendChild(btn);
        card.appendChild(row);
      });

      card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.75rem" } }, t("firstRun.later")));
      return card;
    }

    function render() {

      syncRepoButton();
      body.innerHTML = "";
      // With nothing in the list, "Update from main" and "Update on GitHub"
      // have nothing to act on, so they are not offered.
      const hasRows = rows.length > 0;
      advanced.style.display = hasRows ? "" : "none";
      ghUpdateBtn.style.display = hasRows ? "" : "none";
      if (!hasRows) {
        body.appendChild(firstRunPanel());
        return;
      }
      for (const row of rows) body.appendChild(rowCard(row));
    }

    async function load() {
      if (busy) return;
      busy = true;
      // Ask GitHub again on every refresh; the answer may land after the rows
      // are drawn, and the subscription below redraws them when it does.
      if (window.OslerAdminUpstream) window.OslerAdminUpstream.start();
      body.innerHTML = "";
      body.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("common.loading")));
      try {
        const res = await invoke("instances_list");
        rows = (res && res.instances) || [];
        if (!defaultRoot) {
          const root = await invoke("instances_default_root").catch(() => null);
          if (root && root.path) defaultRoot = root.path;
        }
        defaultLine.textContent = defaultRoot ? t("instances.defaultRoot", { path: defaultRoot }) : "";
      } catch (e) {
        rows = [];
        toast(t("toast.error", { msg: String(e) }), "error");
      } finally {
        busy = false;
        render();
      }
    }

    if (window.OslerAdminUpstream) {
      const unsubscribe = window.OslerAdminUpstream.subscribe(() => {
        // The view may have been replaced while GitHub was answering.
        if (!body.isConnected) {
          unsubscribe();
          return;
        }
        render();
      });
    }

    await load();
  };
})();
