/**
 * Osler Lite — application bootstrap.
 *
 * Owns the router (query-string state), the hub chrome (header + tabs) and
 * the mount points for the session and the results screen.
 */

import { API_BASE } from "./config.js";
import { fetchManifest, getContentVersion, clearCache } from "./api.js";
import { getSettings, saveSettings, saveSession, getSession } from "./store.js";
import { applyTheme, nextTheme } from "./themes.js";
import { icon } from "./icons.js";
import { escapeHtml, haptic, shuffle } from "./util.js";
import { createHub } from "./hub.js";
import { createSession } from "./session.js";
import { createResults } from "./results.js";
import { contentToQuestions, loadPack, findNode } from "./content.js";

const headerEl = document.getElementById("hub-header");
const tabsEl = document.getElementById("hub-tabs");
const contentEl = document.getElementById("hub-content");
const sessionHost = document.getElementById("session-host");
const toastHost = document.getElementById("toast-host");

const state = {
  manifest: null,
  hub: null,
  sessionCtl: null,
  resultsEl: null,
};

/* ── Chrome ────────────────────────────────────────────────────────────── */

function renderHeader() {
  headerEl.innerHTML = `
    <div class="page-header">
      <span class="page-header__icon">${icon("clipboard-check", 20)}</span>
      <span class="page-header__body">
        <h1 class="page-header__title">Q-Bank Studio</h1>
        <p class="page-header__subtitle">Build a study session from quizzes, banks and written prompts.</p>
      </span>
      <span class="page-header__actions">
        <button class="icon-btn" data-act="theme" title="Toggle theme" aria-label="Toggle light and dark theme" data-role="theme-btn">${themeToggleIcon()}</button>
      </span>
    </div>`;
}

/** The icon that shows the theme you would switch TO. */
function themeToggleIcon() {
  return getSettings().theme === "dark" ? icon("sun", 18) : icon("moon", 18);
}

function renderTabs() {
  const active = state.hub?.getTab?.() ?? "content";
  tabsEl.innerHTML = `
    <div class="hub-tabs__inner">
      <div></div>
      <nav class="hub-tabs__nav">
        <button class="tab" role="tab" data-tab="content" aria-selected="${active === "content"}">
          ${icon("grid-3x3", 16)}<span class="tab__label">Content</span>
        </button>
        <button class="tab" role="tab" data-tab="tracker" aria-selected="${active === "tracker"}">
          ${icon("activity", 16)}<span class="tab__label">Tracker</span>
        </button>
      </nav>
      <div></div>
    </div>`;
}

/* ── Toast ─────────────────────────────────────────────────────────────── */

function toast(message, ms = 2600) {
  const node = document.createElement("div");
  node.className = "toast";
  node.textContent = message;
  toastHost.appendChild(node);
  setTimeout(() => node.remove(), ms);
}

/* ── Theme ─────────────────────────────────────────────────────────────── */

function toggleTheme() {
  const next = nextTheme(getSettings().theme);
  saveSettings({ theme: next });
  applyTheme(next);
  const btn = headerEl.querySelector('[data-role="theme-btn"]');
  if (btn) btn.innerHTML = themeToggleIcon();
}

/* ── Navigation ────────────────────────────────────────────────────────── */

function navigate(params, { replace = false } = {}) {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  history[replace ? "replaceState" : "pushState"]({}, "", url);
  render();
}

/* ── Views ─────────────────────────────────────────────────────────────── */

function showHub() {
  sessionHost.innerHTML = "";
  state.sessionCtl = null;
  state.resultsEl = null;
  if (!state.hub) {
    state.hub = createHub({
      tree: state.manifest.items,
      onOpenPack: openPack,
      onOpenSession: (id) => navigate({ view: "results", session: id }),
      onClearCache: async () => {
        await clearCache();
        toast("Content cache cleared — reloading.");
        setTimeout(() => location.reload(), 600);
      },
    });
  }
  contentEl.innerHTML = "";
  contentEl.appendChild(state.hub.el);
  renderTabs();
}

async function openPack(node) {
  let questions;
  try {
    const content = await loadPack(node);
    questions = contentToQuestions(content, node);
  } catch (error) {
    console.error(error);
    toast(`Could not load ${node.title}. Check the worker connection.`, 4200);
    return;
  }
  if (!questions.length) {
    toast("That pack has no questions.", 2600);
    return;
  }
  if (getSettings().order === "random") questions = shuffle(questions);
  navigate({ uid: node.uid, view: null, session: null, tab: null });
  startSession(node, questions);
}

function startSession(node, questions, saved = null) {
  const settings = getSettings();
  const ctl = createSession({
    node,
    questions,
    settings,
    onExit: () => {
      ctl.destroy();
      sessionHost.innerHTML = "";
      navigate({ uid: null, view: null });
      showHub();
    },
    onFinish: (session) => {
      ctl.destroy();
      const savedSession = {
        id: session.id,
        packUid: session.packUid,
        packTitle: session.packTitle,
        engine: session.engine,
        mode: session.mode,
        totalQuestions: session.questions.length,
        answeredCount: session.questions.filter((_q, i) => session.answers[i] !== undefined).length,
        correctCount: session.questions.filter((q, i) => session.revealed[i] && session.answers[i] === q.correct).length,
        incorrectCount: session.questions.filter((q, i) => session.revealed[i] && session.answers[i] !== q.correct).length,
        flaggedCount: Object.values(session.flagged).filter(Boolean).length,
        totalTimeMs: Object.values(session.questionTimes ?? {}).reduce((a, b) => a + (b ?? 0), 0),
        startedAt: session.startedAt,
        completedAt: session.completedAt,
        answers: session.answers,
        revealed: session.revealed,
        flagged: session.flagged,
        questionTimes: session.questionTimes,
        questions: session.questions,
      };
      saveSession(savedSession);
      sessionHost.innerHTML = "";
      navigate({ uid: null, view: "results", session: savedSession.id });
      showResults(savedSession, node);
    },
  });
  state.sessionCtl = ctl;
  sessionHost.innerHTML = "";
  sessionHost.appendChild(ctl.el);
}

function showResults(savedSession, node) {
  const target = node ?? findNode(state.manifest.items, savedSession.packUid);
  if (!target) {
    showHub();
    return;
  }
  const results = createResults({
    session: savedSession,
    node: target,
    onRetake: () => openPack(target),
    onBack: () => {
      navigate({ view: null, session: null });
      showHub();
    },
    onReview: () => {},
  });
  state.resultsEl = results;
  contentEl.innerHTML = "";
  contentEl.appendChild(results.el);
  renderTabs();
}

function showSavedSession(id) {
  const saved = getSession(id);
  if (!saved) {
    toast("That session is no longer available.");
    showHub();
    return;
  }
  const node = findNode(state.manifest.items, saved.packUid);
  if (!node) {
    showHub();
    return;
  }
  showResults(saved, node);
}

/* ── Render ────────────────────────────────────────────────────────────── */

function render() {
  const params = new URLSearchParams(location.search);

  if (params.get("uid") && state.sessionCtl) return;

  const tab = params.get("tab");
  if (tab === "tracker" || tab === "content") {
    if (state.hub && state.hub.getTab() !== tab) state.hub.setTab(tab);
  }

  if (params.get("view") === "results" && params.get("session")) {
    showSavedSession(params.get("session"));
    return;
  }

  showHub();
}

/* ── Events ────────────────────────────────────────────────────────────── */

headerEl.addEventListener("click", (event) => {
  const target = event.target.closest('[data-act="theme"]');
  if (!target) return;
  haptic("selection");
  toggleTheme();
});

tabsEl.addEventListener("click", (event) => {
  const target = event.target.closest("[data-tab]");
  if (!target) return;
  haptic("selection");
  const tab = target.dataset.tab;
  state.hub?.setTab(tab);
  renderTabs();
  navigate({ tab: tab === "content" ? null : tab });
});

window.addEventListener("popstate", render);

/* ── Boot ──────────────────────────────────────────────────────────────── */

async function boot() {
  const settings = getSettings();
  applyTheme(settings.theme);
  renderHeader();
  renderTabs();

  contentEl.innerHTML = `
    <div class="grid">
      ${Array.from({ length: 6 })
        .map(
          () => `
        <div class="card card--interactive" style="min-height:168px">
          <div class="pack__head">
            <span class="skeleton" style="width:3rem;height:3rem;border-radius:var(--radius-xl)"></span>
            <span style="flex:1">
              <span class="skeleton" style="display:block;width:60%;height:.9rem;margin-bottom:.5rem"></span>
              <span class="skeleton" style="display:block;width:40%;height:.75rem"></span>
            </span>
          </div>
          <span class="skeleton" style="display:block;width:100%;height:.7rem;margin-top:.5rem"></span>
          <span class="skeleton" style="display:block;width:80%;height:.7rem;margin-top:.4rem"></span>
        </div>`,
        )
        .join("")}
    </div>`;

  try {
    await getContentVersion();
    state.manifest = await fetchManifest();
  } catch (error) {
    console.error(error);
    contentEl.innerHTML = `
      <div class="empty">
        <span class="empty__icon">${icon("x", 24)}</span>
        <p class="empty__title">Could not reach the content service</p>
        <p class="empty__body">
          Nothing answered at <code>${escapeHtml(API_BASE)}</code>.<br />
          The worker only accepts browser requests from the instance's own origin, so a page served
          from <code>localhost</code> has to go through the local proxy:
          <code>node lite/scripts/mock-api.mjs --proxy &lt;worker-url&gt;</code>.
        </p>
        <button class="btn btn--outline" data-act="retry" style="margin-top:.5rem">Retry</button>
      </div>`;
    contentEl.addEventListener(
      "click",
      (event) => {
        if (event.target.closest('[data-act="retry"]')) location.reload();
      },
      { once: true },
    );
    return;
  }

  showHub();

  const uid = new URLSearchParams(location.search).get("uid");
  if (uid) {
    const node = findNode(state.manifest.items, uid);
    if (node) openPack(node);
  }
}

boot();
