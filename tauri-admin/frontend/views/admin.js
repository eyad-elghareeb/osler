// views/admin.js — the instance's admin console, in its own window.
//
// The console is the platform's control surface: content studio, review queue,
// users, tickets, analytics and audit. It is served by the instance, not by
// this bundle, so it opens in a separate top-level webview with no IPC. That
// window is deliberately outside every capability, which is what stops the
// instance's own code from reaching this app's file, git and deploy commands.

(function () {
  "use strict";

  const { invoke, toast, helpers } = window.OslerAdmin;
  const { el, t } = helpers;

  // Remembered per machine, not per repo: the instance address is a fact about
  // this installation, and the repository should not carry it.
  const STORAGE_KEY = "osler-admin-console-base";

  const LINKS = [
    { path: "/admin/content", key: "admin.link.content" },
    { path: "/admin/review", key: "admin.link.review" },
    { path: "/admin/users", key: "admin.link.users" },
    { path: "/admin/tickets", key: "admin.link.tickets" },
    { path: "/admin/analytics", key: "admin.link.analytics" },
    { path: "/admin/audit", key: "admin.link.audit" },
    { path: "/admin/settings", key: "admin.link.settings" },
  ];

  function savedBase() {
    try {
      return localStorage.getItem(STORAGE_KEY) || "";
    } catch {
      return "";
    }
  }

  function rememberBase(base) {
    try {
      localStorage.setItem(STORAGE_KEY, base);
    } catch {}
  }

  /**
   * `site.url` from osler.config.json is the address the instance was
   * generated with. An empty value is normal on an instance that has not
   * published a custom domain, so the field falls back to what the user typed
   * last time.
   */
  async function configBase() {
    try {
      const cfg = await invoke("read_config");
      const url = cfg && cfg.site && cfg.site.url;
      return typeof url === "string" ? url.trim() : "";
    } catch {
      return "";
    }
  }

  function muted(text, extra) {
    return el("span", { style: Object.assign({ fontSize: "0.75rem", color: "var(--text-muted)" }, extra || {}) }, text);
  }

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.admin = async function (view) {
    const wrap = el("div", { class: "view osler-fade-in" });
    wrap.appendChild(
      el(
        "div",
        { class: "view-header" },
        el(
          "div",
          {},
          el("h1", {}, t("admin.title")),
          el("p", { class: "subtitle" }, t("admin.subtitle"))
        )
      )
    );

    const projectState = window.OslerAdmin.projectState;
    if (!projectState || !projectState.root) {
      const empty = el("div", { class: "empty-state" });
      empty.appendChild(el("div", { class: "empty-state-title" }, t("admin.noProject")));
      empty.appendChild(el("div", { class: "empty-state-text" }, t("project.pickHelp")));
      wrap.appendChild(empty);
      view.appendChild(wrap);
      return;
    }

    const initial = (await configBase()) || savedBase();

    const input = el("input", {
      type: "text",
      class: "input",
      value: initial,
      placeholder: "https://my-school.pages.dev",
      spellcheck: "false",
      autocomplete: "off",
      style: { width: "100%" },
    });

    async function open(path) {
      const base = input.value.trim();
      if (!base) {
        toast(t("admin.missingUrl"), "error");
        input.focus();
        return;
      }
      try {
        await invoke("open_admin_window", { base, path: path || null });
        rememberBase(base);
        toast(t("admin.opened"), "success");
      } catch (e) {
        toast(t("admin.openFailed", { msg: String(e) }), "error");
      }
    }

    const card = el("div", { class: "card", style: { padding: "1.25rem" } });
    card.appendChild(
      el(
        "div",
        { class: "field" },
        el("span", { style: { fontWeight: "600", fontSize: "0.875rem" } }, t("admin.urlLabel")),
        input,
        muted(t("admin.urlHint"), { marginTop: "0.25rem" })
      )
    );

    const openBtn = el("button", { class: "btn btn-primary", type: "button", style: { marginTop: "0.75rem" } }, t("admin.open"));
    openBtn.addEventListener("click", () => open(null));
    card.appendChild(openBtn);
    card.appendChild(el("p", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "0.75rem 0 0" } }, t("admin.signIn")));
    wrap.appendChild(card);

    const linksCard = el("div", { class: "card", style: { padding: "1.25rem", marginTop: "1rem" } });
    linksCard.appendChild(
      el("div", { style: { fontWeight: "600", fontSize: "0.875rem", marginBottom: "0.5rem" } }, t("admin.links"))
    );
    const row = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap" } });
    for (const link of LINKS) {
      const btn = el("button", { class: "btn btn-sm", type: "button" }, t(link.key));
      btn.addEventListener("click", () => open(link.path));
      row.appendChild(btn);
    }
    linksCard.appendChild(row);
    wrap.appendChild(linksCard);

    view.appendChild(wrap);
  };
})();
