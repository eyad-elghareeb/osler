// views/upgrade.js — one upgrade, in one order, with the plan shown first.
//
// The runner lives in Rust (tauri-admin/src/upgrade.rs). This window does three
// things and nothing else: it asks for the plan, it shows the plan and every
// reason it cannot run, and it starts the run when the plan says it can. The
// run itself is the backend's, in the backend's order; a window that could
// reorder the steps would be a second implementation of the same dangerous job.

(function () {
  "use strict";

  const { invoke, toast, helpers } = window.OslerAdmin;
  const { el, t } = helpers;

  function badge(status) {
    const key = "upgrade.status." + status;
    const label = t(key);
    const cls =
      status === "ok" ? "badge badge-success" : status === "failed" ? "badge badge-danger" : "badge";
    return el("span", { class: cls }, label === key ? status : label);
  }

  function stepRow(step) {
    const row = el("div", { class: "card", style: { padding: "0.75rem 1rem", marginBottom: "0.5rem" } });
    const head = el("div", { style: { display: "flex", gap: "0.5rem", alignItems: "center" } });
    head.appendChild(el("strong", {}, step.title || step.id));
    if (step.status) head.appendChild(badge(step.status));
    row.appendChild(head);
    const detail = step.detail || "";
    if (detail) {
      row.appendChild(
        el("p", { style: { margin: "0.35rem 0 0", opacity: "0.8", whiteSpace: "pre-wrap" } }, detail),
      );
    }
    return row;
  }

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.upgrade = async function (view) {
    const wrap = el("div", { class: "view osler-fade-in" });

    wrap.appendChild(
      el(
        "div",
        { class: "view-header" },
        el(
          "div",
          {},
          el("h1", {}, t("upgrade.title")),
          el("p", { class: "subtitle" }, t("upgrade.subtitle")),
        ),
      ),
    );

    const state = { plan: null, result: null, busy: false };

    // ── What is being upgraded to, and the content gate ──
    const formCard = el("div", { class: "card", style: { padding: "1.25rem", marginBottom: "1.25rem" } });
    formCard.appendChild(el("div", { class: "label" }, t("upgrade.toVersion")));
    const versionInput = el("input", {
      type: "text",
      placeholder: "v1.1.0",
      style: { width: "100%", marginTop: "0.35rem" },
    });
    formCard.appendChild(versionInput);
    formCard.appendChild(
      el("p", { style: { margin: "0.35rem 0 1rem", opacity: "0.75", fontSize: "0.85rem" } }, t("upgrade.toVersionHint")),
    );

    const contentRow = el("label", { style: { display: "flex", gap: "0.5rem", alignItems: "flex-start" } });
    const contentBox = el("input", { type: "checkbox" });
    contentRow.appendChild(contentBox);
    contentRow.appendChild(el("span", {}, t("upgrade.contentConfirmed")));
    formCard.appendChild(contentRow);
    formCard.appendChild(
      el("p", { style: { margin: "0.35rem 0 0", opacity: "0.75", fontSize: "0.85rem" } }, t("upgrade.contentHint")),
    );

    const actions = el("div", { style: { display: "flex", gap: "0.5rem", marginTop: "1rem" } });
    const planBtn = el("button", { class: "btn btn-secondary" }, t("upgrade.check"));
    const runBtn = el("button", { class: "btn btn-primary", disabled: "disabled" }, t("upgrade.run"));
    actions.appendChild(planBtn);
    actions.appendChild(runBtn);
    formCard.appendChild(actions);
    wrap.appendChild(formCard);

    // ── The plan, and the run's report ──
    const planPanel = el("div", {});
    const resultPanel = el("div", {});
    wrap.appendChild(planPanel);
    wrap.appendChild(resultPanel);

    function setBusy(busy) {
      state.busy = busy;
      planBtn.disabled = busy;
      runBtn.disabled = busy || !state.plan || !state.plan.canRun || !contentBox.checked;
    }

    function renderPlan(plan) {
      planPanel.innerHTML = "";
      if (!plan) return;
      const card = el("div", { class: "card", style: { padding: "1.25rem", marginBottom: "1.25rem" } });
      card.appendChild(el("h2", { style: { marginTop: 0 } }, t("upgrade.planTitle")));
      card.appendChild(
        el(
          "p",
          { style: { marginTop: 0, opacity: "0.8" } },
          t("upgrade.planFromTo", {
            from: plan.fromVersion || t("upgrade.unknownVersion"),
            to: plan.toVersion || "—",
          }),
        ),
      );

      if (!plan.canRun) {
        const refusalCard = el("div", { class: "card", style: { padding: "0.9rem 1rem", marginBottom: "0.75rem", borderColor: "var(--danger, #b3261e)" } });
        refusalCard.appendChild(el("strong", {}, t("upgrade.refused")));
        const list = el("ul", { style: { margin: "0.5rem 0 0", paddingInlineStart: "1.2rem" } });
        (plan.refusals || []).forEach((reason) => list.appendChild(el("li", {}, reason)));
        refusalCard.appendChild(list);
        card.appendChild(refusalCard);
      }

      (plan.steps || []).forEach((step, index) => {
        const row = stepRow({ ...step, title: `${index + 1}. ${step.title}` });
        card.appendChild(row);
      });
      planPanel.appendChild(card);
      setBusy(state.busy);
    }

    function renderResult(result) {
      resultPanel.innerHTML = "";
      if (!result) return;
      const card = el("div", { class: "card", style: { padding: "1.25rem" } });
      card.appendChild(el("h2", { style: { marginTop: 0 } }, t("upgrade.resultTitle")));
      if (!result.ran) {
        card.appendChild(el("p", {}, t("upgrade.didNotRun")));
        (result.refusals || []).forEach((reason) =>
          card.appendChild(el("p", { style: { opacity: "0.85" } }, reason)),
        );
      } else {
        if (result.verified) card.appendChild(el("p", {}, t("upgrade.verified")));
        (result.steps || []).forEach((step) => card.appendChild(stepRow(step)));
        if (result.stoppedAt) {
          card.appendChild(
            el("p", { style: { fontWeight: "600" } }, t("upgrade.stoppedAt", { step: result.stoppedAt })),
          );
        }
        const rollback = result.rollback || {};
        if ((rollback.backups || []).length || (rollback.bookmarks || []).length) {
          card.appendChild(el("h3", {}, t("upgrade.wayBack")));
          (rollback.backups || []).forEach((path) =>
            card.appendChild(el("p", { style: { margin: "0.15rem 0", opacity: "0.85" } }, path)),
          );
          (rollback.bookmarks || []).forEach((pair) => {
            const name = Array.isArray(pair) ? pair[0] : pair.database;
            const bookmark = Array.isArray(pair) ? pair[1] : pair.bookmark;
            card.appendChild(
              el("p", { style: { margin: "0.15rem 0", opacity: "0.85" } }, `${name}: ${bookmark}`),
            );
          });
        }
      }
      resultPanel.appendChild(card);
    }

    async function checkPlan() {
      const toVersion = versionInput.value.trim();
      if (!toVersion) {
        toast(t("upgrade.needVersion"), "error");
        return;
      }
      setBusy(true);
      try {
        const plan = await invoke("upgrade_plan", {
          toVersion,
          contentBackupBound: contentBox.checked,
        });
        state.plan = plan;
        renderPlan(plan);
        if (!plan.canRun) toast(t("upgrade.refusedToast"), "error");
      } catch (error) {
        toast(String(error), "error");
      } finally {
        setBusy(false);
      }
    }

    async function runUpgrade() {
      if (!state.plan || !state.plan.canRun) return;
      setBusy(true);
      resultPanel.innerHTML = "";
      try {
        const result = await invoke("upgrade_run", {
          toVersion: versionInput.value.trim(),
          contentBackupBound: contentBox.checked,
          contentBackupConfirmed: contentBox.checked,
        });
        state.result = result;
        renderResult(result);
        toast(result.verified ? t("upgrade.doneToast") : t("upgrade.notDoneToast"), result.verified ? "success" : "error");
      } catch (error) {
        toast(String(error), "error");
      } finally {
        setBusy(false);
      }
    }

    planBtn.addEventListener("click", checkPlan);
    runBtn.addEventListener("click", runUpgrade);
    contentBox.addEventListener("change", () => setBusy(state.busy));
    versionInput.addEventListener("input", () => {
      state.plan = null;
      planPanel.innerHTML = "";
      setBusy(state.busy);
    });

    view.appendChild(wrap);
  };
})();
