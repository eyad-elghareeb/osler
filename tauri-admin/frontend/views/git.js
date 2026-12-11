// views/git.js — Status, stage, commit, push, pull.

(function () {
  "use strict";

  const { invoke, toast, helpers, requireProject } = window.OslerAdmin;
  const { el, svgIcon, escapeHtml, t } = helpers;

  // Handles refresh() reaches for, set when the view mounts.
  let commitBtnEl = null;
  let stagedHintEl = null;
  let lastRemote = "";
  let lastBranch = "";

  async function refresh() {
    const body = document.getElementById("git-table-body");
    const remoteEl = document.getElementById("git-remote");
    const branchEl = document.getElementById("git-branch");
    const statusSummary = document.getElementById("git-status-summary");
    if (!body) return;
    body.innerHTML = "";

    let remote = "", branch = "";
    try {
      const r = await invoke("git_remote");
      remote = r.remote || t("git.remoteNotSet");
      branch = r.branch || t("git.branchNotSet");
    } catch (e) {
      remote = t("git.remoteNotSet");
      branch = t("git.branchNotSet");
    }
    if (remoteEl) remoteEl.textContent = remote;
    if (branchEl) branchEl.textContent = branch;
    lastRemote = remote;
    lastBranch = branch;

    let entries = [];
    try {
      const res = await invoke("git_status");
      entries = res.entries || [];
    } catch (e) {
      if (statusSummary) statusSummary.textContent = t("toast.error", { msg: String(e) });
      return;
    }

    // Nothing staged means nothing to save as a version: the button says so by
    // being unavailable, and the line under it says what to do instead.
    const staged = entries.filter((e) => !/^[ ?]/.test(String(e.status || ""))).length;
    if (commitBtnEl) commitBtnEl.disabled = staged === 0;
    if (stagedHintEl) stagedHintEl.style.display = staged === 0 ? "" : "none";

    if (statusSummary) {
      if (entries.length === 0) {
        statusSummary.textContent = t("git.status.clean");
      } else {
        statusSummary.textContent = t("git.status.dirty", { n: entries.length });
      }
    }

    if (entries.length === 0) {
      body.appendChild(el("tr", {}, el("td", { colspan: "3" },
        el("div", { class: "empty-state", style: { padding: "2rem 1rem" } },
          el("div", { class: "empty-state-text" }, t("git.empty"))
        )
      )));
      return;
    }

    for (const e of entries) {
      const tr = el("tr", {});
      tr.appendChild(el("td", {}, el("span", { class: "badge " + badgeClassFor(e.status) }, e.status || "?")));
      tr.appendChild(el("td", { style: { fontFamily: "var(--font-mono)", fontSize: "0.75rem" } }, e.path));
      tr.appendChild(el("td", { style: { textAlign: "end" } },
        el("button", {
          class: "btn btn-ghost btn-sm",
          onClick: async () => {
            try {
              await invoke("git_add", { paths: [e.path] });
              toast(t("toast.saved"), "success");
              refresh();
            } catch (err) {
              toast(t("toast.error", { msg: String(err) }), "error");
            }
          },
        }, t("git.stageSelected"))
      ));
      body.appendChild(tr);
    }
  }

  // One line, once, where a word first appears on this page.
  function note(text) {
    return el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.7 } }, text);
  }

  function badgeClassFor(status) {
    if (!status) return "";
    const xy = status.trim();
    if (xy.includes("M")) return "accent";
    if (xy.includes("A")) return "success";
    if (xy.includes("D")) return "danger";
    if (xy.includes("?")) return "";
    return "primary";
  }

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.git = async function (view) {
    if (!requireProject()) {
      window.OslerAdmin.navigate("dashboard");
      return;
    }

    const wrap = el("div", { class: "view osler-fade-in" });
    const header = el("div", { class: "view-header" });
    header.appendChild(el("div", {},
      el("h1", {}, t("git.title")),
      el("p", { class: "subtitle" }, t("git.subtitle"))
    ));
    const headerActions = el("div", { class: "view-header-actions" });
    const refreshBtn = el("button", { class: "btn btn-ghost btn-sm" }, svgIcon("M21 12a9 9 0 1 1-9-9c2.39 0 4.68.94 6.36 2.64L21 9", 14), t("git.refresh"));
    refreshBtn.addEventListener("click", refresh);
    headerActions.appendChild(refreshBtn);
    header.appendChild(headerActions);
    wrap.appendChild(header);

    // Remote + branch info
    const infoGrid = el("div", { class: "grid grid-2", style: { marginBottom: "1rem" } });
    infoGrid.appendChild(el("div", { class: "card" },
      el("div", { class: "label", style: { marginBottom: "0.375rem" } }, t("git.remote")),
      el("div", { id: "git-remote", style: { fontFamily: "var(--font-mono)", fontSize: "0.8125rem", wordBreak: "break-all" } }, "…")
    ));
    infoGrid.appendChild(el("div", { class: "card" },
      el("div", { class: "label", style: { marginBottom: "0.375rem" } }, t("git.branch")),
      el("div", { id: "git-branch", style: { fontFamily: "var(--font-mono)", fontSize: "0.8125rem" } }, "…"),
      note(t("git.termBranch"))
    ));
    wrap.appendChild(infoGrid);

    // Commit bar
    const commitBar = el("div", { class: "card", style: { display: "flex", gap: "0.5rem", marginBottom: "1rem", alignItems: "center", flexWrap: "wrap" } });

    // "Start content session" shortcut — jumps to GitHub → Content Session tab
    // where the user can pick a base branch + create a working branch + push + open PR.
    const sessionBtn = el("button", { class: "btn btn-accent btn-sm", type: "button", title: t("git.sessionHint") },
      el("span", { style: { display: "inline-flex", alignItems: "center", gap: "0.375rem" } },
        svgIcon("M12 2 4 6v6c0 5 3.5 8 8 10 4.5-2 8-5 8-10V6z", 14),
        t("git.startSession")
      )
    );
    sessionBtn.addEventListener("click", () => {
      // Tell the GitHub view to open on the session tab. The route is
      // "run-publish" — `github` is a tab of that view, not a registered
      // route, so navigating to it hit the "Route not found" branch and the
      // button silently did nothing.
      window.__oslerGhTab = "session";
      window.OslerAdmin.navigate("run-publish");
    });
    commitBar.appendChild(sessionBtn);

    const msgInput = el("input", {
      class: "input",
      id: "git-commit-msg",
      placeholder: t("git.commitPlaceholder"),
      style: { flex: "1", minWidth: "200px" },
    });
    msgInput.value = t("git.commitDefault");
    commitBar.appendChild(msgInput);
    const stageAllBtn = el("button", { class: "btn btn-sm" }, t("git.stageAll"));
    stageAllBtn.addEventListener("click", async () => {
      try {
        await invoke("git_add", { paths: ["public/osler-content"] });
        toast(t("toast.saved"), "success");
        refresh();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    commitBar.appendChild(stageAllBtn);
    const commitBtn = el("button", { class: "btn btn-primary btn-sm" }, t("git.commit"));
    commitBtnEl = commitBtn;
    commitBtn.addEventListener("click", async () => {
      try {
        await invoke("git_commit", { message: msgInput.value });
        toast(t("git.commitDone", { message: msgInput.value }), "success");
        refresh();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    commitBar.appendChild(commitBtn);
    const pushBtn = el("button", { class: "btn btn-accent btn-sm" }, t("git.push"));
    pushBtn.addEventListener("click", async () => {
      // This is the button that puts content on his live site. It asks first,
      // and the question names what is being sent and where.
      const named = lastRemote && lastRemote !== t("git.remoteNotSet") && lastBranch && lastBranch !== t("git.branchNotSet");
      const ok = window.confirm(named
        ? t("git.pushConfirm", { remote: lastRemote, branch: lastBranch })
        : t("git.pushConfirmBare"));
      if (!ok) return;
      try {
        await invoke("git_push");
        toast(t("git.pushDone"), "success");
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    commitBar.appendChild(pushBtn);
    const pullBtn = el("button", { class: "btn btn-sm" }, t("git.pull"));
    pullBtn.addEventListener("click", async () => {
      // Bringing the newest versions in on top of unsaved work is the one thing
      // here that can collide with what he wrote, so the question says so.
      const dirty = document.querySelectorAll("#git-table-body tr").length;
      const named = lastRemote && lastRemote !== t("git.remoteNotSet") && lastBranch && lastBranch !== t("git.branchNotSet");
      const ok = window.confirm(named
        ? t(dirty > 0 ? "git.pullConfirmDirty" : "git.pullConfirm", { remote: lastRemote, branch: lastBranch })
        : t(dirty > 0 ? "git.pullConfirmDirtyBare" : "git.pullConfirmBare"));
      if (!ok) return;
      try {
        await invoke("git_pull");
        toast(t("git.pullDone"), "success");
        refresh();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    commitBar.appendChild(pullBtn);
    wrap.appendChild(commitBar);
    // Stage all is deliberately narrow, and says so rather than quietly
    // including files he never looked at.
    wrap.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "-0.5rem 0 0.5rem", lineHeight: 1.6 } }, t("git.stageAllScope")));
    stagedHintEl = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "-0.25rem 0 0.5rem", lineHeight: 1.6 } }, t("git.nothingStaged"));
    wrap.appendChild(stagedHintEl);
    wrap.appendChild(el("div", { style: { margin: "0 0 1rem" } },
      note(t("git.termStage")),
      note(t("git.termCommit")),
      note(t("git.termPush")),
      note(t("git.termPull"))
    ));

    // Status table
    wrap.appendChild(el("div", { class: "label", style: { marginTop: "0.5rem", textTransform: "none", letterSpacing: "normal", fontSize: "0.8125rem" } }, t("git.status")));
    wrap.appendChild(note(t("git.termWorkingTree")));
    const summary = el("div", { id: "git-status-summary", style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "0.5rem" } }, "…");
    wrap.appendChild(summary);

    const table = el("table", { class: "table" });
    const thead = el("thead", {}, el("tr", {},
      el("th", {}, t("git.colWhatChanged")),
      el("th", {}, t("git.colPath")),
      el("th", { style: { textAlign: "end" } }, "")
    ));
    table.appendChild(thead);
    const tbody = el("tbody", { id: "git-table-body" });
    table.appendChild(tbody);
    wrap.appendChild(table);

    view.appendChild(wrap);
    await refresh();
  };
})();
