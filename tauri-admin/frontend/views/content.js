// views/content.js — what content this instance holds, and what is wrong.
//
// Read-only on purpose. Editing content from the app is a later, bigger step;
// this answers the two questions he actually asks first: what is on the site,
// and is anything broken. Every number here comes from the instance's own
// manifests, so it is the same truth the site serves.

(function () {
  "use strict";

  const { invoke, toast, helpers } = window.OslerAdmin;
  const { el, svgIcon, t, formatWhen } = helpers;

  const PROBLEM_LABEL = {
    "bad-manifest": "content.problem.badManifest",
    "missing-pack": "content.problem.missingPack",
    "missing-file": "content.problem.missingFile",
    "empty-pack": "content.problem.emptyPack",
    "duplicate-uid": "content.problem.duplicateUid",
  };

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.content = async function (view) {
    const wrap = el("div", { class: "view osler-fade-in" });

    wrap.appendChild(el("div", { class: "view-header" },
      el("div", {},
        el("h1", { class: "view-title" }, svgIcon("M4 5h16M4 12h10M4 19h7", 20), " " + t("content.title")),
        el("p", { class: "view-subtitle" }, t("content.subtitle")))));

    const bar = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center", marginBottom: "1rem" } });
    const search = el("input", {
      class: "input",
      type: "search",
      placeholder: t("content.searchPlaceholder"),
      style: { flex: "1 1 260px", maxWidth: "360px" },
    });
    bar.appendChild(search);
    const refreshBtn = el("button", { class: "btn btn-sm" }, t("content.refresh"));
    bar.appendChild(refreshBtn);
    wrap.appendChild(bar);
    // The two words this page uses that nothing else on the page explains.
    wrap.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", lineHeight: 1.7, marginBottom: "1rem", maxWidth: "46rem" } },
      el("div", {}, t("term.uid")),
      el("div", { style: { marginTop: "0.35rem" } }, t("term.manifest"))
    ));

    const summary = el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "0.75rem" } });
    wrap.appendChild(summary);

    const problemsBox = el("div", {});
    wrap.appendChild(problemsBox);

    const body = el("div", {});
    wrap.appendChild(body);

    view.appendChild(wrap);

    let report = null;
    let filter = "";

    function typeLabel(kind) {
      return kind.charAt(0).toUpperCase() + kind.slice(1);
    }

    function countLine(kind, count) {
      // The site's own words for its content types stay English: Quiz, Bank,
      // Flashcards, OSCE are the labels he uses for them.
      if (kind === "qbank") return t("content.countQuestions", { count: String(count) });
      if (kind === "flashcard") return t("content.countCards", { count: String(count) });
      if (kind === "osce") return t("content.countStations", { count: String(count) });
      if (kind === "videos") return t("content.countVideos", { count: String(count) });
      return t("content.countItems", { count: String(count) });
    }

    function renderProblems() {
      problemsBox.innerHTML = "";
      const problems = (report && report.problems) || [];
      const card = el("div", {
        class: "card",
        style: {
          marginBottom: "1rem",
          padding: "1rem",
          border: problems.length ? "1px solid var(--warning, #b7791f)" : "1px solid var(--border)",
        },
      });
      card.appendChild(el("div", { style: { fontWeight: "600", marginBottom: "0.35rem" } },
        problems.length ? t("content.problemCount", { count: String(problems.length) }) : t("content.noProblems")));
      if (problems.length) {
        for (const p of problems) {
          const row = el("div", { style: { fontSize: "0.8125rem", padding: "0.35rem 0", borderTop: "1px solid var(--border)" } });
          row.appendChild(el("div", { style: { fontWeight: "600" } }, t(PROBLEM_LABEL[p.kind] || p.kind)));
          row.appendChild(el("div", { style: { fontFamily: "var(--font-mono)", fontSize: "0.75rem", color: "var(--text-muted)", wordBreak: "break-all" } }, p.where || ""));
          const detail = p.detail
            ? p.detail
            : p.kind === "duplicate-uid" && p.count
              ? t("content.problem.duplicateDetail", { count: String(p.count) })
              : "";
          if (detail) {
            row.appendChild(el("div", { style: { color: "var(--text-muted)" } }, detail));
          }
          card.appendChild(row);
        }
      }
      problemsBox.appendChild(card);
    }

    function render() {
      body.innerHTML = "";
      if (!report) return;

      summary.textContent = t("content.summary", {
        packs: String(report.packs || 0),
        items: String(report.items || 0),
        types: String((report.types || []).filter((x) => x.present).length),
      });

      const needle = filter.trim().toLowerCase();
      let shown = 0;

      for (const type of report.types || []) {
        const packs = (type.packs || []).filter((p) => {
          if (!needle) return true;
          const hay = [p.title, p.uid, (p.tags || []).join(" ")].join(" ").toLowerCase();
          return hay.includes(needle);
        });
        if (!type.present) {
          body.appendChild(el("div", { class: "card", style: { marginBottom: "0.75rem", padding: "0.9rem" } },
            el("div", { style: { fontWeight: "600" } }, typeLabel(type.type)),
            el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("content.notPresent"))));
          continue;
        }
        if (!packs.length && needle) continue;
        shown += packs.length;

        const section = el("div", { style: { marginBottom: "1.25rem" } });
        const head = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "baseline", marginBottom: "0.5rem" } });
        head.appendChild(el("div", { style: { fontWeight: "600", fontSize: "0.95rem" } }, typeLabel(type.type)));
        head.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)" } },
          t("content.typeTotals", { packs: String((type.packs || []).length), items: String(type.items || 0) })));
        section.appendChild(head);

        const grid = el("div", { class: "grid grid-2" });
        for (const pack of packs) {
          const card = el("div", { class: "card", style: { padding: "0.85rem" } });
          card.appendChild(el("div", { style: { fontWeight: "600", marginBottom: "0.15rem" } }, pack.title || pack.uid));
          card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", fontFamily: "var(--font-mono)", wordBreak: "break-all" } }, pack.path || ""));
          card.appendChild(el("div", { style: { fontSize: "0.8125rem", marginTop: "0.35rem" } }, countLine(type.type, pack.count || 0)));
          if ((pack.tags || []).length) {
            card.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.35rem" } },
              (pack.tags || []).slice(0, 8).join(" · ")));
          }
          if ((pack.missing || []).length) {
            card.appendChild(el("div", { style: { fontSize: "0.75rem", color: "var(--warning, #b7791f)", marginTop: "0.35rem" } },
              t("content.missing", { files: (pack.missing || []).join(", ") })));
          }
          if (pack.modified) {
            card.appendChild(el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.35rem" } },
              t("content.changed", { when: formatWhen(pack.modified) })));
          }
          grid.appendChild(card);
        }
        section.appendChild(grid);
        body.appendChild(section);
      }

      if (needle && !shown) {
        body.appendChild(el("div", { class: "card", style: { padding: "1rem", fontSize: "0.875rem", color: "var(--text-muted)" } },
          t("content.noMatch", { query: filter })));
      }
    }

    async function load() {
      refreshBtn.disabled = true;
      summary.textContent = t("content.loading");
      try {
        report = await invoke("content_report");
        renderProblems();
        render();
      } catch (e) {
        summary.textContent = "";
        problemsBox.innerHTML = "";
        body.innerHTML = "";
        body.appendChild(el("div", { class: "card", style: { padding: "1rem" } },
          el("div", { style: { fontSize: "0.875rem" } }, t("content.failed", { msg: String(e) }))));
        toast(t("content.failed", { msg: String(e) }), "error", 8000);
      } finally {
        refreshBtn.disabled = false;
      }
    }

    search.addEventListener("input", () => {
      filter = search.value || "";
      render();
    });
    refreshBtn.addEventListener("click", load);

    await load();
  };
})();
