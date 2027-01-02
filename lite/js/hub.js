/**
 * Osler Lite — the Q-Bank hub.
 *
 * A vanilla port of the studio's Content tab: the folder tree browsed one
 * level at a time, the pack cards with their question count and progress
 * bar, plus a Tracker tab with the lifetime stats.
 */

import { icon } from "./icons.js";
import { engineMeta } from "./config.js";
import { escapeHtml, relativeTime, haptic, safeCount } from "./util.js";
import { packProgressForUids, listSessions, clearProgress } from "./store.js";

/**
 * @param {{tree: object[], onOpenPack: (node: object) => void,
 *          onOpenSession: (session: object) => void,
 *          onClearCache?: () => void}} opts
 */
export function createHub({ tree, onOpenPack, onOpenSession, onClearCache }) {
  const el = document.createElement("div");

  let tab = "content";
  /** The chain of folders currently open, root-first. */
  let stack = [];
  let search = "";

  const currentFolder = () => (stack.length ? stack[stack.length - 1] : null);

  function isPack(node) {
    return (node.files?.length ?? 0) > 0 && (node.items?.length ?? 0) === 0;
  }

  function childrenOf(node) {
    // The root of the tree is the folder list itself.
    return node ? (node.items ?? []) : tree;
  }

  /* ── Cards ──────────────────────────────────────────────────────────── */

  function packCard(node, index) {
    const meta = engineMeta(node.type);
    const count = safeCount(node.questionCount);
    const progress = packProgressForUids([node.uid]).get(node.uid);
    const attempted = progress?.attempted ?? 0;
    const pct = count > 0 ? Math.round((attempted / count) * 100) : 0;
    const desc = node.description ?? "";

    return `
      <button class="card card--interactive fade-in" data-act="pack" data-uid="${escapeHtml(node.uid)}"
              style="animation-delay:${Math.min(index, 10) * 0.03}s">
        <div class="pack__head">
          <span class="pack__icon" style="background:color-mix(in oklch, ${meta.color} 12%, transparent);color:${meta.color}">
            ${icon(meta.icon, 24)}
          </span>
          <span class="pack__title-wrap">
            <span class="pack__title">${escapeHtml(node.title)}</span>
            ${node.lang === "ar" ? `<span class="pack__badge">ع</span>` : ""}
            <span class="pack__meta">${count} question${count === 1 ? "" : "s"}</span>
          </span>
        </div>
        <p class="pack__desc ${desc ? "" : "pack__desc--empty"}">${escapeHtml(desc) || "&nbsp;"}</p>
        <div class="pack__foot">
          ${
            attempted > 0
              ? `<span class="pack__progress">
                   <span class="pack__progress-label"><span>Progress</span><span class="pack__progress-value">${pct}%</span></span>
                   <span class="metric-bar"><span class="metric-bar__fill" style="width:${pct}%"></span></span>
                 </span>`
              : `<span class="pack__cta">Start</span>`
          }
          <span class="pack__chevron">${icon("chevron-right", 16)}</span>
        </div>
      </button>`;
  }

  function folderCard(node, index) {
    const meta = engineMeta(node.type);
    const packs = node.packCount == null ? childrenOf(node).filter(isPack).length : safeCount(node.packCount);
    const count = safeCount(node.questionCount);
    const uids = [];
    const collect = (n) => {
      if ((n.items?.length ?? 0) === 0) {
        uids.push(n.uid);
        return;
      }
      n.items.forEach(collect);
    };
    childrenOf(node).forEach(collect);
    const progress = packProgressForUids(uids);
    let attempted = 0;
    let correct = 0;
    for (const p of progress.values()) {
      attempted += p.attempted;
      correct += p.correct;
    }
    const acc = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;

    return `
      <button class="card card--interactive fade-in" data-act="folder" data-uid="${escapeHtml(node.uid)}"
              style="animation-delay:${Math.min(index, 10) * 0.04}s">
        <div class="pack__head">
          <span class="pack__icon" style="background:color-mix(in oklch, ${meta.color} 12%, transparent);color:${meta.color}">
            ${icon("folder", 24)}
          </span>
          <span class="pack__title-wrap">
            <span class="pack__title">${escapeHtml(node.title)}</span>
            <span class="pack__meta">${packs} pack${packs === 1 ? "" : "s"}</span>
          </span>
        </div>
        <p class="pack__desc pack__desc--empty">&nbsp;</p>
        <div class="pack__foot">
          ${
            attempted > 0
              ? `<span class="pack__progress">
                   <span class="pack__progress-label"><span>Progress</span><span class="pack__progress-value">${acc}%</span></span>
                   <span class="metric-bar"><span class="metric-bar__fill" style="width:${acc}%"></span></span>
                 </span>`
              : `<span class="pack__cta">Start</span>`
          }
          <span class="pack__chevron">${icon("chevron-right", 16)}</span>
        </div>
      </button>`;
  }

  /* ── Content tab ────────────────────────────────────────────────────── */

  function breadcrumbs() {
    const root = `<button data-act="crumb" data-depth="-1" aria-current="page">All packs</button>`;
    if (!stack.length) return "";
    const crumbs = stack
      .map((node, i) => {
        const isLast = i === stack.length - 1;
        return `<button data-act="crumb" data-depth="${i}" ${isLast ? 'aria-current="page"' : ""}>${escapeHtml(node.title)}</button>`;
      })
      .join('<span class="crumbs__sep">/</span>');
    return `<nav class="crumbs" aria-label="Breadcrumb">${root}<span class="crumbs__sep">/</span>${crumbs}</nav>`;
  }

  function contentTabHTML() {
    const folder = currentFolder();
    const nodes = childrenOf(folder);
    const filtered = search
      ? nodes.filter((n) => n.title.toLowerCase().includes(search.toLowerCase()))
      : nodes;

    const ownPack = folder && (folder.files?.length ?? 0) > 0 ? folder : null;

    const head = folder
      ? `<div class="folder-head">
           <div class="folder-head__type">
             <span style="color:${engineMeta(folder.type).color}">${icon("folder", 14)}</span>
             <span style="color:${engineMeta(folder.type).color}">${escapeHtml(engineMeta(folder.type).label)}</span>
           </div>
           <h1 class="folder-head__title">${escapeHtml(folder.title)}</h1>
           <p class="folder-head__sub">${safeCount(folder.questionCount)} question${safeCount(folder.questionCount) === 1 ? "" : "s"}</p>
         </div>`
      : "";

    const cards = [];
    if (ownPack && !search) cards.push(packCard(ownPack, 0));
    filtered.forEach((node, i) => {
      cards.push(isPack(node) ? packCard(node, i + cards.length) : folderCard(node, i + cards.length));
    });

    const body = cards.length
      ? `<div class="grid">${cards.join("")}</div>`
      : `<div class="empty">
           <span class="empty__icon">${icon("search", 24)}</span>
           <p class="empty__title">No content packs available yet.</p>
           <p class="empty__body">${search ? "Try a different search term." : "Publish a Q-Bank pack to see it here."}</p>
         </div>`;

    return `
      <div class="search">
        ${icon("search", 16).replace("<svg", '<svg class="search__icon"')}
        <input type="search" placeholder="Search packs…" value="${escapeHtml(search)}" data-role="search" aria-label="Search packs" />
      </div>
      ${breadcrumbs()}
      ${head}
      ${body}`;
  }

  /* ── Tracker tab ────────────────────────────────────────────────────── */

  function trackerTabHTML() {
    const sessions = listSessions();
    const totals = sessions.reduce(
      (acc, s) => {
        acc.attempted += s.answeredCount ?? 0;
        acc.correct += s.correctCount ?? 0;
        acc.wrong += s.incorrectCount ?? 0;
        acc.flagged += s.flaggedCount ?? 0;
        acc.time += s.totalTimeMs ?? 0;
        return acc;
      },
      { attempted: 0, correct: 0, wrong: 0, flagged: 0, time: 0 },
    );
    const accuracy = totals.attempted > 0 ? Math.round((totals.correct / totals.attempted) * 100) : 0;
    const avg = totals.attempted > 0 ? totals.time / totals.attempted : 0;

    const tile = (label, value, iconName, tone) => `
      <div class="stat-tile stat-tile--compact">
        <div class="stat-tile__head">
          <span class="stat-tile__label">${label}</span>
          <span class="stat-tile__icon--${tone}">${icon(iconName, 16)}</span>
        </div>
        <div class="stat-tile__value">${value}</div>
      </div>`;

    const list = sessions.length
      ? sessions
          .slice(0, 12)
          .map(
            (s) => `
        <button class="session-row" data-act="session" data-id="${escapeHtml(s.id)}">
          <span class="pack__icon" style="background:color-mix(in oklch, ${engineMeta(s.engine).color} 12%, transparent);color:${engineMeta(s.engine).color}">
            ${icon(engineMeta(s.engine).icon, 22)}
          </span>
          <span class="session-row__body">
            <span class="session-row__title">${escapeHtml(s.packTitle)}</span>
            <span class="session-row__meta">${safeCount(s.correctCount)}/${safeCount(s.totalQuestions)} correct · ${relativeTime(s.startedAt)}</span>
          </span>
          ${icon("chevron-right", 16)}
        </button>`,
          )
          .join("")
      : `<div class="empty">
           <span class="empty__icon">${icon("activity", 24)}</span>
           <p class="empty__title">No records yet</p>
           <p class="empty__body">Finish a session and it will show up here.</p>
         </div>`;

    return `
      <h2 class="section-heading">${icon("bar-chart-3", 16)} Overview</h2>
      <div class="stat-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));margin-bottom:2rem">
        ${tile("Attempted", totals.attempted, "list-checks", "primary")}
        ${tile("Correct", totals.correct, "check", "success")}
        ${tile("Wrong", totals.wrong, "x", "destructive")}
        ${tile("Accuracy", `${accuracy}%`, "target", "warning")}
        ${tile("Avg time", avg ? `${Math.round(avg / 1000)}s` : "—", "timer", "info")}
        ${tile("Flagged", totals.flagged, "flag", "warning")}
      </div>

      <h2 class="section-heading">${icon("list-checks", 16)} Recent sessions</h2>
      ${list}

      ${
        sessions.length
          ? `<div style="display:flex;gap:.5rem;margin-top:1rem;flex-wrap:wrap">
               <button class="btn btn--outline btn--sm" data-act="reset">
                 ${icon("trash", 14)} Clear local progress
               </button>
               <button class="btn btn--outline btn--sm" data-act="clear-cache">
                 ${icon("download", 14)} Reload content
               </button>
             </div>`
          : `<button class="btn btn--outline btn--sm" data-act="clear-cache" style="margin-top:1rem">
               ${icon("download", 14)} Reload content
             </button>`
      }`;
  }

  /* ── Render ─────────────────────────────────────────────────────────── */

  function render() {
    el.innerHTML = tab === "content" ? contentTabHTML() : trackerTabHTML();
  }

  el.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-act]");
    if (!target) return;
    const act = target.dataset.act;

    if (act === "pack") {
      haptic("selection");
      const node = findByUid(target.dataset.uid);
      if (!node) return;
      // The card itself carries the loading state — a toast would cover the
      // session that is about to open.
      target.classList.add("is-loading");
      try {
        await onOpenPack(node);
      } finally {
        target.classList.remove("is-loading");
      }
    } else if (act === "folder") {
      haptic("selection");
      const node = findByUid(target.dataset.uid);
      if (node) {
        stack = [...stack, node];
        render();
      }
    } else if (act === "crumb") {
      const depth = Number(target.dataset.depth);
      stack = depth < 0 ? [] : stack.slice(0, depth + 1);
      render();
    } else if (act === "session") {
      onOpenSession(target.dataset.id);
    } else if (act === "reset") {
      if (confirm("Clear all local progress and saved sessions on this device?")) {
        clearProgress();
        render();
      }
    } else if (act === "clear-cache") {
      onClearCache?.();
    }
  });

  el.addEventListener("input", (event) => {
    if (event.target.dataset.role !== "search") return;
    search = event.target.value;
    const caret = event.target.selectionStart;
    render();
    const input = el.querySelector('[data-role="search"]');
    if (input) {
      input.focus();
      input.setSelectionRange(caret, caret);
    }
  });

  function findByUid(uid) {
    const walk = (nodes) => {
      for (const node of nodes ?? []) {
        if (node.uid === uid) return node;
        const hit = walk(node.items);
        if (hit) return hit;
      }
      return null;
    };
    return walk(tree);
  }

  render();

  return {
    el,
    render,
    setTab(next) {
      tab = next;
      render();
    },
    getTab: () => tab,
    reset() {
      stack = [];
      search = "";
    },
  };
}
