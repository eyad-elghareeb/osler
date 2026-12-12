// views/migrations.js — Database migrations, with a backup in front of them.
//
// Each database the Worker declares gets a card: what wrangler says is still
// pending, when it was last backed up, and one button that applies. The apply
// button stays disabled until a usable backup exists, because a migration that
// goes wrong cannot be fixed by deploying again.

(function () {
  "use strict";

  const { invoke, toast, helpers } = window.OslerAdmin;
  const { el, svgIcon, t, formatWhen, missingDeploySettings, errorText } = helpers;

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

  // ── running the same change on GitHub ────────────────────────────────────
  //
  // The instance lives in a repository. When it does, the change can run as a
  // workflow there instead of locally: the Cloudflare credential stays in
  // GitHub, the run has a number and a log, and the bookmark it takes is
  // published back here so the undo points stay in one list.

  const GH_STORAGE = { repo: "osler-admin-migrate-repo", ref: "osler-admin-migrate-ref" };

  function ghState(database) {
    const s = stateFor(database);
    if (!s.gh) {
      s.gh = { repo: "", ref: "main", run: null, busy: false, note: "", loaded: false };
    }
    if (!s.gh.loaded) {
      try {
        s.gh.repo = localStorage.getItem(GH_STORAGE.repo) || "";
        s.gh.ref = localStorage.getItem(GH_STORAGE.ref) || "main";
      } catch (e) {}
      s.gh.loaded = true;
    }
    return s.gh;
  }

  // "owner/name" is the only shape GitHub accepts, and a typo has to be caught
  // here: the app cannot guess which repository holds the instance.
  function splitRepo(value) {
    const parts = String(value || "").trim().split("/");
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) return null;
    return { owner: parts[0].trim(), repo: parts[1].trim() };
  }

  function rememberGh(database) {
    const gh = ghState(database);
    try {
      localStorage.setItem(GH_STORAGE.repo, gh.repo);
      localStorage.setItem(GH_STORAGE.ref, gh.ref);
    } catch (e) {}
  }

  // Empty when the branch is fine, otherwise the sentence to show. A repository
  // with no `production` environment, or one that accepts every branch, has
  // nothing to refuse here.
  async function branchRefusal(target, branch) {
    let policy = null;
    try {
      policy = await invoke("gh_environment_policy", { owner: target.owner, repo: target.repo });
    } catch (e) {
      // The check is a courtesy, not a gate: if it cannot be read, the dispatch
      // itself still reports what GitHub says.
      return "";
    }
    if (!policy || !policy.restricted) return "";
    if (policy.protectedOnly) {
      return t("migrations.githubProtectedOnly", { branch });
    }
    const allowed = policy.branches || [];
    if (!allowed.length || allowed.includes(branch)) return "";
    return t("migrations.githubBranchRefused", { branch, allowed: allowed.join(", ") });
  }

  // Empty when the repository has what a migration run reads from it. The
  // workflow takes its Cloudflare token and account from the repository's
  // production environment, so a missing one stops the run at wrangler with a
  // message about environment variables rather than about the setting.
  async function settingsRefusal(target) {
    let state = null;
    try {
      state = await invoke("gh_deploy_setup_state", { owner: target.owner, repo: target.repo });
    } catch (e) {
      return "";
    }
    if (!state || state.error) return "";
    if (state.environmentExists === false) {
      return t("dispatch.missingEnvironment", { environment: state.environment || "production" });
    }
    const missing = missingDeploySettings(state, "migrate");
    if (missing === null) return "";
    if (missing.length) return t("dispatch.missingSettings", { names: missing.join(", ") });
    return "";
  }

  async function dispatchOnGitHub(database, action) {
    const gh = ghState(database);
    const target = splitRepo(gh.repo);
    if (!target) {
      toast(t("migrations.githubNoRepo"), "error");
      return;
    }
    if (!gh.ref.trim()) {
      toast(t("migrations.githubNoBranch"), "error");
      return;
    }
    if (action === "apply") {
      const ok = window.confirm(t("migrations.githubApplyConfirm", {
        database,
        repo: gh.repo.trim(),
      }));
      if (!ok) return;
    }
    // The workflow declares the `production` environment, and GitHub rejects a
    // job whose branch that environment does not accept before it runs a single
    // step - a failure with no log to read. Ask first, so the person gets a
    // sentence instead of a red run.
    const refusal = await branchRefusal(target, gh.ref.trim());
    if (refusal) {
      toast(refusal, "error", 10000);
      return;
    }
    const settings = await settingsRefusal(target);
    if (settings) {
      toast(settings, "error", 12000);
      return;
    }
    gh.busy = true;
    gh.note = "";
    render();
    try {
      await invoke("gh_dispatch_migration", {
        owner: target.owner,
        repo: target.repo,
        gitRef: gh.ref.trim(),
        action,
        database,
        bookmark: "",
      });
      rememberGh(database);
      toast(t("migrations.githubDispatched", { action, repo: gh.repo.trim() }), "success", 7000);
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error", 9000);
    } finally {
      gh.busy = false;
      render();
    }
  }

  async function checkGitHubRun(database) {
    const gh = ghState(database);
    const target = splitRepo(gh.repo);
    if (!target) {
      toast(t("migrations.githubNoRepo"), "error");
      return;
    }
    gh.busy = true;
    render();
    try {
      const res = await invoke("gh_migration_run_status", {
        owner: target.owner,
        repo: target.repo,
        gitRef: gh.ref.trim(),
      });
      gh.run = res && res.found ? res : null;
      if (gh.run && gh.run.bookmark) {
        // File the run's bookmark with the other undo points, so Restore to
        // this point works the same whether the change ran here or on GitHub.
        const known = (stateFor(database).bookmarks || []).some((b) => b.bookmark === gh.run.bookmark);
        if (!known) {
          const filed = await invoke("d1_record_bookmark", { database, bookmark: gh.run.bookmark });
          stateFor(database).bookmarks = (filed && filed.bookmarks) || stateFor(database).bookmarks;
          toast(t("migrations.githubRecorded", { database }), "success", 7000);
        }
      }
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error", 9000);
    } finally {
      gh.busy = false;
      render();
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
      toast(t("toast.error", { msg: errorText(e) }), "error", 8000);
    } finally {
      s.busy = false;
      render();
    }
  }

  // ── copies in the cloud ─────────────────────────────────
  //
  // Time Travel is the first line: it covers a week on the free plan and a
  // month on paid. Past that, a backup that only exists on this computer is one
  // dead disk from gone. This card copies the app's own backups into a bucket
  // the owner names, and removes the older copies it put there. It never makes
  // a bucket: switching R2 on for an account is his decision, and the app says
  // plainly when none is set.

  let cloud = { configured: false, bucket: "", objects: [], busy: false };

  async function loadCloud() {
    try {
      const res = await invoke("r2_backup_status");
      cloud.configured = !!(res && res.configured);
      cloud.bucket = (res && res.bucket) || "";
      cloud.objects = (res && res.objects) || [];
    } catch (e) {
      cloud.configured = false;
      cloud.bucket = "";
      cloud.objects = [];
    }
    renderCloud();
  }

  function cloudCount(database) {
    return cloud.objects.filter((o) => o.database === database).length;
  }

  async function saveBucket() {
    const input = document.getElementById("cloud-bucket");
    if (!input) return;
    const name = (input.value || "").trim();
    try {
      const res = await invoke("r2_backup_set_bucket", { bucket: name });
      cloud.configured = !!(res && res.configured);
      cloud.bucket = (res && res.bucket) || "";
      if (cloud.configured) toast(t("migrations.cloudSaved", { bucket: cloud.bucket }), "success");
      await loadCloud();
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error", 9000);
    }
  }

  async function uploadBackup(database, entry) {
    cloud.busy = true;
    renderCloud();
    try {
      const res = await invoke("r2_backup_upload", { database, name: entry.name });
      toast(t("migrations.cloudUploaded", { name: entry.name, bucket: res.bucket }), "success", 7000);
      await loadCloud();
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error", 9000);
    } finally {
      cloud.busy = false;
      renderCloud();
    }
  }

  async function pruneCloud(database) {
    const keepInput = document.getElementById("cloud-keep-" + database);
    const keep = Math.max(1, parseInt((keepInput && keepInput.value) || "3", 10) || 3);
    if (!window.confirm(t("migrations.cloudPruneConfirm", { database, keep: String(keep), bucket: cloud.bucket }))) return;
    cloud.busy = true;
    renderCloud();
    try {
      const res = await invoke("r2_backup_prune", { database, keep });
      toast(t("migrations.cloudPruned", { count: String((res.deleted || []).length), kept: String(res.kept) }), "success", 7000);
      if (res.failed && res.failed.length) {
        toast(t("migrations.cloudPruneFailed", { count: String(res.failed.length) }), "error", 12000);
      }
      await loadCloud();
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error", 9000);
    } finally {
      cloud.busy = false;
      renderCloud();
    }
  }

  function renderCloud() {
    const box = document.getElementById("cloud-body");
    if (!box) return;
    box.textContent = "";

    const setup = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", marginBottom: "0.625rem" } });
    setup.appendChild(el("label", { for: "cloud-bucket", style: { fontSize: "0.8125rem" } }, t("migrations.cloudBucketLabel")));
    box.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.6, marginBottom: "0.5rem" } }, t("term.bucket")));
    const input = el("input", {
      id: "cloud-bucket",
      type: "text",
      value: cloud.bucket,
      placeholder: t("migrations.cloudBucketPlaceholder"),
      style: { flex: "1 1 14rem", minWidth: "10rem" },
    });
    const save = el("button", { class: "btn btn-sm" }, t("migrations.cloudSave"));
    save.addEventListener("click", saveBucket);
    setup.append(input, save);
    box.appendChild(setup);

    if (!cloud.configured) {
      box.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, t("migrations.cloudNone")));
      return;
    }

    box.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "0.5rem" } },
      t("migrations.cloudCount", { bucket: cloud.bucket, count: String(cloud.objects.length) })));

    for (const target of targets) {
      const s = stateFor(target.database);
      const newest = (s.backups || [])[0];
      const row = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", padding: "0.375rem 0", borderTop: "1px solid var(--border)" } });
      row.appendChild(el("span", { style: { fontSize: "0.8125rem", minWidth: "9rem" } }, target.database));
      row.appendChild(el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } },
        t("migrations.cloudCopies", { count: String(cloudCount(target.database)) })));

      const up = el("button", { class: "btn btn-sm", disabled: !newest || cloud.busy ? true : false },
        t("migrations.cloudUpload"));
      if (newest) {
        up.addEventListener("click", () => uploadBackup(target.database, newest));
      }
      row.appendChild(up);

      const keepLabel = el("label", { for: "cloud-keep-" + target.database, style: { fontSize: "0.75rem", color: "var(--text-muted)" } },
        t("migrations.cloudKeepLabel"));
      const keep = el("input", { id: "cloud-keep-" + target.database, type: "number", min: "1", max: "99", value: "3", style: { width: "4rem" } });
      const prune = el("button", { class: "btn btn-sm", disabled: cloud.busy ? true : false }, t("migrations.cloudPrune"));
      prune.addEventListener("click", () => pruneCloud(target.database));
      row.append(keepLabel, keep, prune);
      box.appendChild(row);

      if (!newest) {
        box.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", paddingInlineStart: "0.25rem" } },
          t("migrations.cloudNoBackup")));
      }
    }
  }

  // ── the restore check ────────────────────────────────────
  //
  // A restore is the one button here that can destroy work, and it depends on
  // things this window cannot see: that the account may use Time Travel, that
  // the installed wrangler accepts the command. So the app proves the whole
  // sequence on a scratch database first, and until that check has run in the
  // last day it does not restore anything at all. The check is shown, not
  // silent: it creates one empty database and deletes it again.

  async function restoreProof() {
    try {
      return await invoke("d1_restore_proof");
    } catch (e) {
      return null;
    }
  }

  async function ensureRestoreProof() {
    const proof = await restoreProof();
    if (proof && proof.fresh) return true;
    const ran = proof && proof.recorded;
    const ask = ran ? t("migrations.proofAskAgain") : t("migrations.proofAsk");
    if (!window.confirm(ask)) return false;
    toast(t("migrations.proofRunning"), "info", 20000);
    const res = await invoke("d1_rehearse_restore");
    if (res && res.proven) {
      toast(t("migrations.proofDone"), "success", 8000);
      if (res.scratchRemoved === false) {
        toast(t("migrations.proofScratchLeft", { name: res.scratch }), "error", 15000);
      }
      await loadRestoreProof();
      return true;
    }
    return false;
  }

  async function loadRestoreProof() {
    const box = document.getElementById("put-back-proof");
    if (!box) return;
    const proof = await restoreProof();
    box.textContent = "";
    if (proof && proof.fresh) {
      box.appendChild(el("span", { style: { color: "var(--success)", fontWeight: "600" } },
        t("migrations.proofFresh", { when: formatWhen(proof.at) })));
      return;
    }
    const words = proof && proof.recorded
      ? (proof.ok ? t("migrations.proofExpired") : t("migrations.proofFailed"))
      : t("migrations.proofNone");
    box.appendChild(el("span", { style: { color: "var(--text-muted)" } }, words));
    const btn = el("button", { class: "btn btn-sm", style: { marginInlineStart: "0.5rem" } },
      t("migrations.proofButton"));
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await ensureRestoreProof();
      } catch (e) {
        toast(t("toast.error", { msg: errorText(e) }), "error", 9000);
      } finally {
        btn.disabled = false;
        await loadRestoreProof();
      }
    });
    box.appendChild(btn);
  }

  async function restoreBookmark(database, entry) {
    const s = stateFor(database);
    const ok = window.confirm(t("migrations.restoreBookmarkConfirm", { database, when: entry.when }));
    if (!ok) return;
    s.busy = true;
    render();
    try {
      if (!(await ensureRestoreProof())) {
        s.busy = false;
        render();
        return;
      }
      let res = await invoke("d1_restore_bookmark", { database, bookmark: entry.bookmark });
      // The check can age out between the two calls, so the refusal is handled
      // here too rather than showing a restore that never ran.
      if (res && res.needsProof) {
        toast(t("migrations.proofNeeded"), "error", 9000);
        await loadRestoreProof();
        s.busy = false;
        render();
        return;
      }
      // The backend refuses a restore point that predates later work rather
      // than undoing it quietly. Ask, with both times on screen, and only then
      // restore anyway.
      if (res && res.stale) {
        const when = formatWhen(res.backupAt);
        const changed = formatWhen(res.changedAt);
        if (!window.confirm(t("migrations.staleConfirm", { database, when, changed }))) {
          s.busy = false;
          render();
          return;
        }
        res = await invoke("d1_restore_bookmark", { database, bookmark: entry.bookmark, force: true });
      }
      toast(t("migrations.restoreBookmarkDone", { database, when: entry.when }), "success", 6000);
      if (res && res.beforeBookmark) {
        toast(t("migrations.restoreBookmarkBefore", { bookmark: res.beforeBookmark }), "info", 9000);
      }
      await loadBackups(database);
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error", 9000);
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
      let res = await invoke("d1_restore", { database, backup: entry.name });
      // Same rule as a bookmark: a backup older than later work would undo it,
      // so it is refused until the owner confirms with both times in view.
      if (res && res.stale) {
        const when = formatWhen(res.backupAt);
        const changed = formatWhen(res.changedAt);
        if (!window.confirm(t("migrations.staleConfirm", { database, when, changed }))) {
          s.busy = false;
          render();
          return;
        }
        res = await invoke("d1_restore", { database, backup: entry.name, force: true });
      }
      toast(t("migrations.restoreDone", { database, when: entry.when }), "success");
      if (res && res.safetyBackup) {
        toast(t("migrations.restoreSafety", { path: res.safetyBackup }), "info", 8000);
      }
      await loadBackups(database);
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error");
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
      toast(t("toast.error", { msg: errorText(e) }), "error");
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
      toast(t("toast.error", { msg: errorText(e) }), "error");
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
      toast(t("toast.error", { msg: errorText(e) }), "error");
    } finally {
      s.busy = false;
      render();
    }
  }

  // ── putting it back ─────────────────────────────────────────────────────
  //
  // Every change the app makes captures a D1 Time Travel point first. This is
  // the one place that lists them across databases, newest first, so "undo the
  // last thing" is one button and not a hunt through a folder.

  // The backend records a short code, not a sentence, so the reason reads in
  // the window's own language. An unknown code is shown as it came rather than
  // hidden, and an old record with none says so.
  function pointLabel(code) {
    const known = { apply: "migrations.point.apply", restore: "migrations.point.restore", manual: "migrations.point.manual", workflow: "migrations.point.workflow" };
    if (!code) return t("migrations.putBackUnlabelled");
    return known[code] ? t(known[code]) : code;
  }

  async function loadUndoPoints() {
    const box = document.getElementById("put-back-list");
    if (!box) return;
    box.textContent = t("migrations.putBackLoading");
    let points = [];
    try {
      const res = await invoke("d1_undo_points", { limit: 5 });
      points = (res && res.points) || [];
    } catch (e) {
      box.textContent = t("toast.error", { msg: errorText(e) });
      return;
    }
    box.textContent = "";
    if (!points.length) {
      box.appendChild(el("p", { style: { margin: 0, color: "var(--text-muted)" } }, t("migrations.putBackNone")));
      return;
    }
    for (const point of points) {
      const row = el("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", padding: "0.5rem 0", borderTop: "1px solid var(--border)" } });
      const words = el("div", { style: { display: "flex", flexDirection: "column", gap: "0.15rem" } },
        el("span", {}, t("migrations.putBackRow", { database: point.database, when: formatWhen(point.at) })),
        el("span", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } }, pointLabel(point.label)));
      const btn = el("button", { class: "btn btn-sm" }, t("migrations.putBack"));
      btn.addEventListener("click", async () => {
        if (!window.confirm(t("migrations.putBackConfirm", { database: point.database, when: formatWhen(point.at) }))) return;
        btn.disabled = true;
        try {
          if (!(await ensureRestoreProof())) return;
          const res = await invoke("d1_restore_bookmark", { database: point.database, bookmark: point.bookmark });
          if (res && res.needsProof) {
            toast(t("migrations.proofNeeded"), "error", 9000);
            return;
          }
          toast(t("migrations.putBackDone", { database: point.database, when: formatWhen(point.at) }), "success", 7000);
          if (res && res.beforeBookmark) {
            toast(t("migrations.restoreBookmarkBefore", { bookmark: res.beforeBookmark }), "info", 9000);
          }
        } catch (e) {
          toast(t("toast.error", { msg: errorText(e) }), "error");
        } finally {
          btn.disabled = false;
          await loadUndoPoints();
        }
      });
      row.append(words, btn);
      box.appendChild(row);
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
      row.appendChild(muted(formatWhen(entry.at)));
      row.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } }, entry.bookmark));
      const btn = el("button", { class: "btn btn-sm", disabled: s.busy ? true : false },
        t("migrations.restoreBookmark"));
      btn.addEventListener("click", () => restoreBookmark(target.database, { ...entry, when: formatWhen(entry.at) }));
      row.appendChild(btn);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    wrap.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.375rem" } },
      t("migrations.bookmarksNote")));
    return wrap;
  }

  function githubSection(target) {
    const gh = ghState(target.database);
    const wrap = el("div", {
      style: { marginTop: "1rem", borderTop: "1px solid var(--border, #e5e7eb)", paddingTop: "0.75rem" },
    });
    wrap.appendChild(el("div", { style: { fontSize: "0.8125rem", fontWeight: "600", marginBottom: "0.25rem" } },
      t("migrations.githubTitle")));
    wrap.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "0.5rem", lineHeight: "1.5" } },
      t("migrations.githubNote")));

    const fields = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" } });
    const repoInput = el("input", {
      type: "text",
      class: "input",
      placeholder: t("migrations.githubRepoPlaceholder"),
      value: gh.repo,
      style: { flex: "2", minWidth: "14rem" },
    });
    repoInput.addEventListener("change", () => {
      gh.repo = repoInput.value.trim();
      rememberGh(target.database);
    });
    const refInput = el("input", {
      type: "text",
      class: "input",
      placeholder: t("migrations.githubBranch"),
      value: gh.ref,
      style: { flex: "1", minWidth: "8rem" },
    });
    refInput.addEventListener("change", () => {
      gh.ref = refInput.value.trim() || "main";
      refInput.value = gh.ref;
      rememberGh(target.database);
    });
    fields.appendChild(repoInput);
    fields.appendChild(refInput);
    wrap.appendChild(fields);

    const buttons = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", marginTop: "0.5rem" } });
    const planBtn = el("button", { class: "btn btn-sm", disabled: gh.busy ? true : false }, t("migrations.githubPlan"));
    planBtn.addEventListener("click", () => dispatchOnGitHub(target.database, "plan"));
    const applyBtn = el("button", { class: "btn btn-sm", disabled: gh.busy ? true : false }, t("migrations.githubApply"));
    applyBtn.addEventListener("click", () => dispatchOnGitHub(target.database, "apply"));
    const checkBtn = el("button", { class: "btn btn-sm", disabled: gh.busy ? true : false }, t("migrations.githubCheck"));
    checkBtn.addEventListener("click", () => checkGitHubRun(target.database));
    buttons.appendChild(planBtn);
    buttons.appendChild(applyBtn);
    buttons.appendChild(checkBtn);
    wrap.appendChild(buttons);

    if (gh.run) {
      const run = gh.run.run || {};
      const line = el("div", { style: { fontSize: "0.75rem", marginTop: "0.5rem", display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" } });
      line.appendChild(muted(t("migrations.githubRun", {
        number: String(run.number || ""),
        branch: run.branch || gh.ref,
      })));
      line.appendChild(muted(helpers.runState(run.status, run.conclusion)));
      if (run.htmlUrl) {
        line.appendChild(el("a", { href: run.htmlUrl, target: "_blank", rel: "noopener", style: { color: "var(--accent)" } },
          t("migrations.githubOpen")));
      }
      wrap.appendChild(line);
      if (gh.run.reason) {
        wrap.appendChild(el("div", {
          style: {
            fontSize: "0.75rem",
            marginTop: "0.5rem",
            padding: "0.5rem 0.625rem",
            border: "1px solid color-mix(in oklch, var(--danger) 45%, transparent)",
            borderRadius: "6px",
          },
        }, t("run.reasonPublished", { reason: gh.run.reason })));
      } else if (gh.run.noSteps && run.conclusion === "failure") {
        wrap.appendChild(el("div", {
          style: {
            fontSize: "0.75rem",
            marginTop: "0.5rem",
            padding: "0.5rem 0.625rem",
            border: "1px solid color-mix(in oklch, var(--danger) 45%, transparent)",
            borderRadius: "6px",
          },
        }, t("run.refusedBeforeStart", { branch: run.branch || gh.ref })));
      }
      if (gh.run.bookmark) {
        wrap.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.25rem" } },
          t("migrations.githubBookmark", { bookmark: gh.run.bookmark })));
      }
    } else if (!gh.busy) {
      wrap.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.5rem" } },
        t("migrations.githubNoRun", { branch: gh.ref })));
    }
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
      row.appendChild(muted(formatWhen(entry.at)));
      row.appendChild(muted(Math.max(1, Math.round((entry.bytes || 0) / 1024)) + " KB"));
      row.appendChild(el("code", { style: { fontSize: "0.6875rem", color: "var(--text-muted)" } }, entry.name));
      const btn = el("button", { class: "btn btn-sm", disabled: s.busy ? true : false },
        t("migrations.restore"));
      btn.addEventListener("click", () => restore(target.database, { ...entry, when: formatWhen(entry.at) }));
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
    card.appendChild(githubSection(target));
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
        toast(t("toast.error", { msg: errorText(e) }), "error");
      }
    });
    header.appendChild(refresh);
    wrap.appendChild(header);
    // The first thing this page should say is that nothing is on fire and
    // nothing here is a one-way door.
    wrap.appendChild(el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "flex-start", background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", padding: "0.75rem 0.875rem", marginBottom: "1rem", fontSize: "0.8125rem", lineHeight: 1.6 } },
      svgIcon("M20 6 9 17l-5-5", 16),
      el("span", {}, t("migrations.reassure"))
    ));

    const putBack = el("section", { class: "card", style: { padding: "1.25rem", marginBottom: "1rem" } });
    putBack.append(
      el("h2", { style: { fontSize: "1rem", margin: "0 0 0.35rem" } }, t("migrations.putBackTitle")),
      el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", margin: "0 0 0.75rem", lineHeight: 1.5 } }, t("migrations.putBackDesc")),
      el("div", { id: "put-back-list", style: { fontSize: "0.8125rem" } }, t("migrations.putBackLoading")),
      el("div", { id: "put-back-proof", style: { fontSize: "0.75rem", marginTop: "0.75rem", paddingTop: "0.625rem", borderTop: "1px solid var(--border)" } }, t("migrations.proofChecking"))
    );
    wrap.appendChild(putBack);

    const cloudCard = el("section", { class: "card", style: { padding: "1.25rem", marginBottom: "1rem" } });
    cloudCard.append(
      el("h2", { style: { fontSize: "1rem", margin: "0 0 0.35rem" } }, t("migrations.cloudTitle")),
      el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", margin: "0 0 0.75rem", lineHeight: 1.5 } }, t("migrations.cloudDesc")),
      el("div", { id: "cloud-body", style: { fontSize: "0.8125rem" } }, t("migrations.cloudLoading"))
    );
    wrap.appendChild(cloudCard);

    wrap.appendChild(el("div", { id: "migrations-body" }));
    view.appendChild(wrap);

    try {
      await loadTargets();
    } catch (e) {
      toast(t("toast.error", { msg: errorText(e) }), "error");
    }
    render();
    await loadUndoPoints();
    await loadRestoreProof();
    await loadCloud();
  };
})();
