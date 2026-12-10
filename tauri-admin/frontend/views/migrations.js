// views/migrations.js — Database migrations, with a backup in front of them.
//
// Each database the Worker declares gets a card: what wrangler says is still
// pending, when it was last backed up, and one button that applies. The apply
// button stays disabled until a usable backup exists, because a migration that
// goes wrong cannot be fixed by deploying again.

(function () {
  "use strict";

  const { invoke, toast, helpers } = window.OslerAdmin;
  const { el, svgIcon, t } = helpers;

  let targets = [];
  let state = {}; // database -> { pending, applied, checked, backup, busy }

  function stateFor(database) {
    if (!state[database]) state[database] = { pending: [], applied: [], checked: false, backup: null, backups: [], bookmarks: [], busy: false };
    return state[database];
  }

  function muted(text, extra) {
    return el("span", { style: Object.assign({ fontSize: "0.75rem", color: "var(--text-muted)" }, extra || {}) }, text);
  }

  async function loadTargets() {
    const res = await invoke("d1_targets");
    targets = (res && res.targets) || [];
    for (const target of targets) {
      const s = stateFor(target.database);
      if (!s.backup && target.backup) s.backup = target.backup;
      await loadBackups(target.database);
    }
  }

  // The restore list is every backup this app wrote for this database, newest
  // first. The backend builds it from the file names it produced itself, so a
  // file dropped into the folder by hand never becomes a restore target.
  async function loadBackups(database) {
    const s = stateFor(database);
    try {
      const res = await invoke("d1_backups", { database });
      s.backups = (res && res.backups) || [];
    } catch (e) {
      s.backups = [];
    }
    try {
      const res = await invoke("d1_bookmarks", { database });
      s.bookmarks = (res && res.bookmarks) || [];
    } catch (e) {
      s.bookmarks = [];
    }
  }

  // The undo for a migration is a D1 Time Travel bookmark, taken in the same
  // run: an exported dump cannot be relied on here, because export does not
  // support a database that contains virtual tables and this schema has an
  // FTS5 table.
  async function takeBookmark(database) {
    const s = stateFor(database);
    s.busy = true;
    render();
    try {
      const res = await invoke("d1_bookmark", { database });
      toast(t("migrations.bookmarkDone", { database }), "success");
      s.bookmarks = (res && res.history) || [];
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error", 8000);
    } finally {
      s.busy = false;
      render();
    }
  }

  async function restoreBookmark(database, entry) {
    const s = stateFor(database);
    const ok = window.confirm(t("migrations.restoreBookmarkConfirm", { database, when: entry.when }));
    if (!ok) return;
    s.busy = true;
    render();
    try {
      const res = await invoke("d1_restore_bookmark", { database, bookmark: entry.bookmark });
      toast(t("migrations.restoreBookmarkDone", { database, when: entry.when }), "success", 6000);
      if (res && res.beforeBookmark) {
        toast(t("migrations.restoreBookmarkBefore", { bookmark: res.beforeBookmark }), "info", 9000);
      }
      await loadBackups(database);
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error", 9000);
    } finally {
      s.busy = false;
      render();
    }
  }

  async function restore(database, entry) {
    const s = stateFor(database);
    const ok = window.confirm(t("migrations.restoreConfirm", { database, when: entry.when }));
    if (!ok) return;
    s.busy = true;
    render();
    try {
      const res = await invoke("d1_restore", { database, backup: entry.name });
      toast(t("migrations.restoreDone", { database, when: entry.when }), "success");
      if (res && res.safetyBackup) {
        toast(t("migrations.restoreSafety", { path: res.safetyBackup }), "info", 8000);
      }
      await loadBackups(database);
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    } finally {
      s.busy = false;
      render();
    }
  }

  async function checkStatus(database) {
    const s = stateFor(database);
    s.busy = true;
    render();
    try {
      const res = await invoke("d1_migration_status", { database });
      s.pending = res.pending || [];
      s.applied = res.applied || [];
      s.checked = true;
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    } finally {
      s.busy = false;
      render();
    }
  }

  async function backup(database) {
    const s = stateFor(database);
    s.busy = true;
    render();
    try {
      const res = await invoke("d1_backup", { database });
      s.backup = { path: res.path, bytes: res.bytes };
      toast(t("migrations.backupDone", { database }), "success");
      await loadBackups(database);
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    } finally {
      s.busy = false;
      render();
    }
  }

  async function apply(database) {
    const s = stateFor(database);
    const ok = window.confirm(
      t("migrations.applyConfirm", { database, count: String(s.pending.length) })
    );
    if (!ok) return;
    s.busy = true;
    render();
    try {
      await invoke("d1_apply_migrations", { database });
      toast(t("migrations.applied", { database }), "success");
      await checkStatus(database);
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    } finally {
      s.busy = false;
      render();
    }
  }

  function statusLine(target) {
    const s = stateFor(target.database);
    if (!s.checked) {
      return el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("migrations.notChecked"));
    }
    if (!s.pending.length) {
      return el("div", { style: { fontSize: "0.8125rem", color: "var(--success)", fontWeight: "600" } },
        t("migrations.upToDate", { count: String(s.applied.length) }));
    }
    const box = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.25rem" } });
    box.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--warning, var(--info))", fontWeight: "600" } },
      t("migrations.pending", { count: String(s.pending.length) })));
    const list = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.125rem" } });
    for (const name of s.pending) {
      list.appendChild(el("code", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, name));
    }
    box.appendChild(list);
    return box;
  }

  function backupLine(target) {
    const s = stateFor(target.database);
    if (!s.backup) {
      return el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, t("migrations.noBackup"));
    }
    const kb = Math.max(1, Math.round((s.backup.bytes || 0) / 1024));
    return el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: "1.5" } },
      t("migrations.backupAt", { kb: String(kb) }) + " " + s.backup.path);
  }

  function bookmarksSection(target) {
    const s = stateFor(target.database);
    const wrap = el("div", {
      style: { marginTop: "1rem", borderTop: "1px solid var(--border, #e5e7eb)", paddingTop: "0.75rem" },
    });
    wrap.appendChild(el("div", { style: { fontSize: "0.8125rem", fontWeight: "600", marginBottom: "0.375rem" } },
      t("migrations.bookmarksTitle")));
    if (!s.bookmarks.length) {
      wrap.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } },
        t("migrations.bookmarksEmpty")));
      return wrap;
    }
    const list = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.375rem" } });
    for (const entry of s.bookmarks) {
      const row = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" } });
      row.appendChild(muted(new Date(entry.at * 1000).toLocaleString()));
      row.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } }, entry.bookmark));
      const btn = el("button", { class: "btn btn-sm", disabled: s.busy ? true : false },
        t("migrations.restoreBookmark"));
      btn.addEventListener("click", () => restoreBookmark(target.database, { ...entry, when: new Date(entry.at * 1000).toLocaleString() }));
      row.appendChild(btn);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    wrap.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.375rem" } },
      t("migrations.bookmarksNote")));
    return wrap;
  }

  function backupsSection(target) {
    const s = stateFor(target.database);
    const wrap = el("div", {
      style: { marginTop: "1rem", borderTop: "1px solid var(--border, #e5e7eb)", paddingTop: "0.75rem" },
    });
    wrap.appendChild(el("div", { style: { fontSize: "0.8125rem", fontWeight: "600", marginBottom: "0.375rem" } },
      t("migrations.backupsTitle")));
    if (!s.backups.length) {
      wrap.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } },
        t("migrations.backupsEmpty")));
      return wrap;
    }
    const list = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.375rem" } });
    for (const entry of s.backups) {
      const row = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" } });
      row.appendChild(muted(entry.when));
      row.appendChild(muted(Math.max(1, Math.round((entry.bytes || 0) / 1024)) + " KB"));
      row.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } }, entry.name));
      const btn = el("button", { class: "btn btn-sm", disabled: s.busy ? true : false },
        t("migrations.restore"));
      btn.addEventListener("click", () => restore(target.database, entry));
      row.appendChild(btn);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    wrap.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.375rem" } },
      t("migrations.restoreNote")));
    return wrap;
  }

  function targetCard(target) {
    const s = stateFor(target.database);
    const card = el("div", { class: "card", style: { padding: "1.25rem", marginBottom: "1rem" } });

    const head = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap", marginBottom: "0.5rem" } });
    head.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.9375rem" } }, target.database));
    head.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } }, target.binding));
    head.appendChild(muted(target.migrationsDir));
    card.appendChild(head);

    card.appendChild(statusLine(target));
    card.appendChild(el("div", { style: { marginTop: "0.5rem" } }, backupLine(target)));

    const row = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", marginTop: "0.875rem" } });
    const checkBtn = el("button", { class: "btn btn-sm", disabled: s.busy ? true : false },
      t("migrations.check"));
    checkBtn.addEventListener("click", () => checkStatus(target.database));
    row.appendChild(checkBtn);

    const bookmarkBtn = el("button", { class: "btn btn-sm", disabled: s.busy ? true : false },
      t("migrations.bookmark"));
    bookmarkBtn.addEventListener("click", () => takeBookmark(target.database));
    row.appendChild(bookmarkBtn);

    const backupBtn = el("button", { class: "btn btn-sm", disabled: s.busy ? true : false },
      t("migrations.backup"));
    backupBtn.addEventListener("click", () => backup(target.database));
    row.appendChild(backupBtn);

    const canApply = !s.busy && s.checked && s.pending.length > 0;
    const applyBtn = el("button", {
      class: "btn btn-sm",
      style: { background: canApply ? "var(--danger)" : "", color: canApply ? "#fff" : "", border: canApply ? "none" : "" },
      disabled: canApply ? false : true,
      title: t("migrations.applyHint"),
    }, t("migrations.apply"));
    applyBtn.addEventListener("click", () => apply(target.database));
    row.appendChild(applyBtn);
    card.appendChild(row);
    card.appendChild(bookmarksSection(target));
    card.appendChild(backupsSection(target));

    return card;
  }

  function render() {
    const body = document.getElementById("migrations-body");
    if (!body) return;
    body.innerHTML = "";
    if (!targets.length) {
      body.appendChild(el("div", { class: "card", style: { padding: "1.25rem" } },
        el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("migrations.empty"))));
      return;
    }
    for (const target of targets) body.appendChild(targetCard(target));
  }

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.migrations = async function (view) {
    const wrap = el("div", { class: "view osler-fade-in" });

    const header = el("div", { class: "view-header" },
      el("div", {},
        el("h1", { class: "view-title" }, svgIcon("M4 7h16M4 12h16M4 17h10", 20), " " + t("migrations.title")),
        el("p", { class: "view-subtitle" }, t("migrations.subtitle"))));
    const refresh = el("button", { class: "btn btn-sm" }, t("migrations.refresh"));
    refresh.addEventListener("click", async () => {
      try {
        await loadTargets();
        render();
      } catch (e) {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    });
    header.appendChild(refresh);
    wrap.appendChild(header);

    wrap.appendChild(el("div", { id: "migrations-body" }));
    view.appendChild(wrap);

    try {
      await loadTargets();
    } catch (e) {
      toast(t("toast.error", { msg: String(e) }), "error");
    }
    render();
  };
})();
