/**
 * Osler Lite — the results screen.
 *
 * Mirrors the studio's results view: the score ring, the four stat tiles,
 * the topic/difficulty breakdowns and the per-question review list with
 * All / Missed / Flagged filters.
 */

import { icon } from "./icons.js";
import { choiceLetter } from "./config.js";
import { renderMarkdown, plainText } from "./markdown.js";
import { assetUrl } from "./api.js";
import { escapeHtml, formatMs } from "./util.js";

/**
 * @param {{session: object, node: object, onRetake: () => void,
 *          onBack: () => void, onReview: (index: number) => void}} opts
 */
export function createResults({ session, node, onRetake, onBack, onReview }) {
  const el = document.createElement("div");
  const lang = node.lang ?? "en";

  const total = session.questions.length;
  const answered = session.questions.filter((_q, i) => session.answers[i] !== undefined).length;
  const correct = session.questions.filter((q, i) => session.revealed[i] && session.answers[i] === q.correct).length;
  const wrong = answered - correct;
  const flagged = Object.values(session.flagged).filter(Boolean).length;
  const pct = total > 0 ? Math.round((correct / total) * 100) : 0;
  const totalTimeMs = Object.values(session.questionTimes ?? {}).reduce((a, b) => a + (b ?? 0), 0);
  const avgTimeMs = answered > 0 ? totalTimeMs / answered : 0;

  const resolveAsset = (src) => assetUrl(node, src);

  let filter = "all";

  function ringHTML(percent) {
    const radius = 26;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference - (percent / 100) * circumference;
    const tone = percent >= 70 ? "var(--success)" : percent >= 40 ? "var(--warning)" : "var(--destructive)";
    return `
      <div class="score__ring">
        <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true">
          <circle cx="32" cy="32" r="${radius}" fill="none" stroke="var(--border)" stroke-width="6" />
          <circle cx="32" cy="32" r="${radius}" fill="none" stroke="${tone}" stroke-width="6" stroke-linecap="round"
                  stroke-dasharray="${circumference}" stroke-dashoffset="${offset}" />
        </svg>
        <span class="score__ring-value">${percent}%</span>
      </div>`;
  }

  function tile(label, value, iconName, tone) {
    return `
      <div class="stat-tile stat-tile--compact">
        <div class="stat-tile__head">
          <span class="stat-tile__label">${label}</span>
          <span class="stat-tile__icon--${tone}">${icon(iconName, 16)}</span>
        </div>
        <div class="stat-tile__value">${value}</div>
      </div>`;
  }

  function itemHTML(index) {
    const q = session.questions[index];
    const selected = session.answers[index];
    const isMcq = Array.isArray(q.choices) && q.choices.length > 0;
    const isCorrect = isMcq && selected === q.correct;
    const skipped = selected === undefined;
    const state = skipped ? "skipped" : isCorrect ? "correct" : "wrong";
    const chosenLetter = isMcq ? choiceLetter(selected ?? 0, lang) : "—";
    const correctLetter = isMcq ? choiceLetter(q.correct, lang) : "—";

    return `
      <div class="result-item result-item--${state}">
        <button class="result-item__head" data-act="expand" data-index="${index}" aria-expanded="false">
          <span class="result-item__index">${index + 1}</span>
          <span class="result-item__preview">${escapeHtml(plainText(q.stem, 120))}</span>
          ${icon("chevron-down", 16)}
        </button>
        <div class="result-item__body" hidden>
          <div class="prose" style="font-size:.95rem;margin-bottom:.75rem">${renderMarkdown(q.stem, { resolveAsset })}</div>
          <div class="q-verdict" style="margin-bottom:.75rem">
            <div class="q-verdict__item">
              ${isCorrect ? icon("check", 14) : icon("x", 14)}
              <span class="${isCorrect ? "q-verdict__ok" : "q-verdict__no"}">${
                skipped ? "Skipped" : isCorrect ? "Correct" : "Incorrect"
              }</span>
            </div>
            ${
              isMcq
                ? `<div class="q-verdict__item"><span class="q-verdict__time">Your answer: ${escapeHtml(chosenLetter)}</span></div>
                   <div class="q-verdict__item"><span class="q-verdict__time">Correct: ${escapeHtml(correctLetter)}</span></div>`
                : ""
            }
            <div class="q-verdict__item">
              ${icon("timer", 14)}
              <span class="q-verdict__time">${formatMs(session.questionTimes?.[index])}</span>
            </div>
          </div>
          ${
            isMcq && !skipped && !isCorrect
              ? `<div class="prose" style="font-size:.875rem;margin-bottom:.5rem">
                   <strong>${escapeHtml(correctLetter)}.</strong> ${escapeHtml(q.choices[q.correct] ?? "")}
                 </div>`
              : ""
          }
          <div class="prose" style="font-size:.875rem">${renderMarkdown(q.explanation || "No explanation provided.", { resolveAsset })}</div>
        </div>
      </div>`;
  }

  function listHTML() {
    const items = session.questions
      .map((_q, i) => i)
      .filter((i) => {
        const selected = session.answers[i];
        if (filter === "missed") return selected === undefined || (session.revealed[i] && selected !== session.questions[i].correct);
        if (filter === "flagged") return session.flagged[i] === true;
        return true;
      });
    if (!items.length) {
      return `<div class="empty">
          <span class="empty__icon">${icon("search", 24)}</span>
          <p class="empty__title">Nothing to show</p>
          <p class="empty__body">No questions match this filter.</p>
        </div>`;
    }
    return items.map(itemHTML).join("");
  }

  function render() {
    const counts = {
      all: total,
      missed: session.questions.filter((q, i) => {
        const selected = session.answers[i];
        return selected === undefined || (session.revealed[i] && selected !== q.correct);
      }).length,
      flagged,
    };

    el.innerHTML = `
      <div class="results">
        <div class="score">
          ${ringHTML(pct)}
          <div>
            <div class="score__title">${correct === total && total > 0 ? "Perfect run" : "Test results"}</div>
            <div class="score__sub">${escapeHtml(node.title)} · ${total} question${total === 1 ? "" : "s"} · ${pct}% accuracy</div>
          </div>
        </div>

        <div class="stat-grid" style="margin-bottom:2rem">
          ${tile("Answered", `${answered}/${total}`, "list-checks", "primary")}
          ${tile("Flagged", flagged, "flag", "warning")}
          ${tile("Total time", formatMs(totalTimeMs), "timer", "info")}
          ${tile("Avg / question", formatMs(avgTimeMs), "timer", "info")}
        </div>

        <h2 class="section-heading">${icon("list-checks", 16)} Question review</h2>
        <div class="segmented" role="radiogroup" aria-label="Filter questions" style="margin-bottom:1rem">
          <button class="segmented__item" role="radio" data-filter="all" aria-checked="${filter === "all"}">All · ${counts.all}</button>
          <button class="segmented__item" role="radio" data-filter="missed" aria-checked="${filter === "missed"}">Missed · ${counts.missed}</button>
          <button class="segmented__item" role="radio" data-filter="flagged" aria-checked="${filter === "flagged"}">Flagged · ${counts.flagged}</button>
        </div>
        <div data-role="list">${listHTML()}</div>

        <div style="display:flex;gap:.5rem;margin-top:1.5rem;flex-wrap:wrap">
          <button class="btn btn--default" data-act="retake">${icon("rotate-ccw", 16)} Retake</button>
          <button class="btn btn--outline" data-act="back">Back to Q-Bank</button>
        </div>
      </div>`;
  }

  el.addEventListener("click", (event) => {
    const filterBtn = event.target.closest("[data-filter]");
    if (filterBtn) {
      filter = filterBtn.dataset.filter;
      render();
      return;
    }
    const target = event.target.closest("[data-act]");
    if (!target) return;
    if (target.dataset.act === "expand") {
      const body = target.nextElementSibling;
      const open = body.hidden;
      body.hidden = !open;
      target.setAttribute("aria-expanded", String(open));
      if (open) onReview?.(Number(target.dataset.index));
    } else if (target.dataset.act === "retake") {
      onRetake();
    } else if (target.dataset.act === "back") {
      onBack();
    }
  });

  render();

  return { el, render };
}
