// views/cloud-services.js — Guided lifecycle maintenance for an existing Cloudflare instance.

(function () {
  "use strict";

  const { invoke, toast, helpers, requireProject } = window.OslerAdmin;
  const { el, t } = helpers;

  window.OslerAdminViews = window.OslerAdminViews || {};
  window.OslerAdminViews.cloudServices = async function (view) {
    const wrap = el("div", { class: "view osler-fade-in" });
    wrap.appendChild(el("div", { class: "view-header" },
      el("div", {},
        el("h1", {}, t("services.title")),
        el("p", { class: "subtitle" }, t("services.subtitle"))
      )
    ));
    if (!requireProject()) {
      view.appendChild(wrap);
      return;
    }

    let config;
    try {
      config = await invoke("read_config");
    } catch (error) {
      wrap.appendChild(el("div", { class: "card", style: { padding: "1.25rem" } }, t("services.noConfig")));
      view.appendChild(wrap);
      return;
    }

    const cloud = config.cloud || {};
    const resources = cloud.resources || {};
    const site = config.site || {};
    const workerUrl = cloud.apiUrl || "";
    const defaultOrigin = site.url || "";
    const defaultD1 = resources.d1Name || "osler-cloud";

    // A card leads with a plain sentence and keeps the technical name on the
    // line under it, so the page reads as things to do while the name he will
    // meet in a log or a guide stays visible.
    function card(plain, technical, description) {
      const node = el("section", { class: "card", style: { padding: "1.25rem", marginBottom: "1rem" } });
      node.append(
        el("h2", { style: { fontSize: "1rem", margin: "0 0 0.2rem" } }, plain),
        el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "0 0 0.6rem" } }, technical),
        el("p", { style: { color: "var(--text-muted)", fontSize: "0.8125rem", margin: "0 0 1rem", lineHeight: 1.5 } }, description)
      );
      return node;
    }

    // The page is four groups of the same question: is it running, where it
    // lives, who can get in, and can it send mail. The numbers that used to
    // lead each card made maintenance read like a wizard that must be done in
    // order, which it is not.
    function group(plain, technical) {
      const node = el("section", { style: { marginBottom: "1.5rem" } });
      node.append(
        el("h2", { style: { fontSize: "0.9375rem", margin: "0 0 0.15rem", letterSpacing: "0.01em" } }, plain),
        el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginBottom: "0.75rem" } }, technical)
      );
      wrap.appendChild(node);
      return node;
    }

    const aliveGroup = group(t("services.group.alive"), t("services.group.aliveTechnical"));
    const whereGroup = group(t("services.group.where"), t("services.group.whereTechnical"));
    const whoGroup = group(t("services.group.who"), t("services.group.whoTechnical"));
    const emailGroup = group(t("services.group.email"), t("services.group.emailTechnical"));

    // A reason often repeats the step the sentence already named ("the Worker
    // redeploy failed: The Worker redeploy did not complete"). Cut that lead so
    // the sentence names the step once.
    function reasonWithoutLead(reason, leads) {
      let text = String(reason == null ? "" : reason).trim();
      for (const lead of leads) {
        const phrase = String(lead || "").trim();
        if (!phrase) continue;
        const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const strip = new RegExp("^\\s*" + escaped + "\\s*[.:;,\\-\u2014]*\\s*", "i");
        if (strip.test(text)) {
          text = text.replace(strip, "").trim();
          break;
        }
      }
      return text;
    }

    // Where a value comes from and what stops working without it. A field
    // without this line is a value he has to guess at, and a guess costs him a
    // support round trip.
    function helpLine(text) {
      if (!text) return null;
      return el("div", { style: { fontSize: "0.6875rem", color: "var(--text-muted)", marginTop: "0.3rem", lineHeight: 1.6 } }, text);
    }

    function field(label, value, placeholder, type = "text", help = "") {
      const input = el("input", { type, class: "input", value, placeholder, style: { width: "100%" } });
      const node = el("label", { style: { display: "block", marginBottom: "0.75rem" } },
        el("span", { class: "label", style: { display: "block", marginBottom: "0.35rem" } }, label),
        input
      );
      const hint = helpLine(help);
      if (hint) node.appendChild(hint);
      return { node, input };
    }

    const healthCard = card(t("services.health.plain"), t("services.health.title"), t("services.health.desc"));
    const healthUrl = field(t("services.health.workerUrl"), workerUrl, "https://your-worker.workers.dev", "text", t("services.health.workerUrlHelp"));
    const healthOut = el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", minHeight: "1.25rem" } });
    const healthBtn = el("button", { class: "btn btn-primary" }, t("services.health.check"));
    healthBtn.addEventListener("click", async () => {
      if (!healthUrl.input.value.trim()) {
        toast(t("services.health.missing"), "error");
        return;
      }
      healthBtn.disabled = true;
      healthOut.textContent = t("common.loading");
      try {
        const result = await invoke("setup_check_health", { workerUrl: healthUrl.input.value.trim() });
        healthOut.textContent = result.ok ? t("services.health.ok") : t("services.health.failed", { status: result.status });
        healthOut.style.color = result.ok ? "var(--success)" : "var(--danger)";
      } catch (error) {
        healthOut.textContent = t("toast.error", { msg: String(error) });
        healthOut.style.color = "var(--danger)";
      } finally {
        healthBtn.disabled = false;
      }
    });
    healthCard.append(healthUrl.node, healthBtn, healthOut);
    aliveGroup.appendChild(healthCard);

    // Worker identity: the one place a deployed instance's Worker connection
    // can be re-pointed. Resource names (worker/D1/R2/Pages) are set at
    // generation and shown read-only — renaming live Cloudflare resources
    // would orphan the old ones, so that stays a create-new-instance action.
    const workerCard = card(t("services.worker.plain"), t("services.worker.title"), t("services.worker.desc"));
    const apiField = field(t("services.worker.apiUrl"), workerUrl, "https://your-worker.workers.dev", "text", t("services.worker.apiUrlHelp"));
    const apiSaveBtn = el("button", { class: "btn", style: { marginBottom: "1rem" } }, t("services.worker.save"));
    apiSaveBtn.addEventListener("click", async () => {
      apiSaveBtn.disabled = true;
      try {
        const next = structuredClone(config);
        next.cloud = next.cloud || {};
        next.cloud.apiUrl = apiField.input.value.trim();
        await invoke("write_config", { config: next });
        config = next;
        toast(t("services.worker.saved"), "success");
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        apiSaveBtn.disabled = false;
      }
    });
    workerCard.append(apiField.node, apiSaveBtn);
    const namesBox = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", background: "var(--surface-2)", borderRadius: "var(--radius-sm)", padding: "0.625rem 0.75rem", marginBottom: "0.75rem", lineHeight: 1.7 } });
    namesBox.textContent = t("services.worker.names", {
      worker: resources.workerName || "—",
      d1: resources.d1Name || defaultD1,
      r2: resources.r2Name || "—",
      pages: resources.pagesProject || "—",
    });
    workerCard.appendChild(namesBox);
    const originField = field(t("services.worker.origin"), defaultOrigin, "https://your-app.pages.dev", "text", t("services.worker.originHelp"));
    const originOut = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", minHeight: "1.25rem", marginTop: "0.5rem" } });
    const originBtn = el("button", { class: "btn btn-primary" }, t("services.worker.redeploy"));
    originBtn.addEventListener("click", async () => {
      const origin = originField.input.value.trim();
      if (!origin) { toast(t("services.worker.originMissing"), "error"); return; }
      originBtn.disabled = true;
      originOut.textContent = t("services.worker.updating");
      let originSaved = false;
      try {
        await invoke("update_worker_origin", { appOrigin: origin });
        originSaved = true;
        await invoke("deploy_worker_cli");
        // Poll the shared deploy slot until the worker redeploy lands.
        let guard = 0;
        for (;;) {
          await new Promise((r) => setTimeout(r, 1500));
          if (++guard > 120) break;
          let st;
          try { st = await invoke("deploy_status"); } catch { break; }
          if (!st || !st.running) {
            if (st && st.success === false) throw new Error(st.error || t("services.worker.redeployFailed"));
            break;
          }
        }
        originOut.textContent = t("services.worker.redeployed");
        originOut.style.color = "var(--success)";
        toast(t("services.worker.redeployed"), "success");
      } catch (error) {
        const reason = reasonWithoutLead(error, [t("services.worker.redeployFailed")]) || t("services.reasonNoDetail");
        originOut.textContent = originSaved
          ? t("services.worker.originSavedDeployFailed", { msg: reason })
          : t("services.worker.originNotSaved", { msg: reason });
        originOut.style.color = "var(--danger)";
      } finally {
        originBtn.disabled = false;
      }
    });
    workerCard.append(originField.node, originBtn, originOut);
    whereGroup.appendChild(workerCard);

    const googleCard = card(t("services.google.plain"), t("services.google.title"), t("services.google.desc"));
    const googleId = field(t("instance.google.clientId"), "", "1234567890-abc.apps.googleusercontent.com", "text", t("services.google.clientIdHelp"));
    const googleSecret = field(t("instance.google.clientSecret"), "", "GOCSPX-…", "password", t("services.google.clientSecretHelp"));
    const callback = workerUrl ? `${workerUrl.replace(/\/$/, "")}/v1/auth/google/callback` : t("services.google.callbackPending");
    const callbackNode = el("code", { style: { display: "block", padding: "0.625rem", background: "var(--surface-2)", borderRadius: "var(--radius-sm)", marginBottom: "0.75rem", fontSize: "0.75rem", wordBreak: "break-all" } }, callback);
    const googleBtn = el("button", { class: "btn btn-primary" }, t("services.google.save"));
    googleBtn.addEventListener("click", async () => {
      if (!googleId.input.value.trim() || !googleSecret.input.value.trim()) {
        toast(t("instance.google.missing"), "error");
        return;
      }
      googleBtn.disabled = true;
      try {
        await invoke("setup_write_secrets", {
          secrets: [
            { name: "GOOGLE_CLIENT_ID", value: googleId.input.value.trim() },
            { name: "GOOGLE_CLIENT_SECRET", value: googleSecret.input.value.trim() },
          ],
        });
        toast(t("services.google.saved"), "success");
        googleSecret.input.value = "";
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        googleBtn.disabled = false;
      }
    });
    const callbackHelp = helpLine(t("services.google.callbackHelp"));
    googleCard.append(googleId.node, googleSecret.node, el("div", { class: "label", style: { marginBottom: "0.35rem" } }, t("services.google.callback")), callbackNode, callbackHelp, googleBtn);
    const googleDisableBtn = el("button", { class: "btn btn-ghost btn-sm", style: { marginTop: "0.5rem" } }, t("services.google.disable"));
    googleDisableBtn.addEventListener("click", async () => {
      if (!window.confirm(t("services.google.confirmDisable"))) return;
      googleDisableBtn.disabled = true;
      try {
        await invoke("setup_delete_secrets", { names: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] });
        toast(t("services.google.disabled"), "success");
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        googleDisableBtn.disabled = false;
      }
    });
    googleCard.append(googleDisableBtn);
    whoGroup.appendChild(googleCard);

    const turnstileCard = card(t("services.turnstile.plain"), t("services.turnstile.title"), t("services.turnstile.desc"));
    const tsSite = field(t("services.turnstile.siteKey"), (config.cloud && config.cloud.turnstileSiteKey) || "", "0x4AAAAAA-…", "text", t("services.turnstile.siteKeyHelp"));
    const tsSecret = field(t("services.turnstile.secret"), "", "0x4AAAAAA-…", "password", t("services.turnstile.secretHelp"));
    const tsRow = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap" } });
    const tsOnBtn = el("button", { class: "btn btn-primary" }, t("services.turnstile.save"));
    const tsOffBtn = el("button", { class: "btn btn-ghost" }, t("services.turnstile.disable"));
    tsOnBtn.addEventListener("click", async () => {
      if (!tsSite.input.value.trim() || !tsSecret.input.value.trim()) {
        toast(t("services.turnstile.missing"), "error");
        return;
      }
      tsOnBtn.disabled = true;
      let secretWritten = false;
      try {
        await invoke("setup_write_secrets", { secrets: [{ name: "TURNSTILE_SECRET_KEY", value: tsSecret.input.value.trim() }] });
        secretWritten = true;
        const next = structuredClone(config);
        next.cloud = next.cloud || {};
        next.cloud.turnstileSiteKey = tsSite.input.value.trim();
        await invoke("write_config", { config: next });
        config = next;
        toast(t("services.turnstile.saved"), "success");
        tsSecret.input.value = "";
      } catch (error) {
        const msg = String(error);
        const reason = reasonWithoutLead(error, []) || msg;
        toast(secretWritten ? t("services.turnstile.secretSavedConfigFailed", { msg: reason }) : t("toast.error", { msg }), "error");
      } finally {
        tsOnBtn.disabled = false;
      }
    });
    tsOffBtn.addEventListener("click", async () => {
      tsOffBtn.disabled = true;
      let secretRemoved = false;
      try {
        await invoke("setup_delete_secrets", { names: ["TURNSTILE_SECRET_KEY"] });
        secretRemoved = true;
        const next = structuredClone(config);
        if (next.cloud) delete next.cloud.turnstileSiteKey;
        await invoke("write_config", { config: next });
        config = next;
        tsSite.input.value = "";
        toast(t("services.turnstile.disabled"), "success");
      } catch (error) {
        const msg = String(error);
        const reason = reasonWithoutLead(error, []) || msg;
        toast(secretRemoved ? t("services.turnstile.secretRemovedConfigFailed", { msg: reason }) : t("toast.error", { msg }), "error");
      } finally {
        tsOffBtn.disabled = false;
      }
    });
    tsRow.append(tsOnBtn, tsOffBtn);
    turnstileCard.append(tsSite.node, tsSecret.node, tsRow);
    whoGroup.appendChild(turnstileCard);

    // Administrators: who controls this instance. Promoting needs a
    // registered username (register in the app first); demoting keeps the
    // account and its data, it only removes admin rights.
    const adminsCard = card(t("services.admins.plain"), t("services.admins.title"), t("services.admins.desc"));
    const adminsList = el("div", { style: { marginBottom: "0.75rem" } });
    async function refreshAdmins() {
      adminsList.innerHTML = "";
      const loading = el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("common.loading"));
      adminsList.appendChild(loading);
      try {
        const res = await invoke("setup_list_admins", { d1Name: d1NameInput ? d1NameInput.value.trim() || defaultD1 : defaultD1 });
        adminsList.innerHTML = "";
        const admins = (res && res.admins) || [];
        if (admins.length === 0) {
          adminsList.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("services.admins.none")));
        }
        for (const a of admins) {
          const row = el("div", { style: { display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.5rem 0.625rem", background: "var(--surface-2)", borderRadius: "var(--radius-sm)", marginBottom: "0.375rem", fontSize: "0.8125rem" } });
          row.appendChild(el("span", { style: { fontWeight: "600" } }, a.username || "?"));
          if (a.email) row.appendChild(el("span", { style: { color: "var(--text-muted)", fontSize: "0.75rem" } }, a.email));
          const spacer = el("span", { style: { flex: "1" } });
          row.appendChild(spacer);
          const demoteBtn = el("button", { class: "btn btn-ghost btn-sm" }, t("services.admins.demote"));
          demoteBtn.addEventListener("click", async () => {
            if (!window.confirm(t("services.admins.confirmDemote", { name: a.username }))) return;
            demoteBtn.disabled = true;
            try {
              await invoke("setup_demote_admin", { d1Name: d1NameInput ? d1NameInput.value.trim() || defaultD1 : defaultD1, username: a.username });
              toast(t("services.admins.demoted", { name: a.username }), "success");
              await refreshAdmins();
            } catch (error) {
              toast(t("toast.error", { msg: String(error) }), "error");
              demoteBtn.disabled = false;
            }
          });
          row.appendChild(demoteBtn);
          adminsList.appendChild(row);
        }
      } catch (error) {
        adminsList.innerHTML = "";
        adminsList.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)" } }, t("services.admins.listFailed")));
      }
    }
    const promoteRow = el("div", { style: { display: "flex", gap: "0.5rem" } });
    const promoteInput = el("input", { type: "text", class: "input", placeholder: t("services.admins.usernamePh"), style: { flex: "1" } });
    const promoteBtn = el("button", { class: "btn btn-primary" }, t("services.admins.promote"));
    promoteBtn.addEventListener("click", async () => {
      const username = promoteInput.value.trim();
      if (!username) { toast(t("services.admins.missing"), "error"); return; }
      promoteBtn.disabled = true;
      try {
        await invoke("setup_promote_admin", { d1Name: d1NameInput ? d1NameInput.value.trim() || defaultD1 : defaultD1, username });
        promoteInput.value = "";
        toast(t("services.admins.promoted", { name: username }), "success");
        await refreshAdmins();
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        promoteBtn.disabled = false;
      }
    });
    promoteRow.append(promoteInput, promoteBtn);
    adminsCard.append(adminsList, promoteRow,
      el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.5rem", lineHeight: 1.6 } }, t("services.admins.hint")));
    whoGroup.appendChild(adminsCard);
    // The D1 name lives on the Database card below; the admin queries read
    // it from there when present, else fall back to the instance default.
    var d1NameInput = null;
    refreshAdmins();

    const databaseCard = card(t("services.database.plain"), t("services.database.title"), t("services.database.desc"));
    const d1Name = field(t("services.database.name"), defaultD1, defaultD1, "text", t("services.database.nameHelp", { name: defaultD1 }));
    d1NameInput = d1Name.input;
    const migrateBtn = el("button", { class: "btn" }, t("services.database.migrate"));
    migrateBtn.addEventListener("click", async () => {
      migrateBtn.disabled = true;
      try {
        await invoke("setup_apply_d1_migrations", { d1Name: d1Name.input.value.trim() });
        toast(t("services.database.migrated"), "success");
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        migrateBtn.disabled = false;
      }
    });
    databaseCard.append(d1Name.node, migrateBtn);
    whereGroup.appendChild(databaseCard);

    // Exams get a dedicated D1 (exam mode, deliberately no core fallback).
    // For instances generated before exam mode the binding does not exist
    // yet — provisioning injects it, creates (or adopts) the database by
    // name and records its id; migrations then apply from migrations-exams/.
    // A Worker redeploy afterwards carries the binding live.
    const examsCard = card(t("services.exams.plain"), t("services.exams.title"), t("services.exams.desc"));
    const examEngineOn = !!(config.engines && config.engines.exam && config.engines.exam.enabled);
    examsCard.appendChild(el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "0.75rem" } }, examEngineOn ? t("services.exams.engineOn") : t("services.exams.engineOff")));
    const examsBinding = el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginBottom: "0.75rem" } }, t("common.loading"));
    const examsRow = el("div", { style: { display: "flex", gap: "0.5rem", flexWrap: "wrap" } });
    const examsProvisionBtn = el("button", { class: "btn btn-primary" }, t("services.exams.provision"));
    const examsMigrateBtn = el("button", { class: "btn" }, t("services.exams.migrate"));
    examsMigrateBtn.disabled = true;
    examsRow.append(examsProvisionBtn, examsMigrateBtn);
    async function refreshExamsStatus() {
      try {
        const st = await invoke("setup_exams_status");
        examsBinding.textContent = st.bindingPresent
          ? (st.idConfigured
            ? t("services.exams.statusOk", { db: st.databaseName || "…" })
            : t("services.exams.statusNoId", { db: st.databaseName || "…" }))
          : t("services.exams.statusNoBlock");
        examsMigrateBtn.disabled = !(st.bindingPresent && st.idConfigured);
        examsProvisionBtn.disabled = false;
      } catch (error) {
        examsBinding.textContent = t("toast.error", { msg: String(error) });
      }
    }
    examsProvisionBtn.addEventListener("click", async () => {
      examsProvisionBtn.disabled = true;
      try {
        await invoke("setup_provision_exams_db");
        toast(t("services.exams.provisioned"), "success");
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        await refreshExamsStatus();
      }
    });
    examsMigrateBtn.addEventListener("click", async () => {
      examsMigrateBtn.disabled = true;
      try {
        await invoke("setup_apply_exams_migrations");
        toast(t("services.exams.migrated"), "success");
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        examsMigrateBtn.disabled = false;
      }
    });
    examsCard.append(examsBinding, examsRow);
    whereGroup.appendChild(examsCard);
    refreshExamsStatus();

    const emailCard = card(t("services.email.plain"), t("services.email.title"), t("services.email.desc"));
    const gmailUser = field(t("instance.email.gmailAddress"), "", "you@gmail.com", "text", t("services.email.gmailHelp"));
    const gmailPassword = field(t("instance.email.appPassword"), "", "abcd efgh ijkl mnop", "password", t("services.email.appPasswordHelp"));
    const fromName = field(t("instance.email.fromName"), site.name || "", t("instance.email.fromNamePh"), "text", t("services.email.fromNameHelp"));
    const appOrigin = field(t("services.email.origin"), defaultOrigin, "https://your-app.pages.dev", "text", t("services.email.originHelp"));
    const bindingWrap = el("label", { style: { display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.75rem", fontSize: "0.8125rem", color: "var(--text-muted)", cursor: "pointer" } });
    const bindingCheck = el("input", { type: "checkbox" });
    bindingWrap.append(bindingCheck, el("span", {}, t("services.email.binding")));
    const bindingHelp = helpLine(t("services.email.bindingHelp"));
    // Alternative provider: Resend (API key + sender). The worker prefers
    // the Gmail relay when both are wired; Resend covers owners without a
    // Gmail App Password.
    const resendSep = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", margin: "0.25rem 0 0.5rem" } }, t("services.email.resendTitle"));
    const resendKey = field(t("services.email.resendKey"), "", "re_…", "password", t("services.email.resendKeyHelp"));
    const resendFrom = field(t("services.email.resendFrom"), "", "noreply@my-school.edu", "text", t("services.email.resendFromHelp"));
    const resendBtn = el("button", { class: "btn", style: { marginBottom: "0.75rem" } }, t("services.email.resendSave"));
    resendBtn.addEventListener("click", async () => {
      if (!resendKey.input.value.trim() || !resendFrom.input.value.trim()) {
        toast(t("services.email.resendMissing"), "error");
        return;
      }
      resendBtn.disabled = true;
      try {
        await invoke("setup_write_secrets", { secrets: [
          { name: "RESEND_API_KEY", value: resendKey.input.value.trim() },
          { name: "EMAIL_FROM", value: resendFrom.input.value.trim() },
        ] });
        try {
          const next = structuredClone(config);
          next.email = { enabled: true };
          await invoke("write_config", { config: next });
          config = next;
        } catch { /* relay live regardless */ }
        toast(t("services.email.resendSaved"), "success");
        resendKey.input.value = "";
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        resendBtn.disabled = false;
      }
    });
    const emailBtn = el("button", { class: "btn btn-primary" }, t("services.email.deploy"));
    const emailDisableBtn = el("button", { class: "btn btn-ghost", style: { marginInlineStart: "0.5rem" } }, t("services.email.disable"));
    const emailOut = el("div", { style: { fontSize: "0.75rem", color: "var(--text-muted)", minHeight: "1.25rem", marginTop: "0.5rem" } });
    emailBtn.addEventListener("click", async () => {
      if (!gmailUser.input.value.trim() || !gmailPassword.input.value.trim() || !appOrigin.input.value.trim()) {
        toast(t("services.email.missing"), "error");
        return;
      }
      emailBtn.disabled = true;
      try {
        const result = await invoke("deploy_email_worker", {
          setup: {
            gmailUser: gmailUser.input.value.trim(),
            gmailAppPassword: gmailPassword.input.value.trim(),
            fromName: fromName.input.value.trim() || null,
            appOrigin: appOrigin.input.value.trim(),
            d1Name: d1Name.input.value.trim() || defaultD1,
            useServiceBinding: bindingCheck.checked,
          },
        });
        // Deploying the relay turns the feature on at the app level too.
        try {
          const next = structuredClone(config);
          next.email = { enabled: true };
          await invoke("write_config", { config: next });
          config = next;
        } catch { /* config write is best-effort; the relay is live regardless */ }
        toast(t("services.email.deployed", { url: result.url }), "success");
        gmailPassword.input.value = "";
      } catch (error) {
        toast(t("toast.error", { msg: String(error) }), "error");
      } finally {
        emailBtn.disabled = false;
      }
    });
    emailDisableBtn.addEventListener("click", async () => {
      if (!window.confirm(t("services.email.confirmDisable"))) return;
      emailDisableBtn.disabled = true;
      emailOut.textContent = t("services.email.disabling");
      try {
        const res = await invoke("disable_email", {});
        config = await invoke("read_config");
        const warns = (res && res.warnings) || [];
        emailOut.textContent = warns.length
          ? t("services.email.disabledWarn", { count: warns.length, first: warns[0] })
          : t("services.email.disabled");
        emailOut.style.color = warns.length ? "var(--warning)" : "var(--success)";
        toast(t("services.email.disabled"), warns.length ? "warning" : "success");
      } catch (error) {
        emailOut.textContent = t("toast.error", { msg: String(error) });
        emailOut.style.color = "var(--danger)";
      } finally {
        emailDisableBtn.disabled = false;
      }
    });
    const emailBtnRow = el("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap" } });
    emailBtnRow.append(emailBtn, emailDisableBtn);
    emailCard.append(gmailUser.node, gmailPassword.node, fromName.node, appOrigin.node, bindingWrap, bindingHelp, emailBtnRow, emailOut,
      resendSep, resendKey.node, resendFrom.node, resendBtn);
    emailGroup.appendChild(emailCard);

    // The Worker's own log lines. A Worker that fails leaves no trace on this
    // computer, so this reads the stream Cloudflare keeps for a few seconds and
    // shows what arrived. Nothing is stored afterwards.
    const logsCard = card(t("services.logs.plain"), t("services.logs.title"), t("services.logs.desc"));
    const logsOut = el("div", { style: { fontSize: "0.8125rem", color: "var(--text-muted)", marginTop: "0.75rem", minHeight: "1.25rem" } });
    const logsBtn = el("button", { class: "btn btn-primary" }, t("services.logs.show"));
    logsBtn.addEventListener("click", async () => {
      logsBtn.disabled = true;
      logsOut.textContent = t("services.logs.reading");
      try {
        const result = await invoke("worker_logs_capture", { seconds: 10 });
        const entries = (result && result.entries) || [];
        logsOut.textContent = "";
        if (!entries.length) {
          logsOut.appendChild(el("p", { style: { margin: 0 } }, t("services.logs.empty")));
          // Anything else wrangler said is a technical message, in English and
          // left to right, so it is shown as it came and not as a sentence.
          const said = (result && result.note) || "";
          if (said && said.indexOf("Nothing arrived") !== 0) {
            logsOut.appendChild(el("div", { dir: "ltr", style: { fontFamily: "monospace", fontSize: "0.75rem", color: "var(--danger)", marginTop: "0.5rem", textAlign: "left", wordBreak: "break-word" } }, said));
          }
        } else {
          // Log lines come from the Worker: English, left to right, and not
          // translated. The frame around them is.
          const list = el("div", { dir: "ltr", style: { fontFamily: "monospace", fontSize: "0.75rem", maxHeight: "18rem", overflowY: "auto", lineHeight: 1.6, borderTop: "1px solid var(--border)", paddingTop: "0.5rem", textAlign: "left" } });
          for (const entry of entries) {
            const colour = entry.level === "error" ? "var(--danger)" : entry.level === "warn" ? "var(--warning)" : "var(--text-muted)";
            list.appendChild(el("div", { style: { color: colour, wordBreak: "break-word" } }, String(entry.text || "")));
          }
          logsOut.appendChild(list);
          logsOut.appendChild(el("p", { style: { margin: "0.5rem 0 0", color: "var(--text-muted)" } },
            t("services.logs.count", { count: entries.length, seconds: (result && result.seconds) || 10 })));
        }
      } catch (error) {
        logsOut.textContent = t("toast.error", { msg: String(error) });
        logsOut.style.color = "var(--danger)";
      } finally {
        logsBtn.disabled = false;
      }
    });
    logsCard.append(logsBtn, logsOut);
    aliveGroup.appendChild(logsCard);

    view.appendChild(wrap);
  };
})();
