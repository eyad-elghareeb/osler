/**
 * Osler Lite — the quiz session.
 *
 * A vanilla port of the Q-Bank studio's session screen: the navy exam-mode
 * top bar, the desktop question strip, the draggable split between the
 * question column and the explanation column, the scroll-snap gallery (or
 * the single-question pager), the option states, the flag, the timer and
 * the keyboard shortcuts.
 */

import { icon } from "./icons.js";
import { choiceLetter, engineMeta } from "./config.js";
import { renderMarkdown } from "./markdown.js";
import { assetUrl } from "./api.js";
import { recordAnswer, setFlag, saveSettings } from "./store.js";
import { escapeHtml, formatTime, formatMs, haptic, uid, safeCount } from "./util.js";

const PROX_MIN_RATIO = 0.3;
const PROX_MAX_RATIO = 0.75;

/**
 * Build and mount a session.
 * @param {{node: object, questions: object[], settings: object,
 *          onExit: () => void, onFinish: (session: object) => void}} opts
 */
export function createSession({ node, questions, settings, onExit, onFinish }) {
  const meta = engineMeta(node.type);
  const lang = node.lang ?? "en";
  const rtl = lang === "ar";
  const total = questions.length;

  const session = {
    id: uid("q"),
    packUid: node.uid,
    packTitle: node.title,
    engine: node.type,
    mode: settings.mode,
    order: settings.order,
    scrolling: settings.scrolling,
    explanationMode: settings.explanationMode,
    fontSize: [15, 17, 20].includes(settings.fontSize) ? settings.fontSize : 17,
    secPerQuestion: settings.secPerQuestion ?? 60,
    questions,
    answers: {},
    revealed: {},
    flagged: {},
    current: 0,
    startedAt: Date.now(),
    completedAt: null,
    questionTimes: {},
    questionStartedAt: Date.now(),
    paused: false,
    pausedMs: 0,
    pauseStartedAt: null,
    splitRatio: settings.splitRatio ?? 0.55,
    mobileTab: "question",
    finished: false,
  };

  if (session.mode === "timed") {
    session.deadline = session.startedAt + total * session.secPerQuestion * 1000;
  }

  const resolveAsset = (src) => assetUrl(node, src);

  /* ── DOM ────────────────────────────────────────────────────────────── */

  const el = document.createElement("div");
  el.className = "session";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", `Q-Bank session: ${node.title}`);

  el.innerHTML = `
    <header class="session-bar">
      <button class="session-bar__back" data-act="exit" title="Back to Q-Bank" aria-label="Back to Q-Bank">
        <span class="session-bar__back-icon">${icon("graduation-cap", 16)}</span>
        <span class="session-bar__back-label">QBank</span>
      </button>
      <div class="session-bar__divider" aria-hidden="true"></div>
      <div class="session-bar__title">
        <strong>${escapeHtml(node.title)}</strong>
        <span aria-hidden="true">·</span>
        <span data-role="mode-label">${session.mode === "timed" ? "Timed" : "Tutor"}</span>
      </div>
      <div class="session-bar__center">
        <span class="session-bar__counter" data-role="counter" role="status" aria-live="polite">Question 1 of ${total}</span>
        <span class="session-bar__counter--compact" aria-hidden="true">1/${total}</span>
      </div>
      <div class="session-bar__right">
        <button class="session-bar__icon" data-act="settings" title="Session settings" aria-label="Session settings" aria-expanded="false">
          ${icon("sliders", 14)}
        </button>
        <div class="timer" data-role="timer" role="timer" aria-label="Elapsed time">${icon("clock", 14)}<span data-role="timer-value">00:00</span></div>
        <button class="session-bar__icon" data-act="pause" title="Pause" aria-label="Pause">${icon("pause", 14)}</button>
      </div>
    </header>

    <div class="session-body">
      <nav class="nav-strip" aria-label="Question navigator">
        <div class="nav-strip__list" data-role="nav-list"></div>
      </nav>

      <main class="session-main">
        <div class="tutor-tabs" role="tablist" aria-label="Question and explanation">
          <button class="tutor-tab" role="tab" data-act="tab-question" aria-selected="true">Question</button>
          <button class="tutor-tab" role="tab" data-act="tab-explanation" aria-selected="false">Explanation</button>
        </div>

        <div class="split" data-role="split">
          <section class="qcol qcol--split" data-role="qcol">
            <div class="qcol__inner">
              <div class="gallery" data-role="gallery"></div>
            </div>
          </section>
          <div class="divider" data-role="divider" role="separator" aria-orientation="vertical" aria-label="Resize explanation panel" tabindex="0"></div>
          <aside class="acol" data-role="acol" aria-label="Explanation">
            <div class="acol__inner" data-role="explanation"></div>
          </aside>
        </div>

        <footer class="action-bar action-bar--desktop">
          <button class="btn btn--outline btn--sm" data-act="prev" ${session.current === 0 ? "disabled" : ""}>
            ${icon("chevron-left", 16)}<span>Previous</span>
          </button>
          <div class="action-bar__spacer"></div>
          <button class="btn btn--outline btn--sm" data-act="flag" data-role="flag-btn">
            ${icon("flag", 16)}<span data-role="flag-label">Flag</span>
          </button>
          <div class="action-bar__divider" aria-hidden="true"></div>
          <button class="btn btn--default btn--sm" data-act="next" data-role="next-desktop">Next</button>
        </footer>

        <footer class="action-bar action-bar--mobile">
          <button class="btn btn--outline btn--sm" data-act="prev" aria-label="Previous question">${icon("chevron-left", 16)}</button>
          <button class="btn btn--default btn--sm action-bar__next" data-act="next" data-role="next-mobile">Next</button>
        </footer>
      </main>
    </div>

    <div class="overlay" data-role="pause-overlay" hidden>
      <div class="overlay__card">
        <div class="overlay__icon">${icon("pause", 28)}</div>
        <div class="overlay__title">Test paused</div>
        <p class="overlay__body">The timer is stopped. Resume to continue your test.</p>
        <div class="overlay__actions">
          <button class="btn btn--default btn--lg" data-act="resume">Resume test</button>
          <button class="btn btn--outline btn--lg" data-act="exit">Save &amp; exit for now</button>
        </div>
      </div>
    </div>
  `;

  const $ = (sel) => el.querySelector(sel);
  const gallery = $('[data-role="gallery"]');
  const navList = $('[data-role="nav-list"]');
  const explanationEl = $('[data-role="explanation"]');
  const qcol = $('[data-role="qcol"]');
  const acol = $('[data-role="acol"]');
  const divider = $('[data-role="divider"]');
  const counter = $('[data-role="counter"]');
  const timerValue = $('[data-role="timer-value"]');
  const timerEl = $('[data-role="timer"]');
  const flagLabel = $('[data-role="flag-label"]');
  const split = $('[data-role="split"]');

  /* ── Rendering ──────────────────────────────────────────────────────── */

  function questionPageHTML(index) {
    const q = session.questions[index];
    const lang2 = q.lang ?? lang;
    const rtl2 = lang2 === "ar";
    const revealed = session.revealed[index] === true;
    const selected = session.answers[index];
    const isMcq = Array.isArray(q.choices) && q.choices.length > 0;

    const parts = [];

    if (q.difficulty && q.difficulty !== "standard") {
      parts.push(`<div class="q-difficulty">${escapeHtml(q.difficulty)}</div>`);
    }

    if (q.emqSetId) {
      parts.push(`
        <div class="q-emq">
          <div class="q-emq__label">Extended matching${q.emqTheme ? ` · ${escapeHtml(q.emqTheme)}` : ""}</div>
          <div class="q-emq__instruction">${escapeHtml(
            q.emqInstruction ||
              "For each scenario, choose the single most likely answer. Each option may be used once, more than once, or not at all.",
          )}</div>
          ${safeCount(q.emqTotal) > 1 ? `<div class="q-emq__stem-of">Stem ${safeCount(q.emqIndex) + 1} of ${safeCount(q.emqTotal)}</div>` : ""}
        </div>`);
    }

    const stemImages = (q.images ?? [])
      .map((img) => `<img src="${escapeHtml(resolveAsset(img.src))}" alt="${escapeHtml(img.alt ?? "")}" loading="lazy">`)
      .join("");
    if (stemImages) parts.push(`<div class="q-images">${stemImages}</div>`);

    parts.push(`
      <div class="q-stem" dir="${rtl2 ? "rtl" : "ltr"}">
        <div class="prose" style="font-size:${session.fontSize}px;font-weight:700;line-height:1.7">
          ${renderMarkdown(q.stem, { resolveAsset })}
        </div>
      </div>`);

    if (isMcq) {
      const verdict = revealed
        ? `<div class="q-verdict">
             <div class="q-verdict__item">
               ${selected === q.correct ? icon("check", 14) : icon("x", 14)}
               <span class="${selected === q.correct ? "q-verdict__ok" : "q-verdict__no"}">${
                 selected === q.correct ? "Correct" : "Incorrect"
               }</span>
             </div>
             <div class="q-verdict__item">
               ${icon("timer", 14)}
               <span class="q-verdict__time">${formatMs(session.questionTimes[index])}</span>
               <span style="opacity:.6">time spent</span>
             </div>
           </div>`
        : "";

      const options = q.choices
        .map((choice, ci) => {
          const isSelected = selected === ci;
          const isCorrect = ci === q.correct;
          let cls = "option";
          let letter = escapeHtml(choiceLetter(ci, lang2));
          if (revealed) {
            if (isCorrect) {
              cls += " option--correct";
              letter = icon("check", 16);
            } else if (isSelected) {
              cls += " option--wrong";
              letter = icon("x", 16);
            } else {
              cls += " option--dim";
            }
          } else if (isSelected) {
            cls += " option--selected";
          }
          const choiceImages = (q.choiceImages?.[ci] ?? [])
            .map((img) => `<img src="${escapeHtml(resolveAsset(img.src))}" alt="" loading="lazy" style="max-height:12.5rem;width:auto;border-radius:var(--radius-lg);margin-top:.5rem">`)
            .join("");
          return `
            <button class="${cls}" data-act="choose" data-index="${index}" data-choice="${ci}" ${revealed ? "disabled" : ""}>
              <span class="option__letter">${letter}</span>
              <span class="option__body" dir="${rtl2 ? "rtl" : "ltr"}">
                ${renderMarkdown(choice, { resolveAsset })}
                ${choiceImages}
              </span>
            </button>`;
        })
        .join("");

      parts.push(`
        <div class="q-options">
          <div class="q-options__label">${revealed ? "Answer" : "Select one"}</div>
          ${verdict}
          <div class="q-options__list">${options}</div>
        </div>`);
    } else if (revealed) {
      parts.push(`
        <div class="q-options">
          <div class="q-options__label">Model answer</div>
          <div class="prose" style="font-size:.95rem">${renderMarkdown(q.modelAnswer ?? q.explanation ?? "", { resolveAsset })}</div>
        </div>`);
    }

    // In inline mode the explanation lives under the question, not in its
    // own column.
    if (session.explanationMode === "inline" && revealed) {
      parts.push(`<div style="margin-top:1.5rem">${explanationCardHTML(index)}</div>`);
    }

    return parts.join("");
  }

  function explanationCardHTML(index) {
    const q = session.questions[index];
    const revealed = session.revealed[index] === true;
    if (!revealed) return "";

    const selected = session.answers[index];
    const isMcq = Array.isArray(q.choices) && q.choices.length > 0;
    const isCorrect = isMcq && selected === q.correct;
    const selectedLetter = isMcq ? choiceLetter(selected ?? 0, lang) : "—";
    const correctLetter = isMcq ? choiceLetter(q.correct, lang) : "—";

    const head = `
      <div class="explain__head">
        <div class="explain__badge">${isCorrect ? icon("check", 20) : icon("x", 20)}</div>
        <div>
          <div class="explain__title">${isMcq ? (isCorrect ? "Correct" : "Incorrect") : "Answer revealed"}</div>
          <div class="explain__meta">${
            isMcq
              ? `Your answer: ${escapeHtml(selectedLetter)}${isCorrect ? "" : ` · Correct answer: ${escapeHtml(correctLetter)}`}`
              : "Review the explanation and reference material below."
          }</div>
        </div>
      </div>`;

    const explanationImages = (q.explanationImages ?? [])
      .map((img) => `<img src="${escapeHtml(resolveAsset(img.src))}" alt="${escapeHtml(img.alt ?? "")}" loading="lazy" style="max-width:100%;border-radius:var(--radius-lg);margin-top:.75rem">`)
      .join("");

    const tags = (q.tags ?? []).length
      ? `<div class="explain__tags">
           ${q.difficulty ? `<span class="tag tag--accent">${escapeHtml(q.difficulty)}</span>` : ""}
           ${q.tags.map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join("")}
         </div>`
      : q.difficulty
        ? `<div class="explain__tags"><span class="tag tag--accent">${escapeHtml(q.difficulty)}</span></div>`
        : "";

    return `
      <div class="explain ${isCorrect ? "" : "explain--wrong"}">
        ${head}
        <div class="explain__body">
          <div class="explain__heading">${icon("lightbulb", 16)}<h3>Explanation</h3></div>
          <div class="prose" style="font-size:14px" dir="auto">
            ${renderMarkdown(q.explanation || "No explanation provided.", { resolveAsset })}
          </div>
          ${explanationImages}
          ${tags}
        </div>
      </div>`;
  }

  function explanationHTML(index) {
    const q = session.questions[index];
    const revealed = session.revealed[index] === true;

    if (!revealed) {
      if (session.mode === "timed") {
        return `<div class="acol__placeholder">
            ${icon("eye", 24)}
            <p style="margin-top:.75rem">Answers stay hidden until the test ends.</p>
          </div>`;
      }
      return `<div class="acol__placeholder">${icon("lightbulb", 24)}<p style="margin-top:.75rem">Select one answer to see the explanation.</p></div>`;
    }

    return explanationCardHTML(index);
  }

  function navCellHTML(index) {
    const q = session.questions[index];
    const selected = session.answers[index];
    const answered = selected !== undefined;
    const revealed = session.revealed[index] === true;
    const flagged = session.flagged[index] === true;
    let cls = "nav-cell";
    if (index === session.current) cls += " nav-cell--current";
    else if (flagged) cls += " nav-cell--flagged";
    else if (revealed && q.correct >= 0) {
      cls += selected === q.correct ? " nav-cell--correct" : " nav-cell--wrong";
    } else if (answered) cls += " nav-cell--answered";
    return `<button class="${cls}" data-act="jump" data-index="${index}" title="Question ${index + 1}">${index + 1}</button>`;
  }

  /* ── Painting ───────────────────────────────────────────────────────── */

  function paintPages() {
    gallery.innerHTML = session.questions
      .map((_q, index) => `<article class="gallery__page" data-page="${index}">${questionPageHTML(index)}</article>`)
      .join("");
  }

  function paintNav() {
    navList.innerHTML = session.questions.map((_q, index) => navCellHTML(index)).join("");
  }

  function paintExplanation() {
    explanationEl.innerHTML = explanationHTML(session.current);
  }

  function paintBar() {
    counter.textContent = `Question ${session.current + 1} of ${total}`;
    const compact = el.querySelector(".session-bar__counter--compact");
    if (compact) compact.textContent = `${session.current + 1}/${total}`;
    const modeLabel = el.querySelector('[data-role="mode-label"]');
    if (modeLabel) modeLabel.textContent = session.mode === "timed" ? "Timed" : "Tutor";
    const flagged = session.flagged[session.current] === true;
    if (flagLabel) flagLabel.textContent = flagged ? "Flagged" : "Flag";
    const flagBtn = el.querySelector('[data-role="flag-btn"]');
    if (flagBtn) {
      flagBtn.style.borderColor = flagged ? "var(--warning)" : "";
      flagBtn.style.background = flagged ? "var(--warning-soft)" : "";
      flagBtn.style.color = flagged ? "var(--warning)" : "";
    }
    const prevBtn = el.querySelector('[data-act="prev"]');
    if (prevBtn) prevBtn.disabled = session.current === 0;
    const last = session.current === total - 1;
    el.querySelector('[data-role="next-desktop"]').textContent = last ? "Finish" : "Next";
    el.querySelector('[data-role="next-mobile"]').textContent = last ? "Finish" : "Next";
  }

  function paintSplit() {
    const inline = session.explanationMode === "inline";
    split.classList.toggle("split--inline", inline);
    el.classList.toggle("session--inline", inline);
    const ratio = session.splitRatio;
    if (inline) {
      qcol.style.width = "100%";
      acol.style.width = "0%";
    } else {
      qcol.style.width = `${ratio * 100}%`;
      acol.style.width = `${(1 - ratio) * 100}%`;
    }
    divider.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
  }

  function paintTabs() {
    const qTab = el.querySelector('[data-act="tab-question"]');
    const eTab = el.querySelector('[data-act="tab-explanation"]');
    const revealed = session.revealed[session.current] === true;
    qTab.setAttribute("aria-selected", String(session.mobileTab === "question"));
    eTab.setAttribute("aria-selected", String(session.mobileTab === "explanation"));
    eTab.setAttribute("aria-disabled", String(!revealed));
    qTab.querySelector(".tutor-tab__underline")?.remove();
    eTab.querySelector(".tutor-tab__underline")?.remove();
    if (session.mobileTab === "question") {
      qTab.insertAdjacentHTML("beforeend", '<span class="tutor-tab__underline"></span>');
    } else {
      eTab.insertAdjacentHTML("beforeend", '<span class="tutor-tab__underline"></span>');
    }
    const mobile = window.matchMedia("(max-width: 1023px)").matches;
    const inline = session.explanationMode === "inline";
    qcol.classList.toggle("qcol--mobile-hidden", mobile && !inline && session.mobileTab === "explanation");
    acol.classList.toggle("acol--mobile-active", mobile && !inline && session.mobileTab === "explanation");
  }

  /**
   * Switch between the scroll-snap gallery and the single-question pager.
   * The gallery keeps one question per page and snaps between them; the
   * pager shows exactly one question and next/previous is the only way
   * through it.
   */
  function applyScrolling() {
    if (session.scrolling) {
      gallery.style.scrollSnapType = "y mandatory";
      gallery.querySelectorAll("[data-page]").forEach((page) => {
        page.style.display = "flex";
      });
      setupObserver();
      scrollToPage(session.current);
    } else {
      gallery.style.scrollSnapType = "none";
      gallery.querySelectorAll("[data-page]").forEach((page, index) => {
        page.style.display = index === session.current ? "flex" : "none";
      });
      observer?.disconnect();
    }
  }

  /* ── Behaviour ──────────────────────────────────────────────────────── */

  function setCurrent(index, { scroll = true } = {}) {
    session.current = Math.max(0, Math.min(total - 1, index));
    // Timing is per question — reset whenever the displayed question changes,
    // not only in the tutor branch of choose().
    session.questionStartedAt = Date.now();
    paintBar();
    paintNav();
    paintExplanation();
    paintTabs();
    if (scroll) {
      // Lock the observer for the duration of the programmatic scroll: the
      // page being left is still intersecting while the smooth scroll runs,
      // and the observer would otherwise snap `current` back to it.
      observerLock = true;
      scrollToPage(session.current);
      const unlock = () => {
        observerLock = false;
        gallery.removeEventListener("scrollend", unlock);
      };
      if ("onscrollend" in window) {
        gallery.addEventListener("scrollend", unlock, { once: true });
        setTimeout(unlock, 800);
      } else {
        setTimeout(unlock, 700);
      }
    }
  }

  function scrollToPage(index) {
    const page = gallery.querySelector(`[data-page="${index}"]`);
    if (!page) return;
    if (window.matchMedia("(max-width: 1023px)").matches && session.mobileTab === "explanation") {
      session.mobileTab = "question";
      paintTabs();
    }
    page.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function choose(index, choiceIndex) {
    if (session.revealed[index]) return;
    session.answers[index] = choiceIndex;
    const elapsed = Date.now() - session.questionStartedAt;
    session.questionTimes[index] = elapsed;

    const q = session.questions[index];
    const correct = choiceIndex === q.correct;

    if (session.mode === "tutor") {
      session.revealed[index] = true;
      recordAnswer({
        uid: session.packUid,
        qid: q.id,
        engine: session.engine,
        selected: choiceIndex,
        correct,
        flagged: session.flagged[index] === true,
        timeMs: elapsed,
        tags: q.tags,
        difficulty: q.difficulty,
      });
      haptic(correct ? "success" : "error");
    } else {
      haptic("light");
    }

    const page = gallery.querySelector(`[data-page="${index}"]`);
    if (page) page.innerHTML = questionPageHTML(index);
    paintNav();
    paintExplanation();
    paintTabs();

    // On mobile the explanation lives behind a tab — switch to it so the
    // feedback is actually seen.
    if (session.mode === "tutor" && window.matchMedia("(max-width: 1023px)").matches) {
      session.mobileTab = "explanation";
      paintTabs();
    }
    // Start the clock for whichever question is displayed next in every mode.
    session.questionStartedAt = Date.now();
  }

  function toggleFlag() {
    const index = session.current;
    const next = !(session.flagged[index] === true);
    session.flagged[index] = next;
    setFlag({ uid: session.packUid, qid: session.questions[index].id, engine: session.engine, flagged: next });
    haptic("selection");
    paintBar();
    paintNav();
  }

  function next() {
    if (session.current >= total - 1) {
      finish();
      return;
    }
    setCurrent(session.current + 1);
  }

  function prev() {
    if (session.current === 0) return;
    setCurrent(session.current - 1);
  }

  function finish() {
    if (session.finished) return;
    session.finished = true;
    session.completedAt = Date.now();

    // In timed mode nothing was revealed yet — reveal everything now and
    // record the progress that the session earned.
    if (session.mode === "timed") {
      session.questions.forEach((q, index) => {
        session.revealed[index] = true;
        const selected = session.answers[index];
        if (selected === undefined) return;
        recordAnswer({
          uid: session.packUid,
          qid: q.id,
          engine: session.engine,
          selected,
          correct: selected === q.correct,
          flagged: session.flagged[index] === true,
          timeMs: session.questionTimes[index],
          tags: q.tags,
          difficulty: q.difficulty,
        });
      });
    }

    clearInterval(tickHandle);
    onFinish(session);
  }

  function togglePause() {
    if (session.paused) {
      session.paused = false;
      if (session.pauseStartedAt) {
        const pausedFor = Date.now() - session.pauseStartedAt;
        session.pausedMs += pausedFor;
        // The tutor clock derives from pausedMs, but the timed deadline is a
        // fixed instant — shift it or a long pause eats the remaining time.
        if (session.mode === "timed" && session.deadline) session.deadline += pausedFor;
        if (session.questionStartedAt) session.questionStartedAt += pausedFor;
        session.pauseStartedAt = null;
      }
      el.querySelector('[data-role="pause-overlay"]').hidden = true;
      const btn = el.querySelector('[data-act="pause"]');
      btn.innerHTML = icon("pause", 14);
      btn.setAttribute("aria-label", "Pause");
      btn.title = "Pause";
    } else {
      session.paused = true;
      session.pauseStartedAt = Date.now();
      el.querySelector('[data-role="pause-overlay"]').hidden = false;
      const btn = el.querySelector('[data-act="pause"]');
      btn.innerHTML = icon("play", 14);
      btn.setAttribute("aria-label", "Resume");
      btn.title = "Resume";
    }
    haptic("selection");
  }

  /* ── Settings popover ───────────────────────────────────────────────── */

  let popover = null;

  function closePopover() {
    popover?.remove();
    popover = null;
    el.querySelector('[data-act="settings"]')?.setAttribute("aria-expanded", "false");
  }

  function openPopover() {
    if (popover) {
      closePopover();
      return;
    }
    popover = document.createElement("div");
    popover.className = "popover";
    popover.style.top = "3.25rem";
    popover.style.right = "0.5rem";
    popover.innerHTML = `
      <div class="popover__row">
        <span class="popover__label">Tutor mode</span>
        <div class="segmented" role="radiogroup" aria-label="Session mode">
          <button class="segmented__item" role="radio" data-set="mode" data-value="tutor" aria-checked="${session.mode === "tutor"}">Tutor</button>
          <button class="segmented__item" role="radio" data-set="mode" data-value="timed" aria-checked="${session.mode === "timed"}">Timed</button>
        </div>
      </div>
      <div class="popover__hint">Tutor reveals each answer immediately; Timed hides them until the end.</div>
      <div class="popover__row">
        <span class="popover__label">Question order</span>
        <div class="segmented" role="radiogroup" aria-label="Question order">
          <button class="segmented__item" role="radio" data-set="order" data-value="sequential" aria-checked="${session.order === "sequential"}">In order</button>
          <button class="segmented__item" role="radio" data-set="order" data-value="random" aria-checked="${session.order === "random"}">Random</button>
        </div>
      </div>
      <div class="popover__hint">Random shuffles the pack when the session starts.</div>
      <div class="popover__row">
        <span class="popover__label">Scrolling gallery</span>
        <button class="switch" role="switch" data-set="scrolling" aria-checked="${session.scrolling}" aria-label="Scrolling gallery"></button>
      </div>
      <div class="popover__hint">On = one question per page; Off = one question with next/previous.</div>
      <div class="popover__row">
        <span class="popover__label">Split explanation</span>
        <button class="switch" role="switch" data-set="explanationMode" aria-checked="${session.explanationMode === "split"}" aria-label="Split explanation"></button>
      </div>
      <div class="popover__row">
        <span class="popover__label">Text size</span>
        <div class="segmented" role="radiogroup" aria-label="Text size">
          <button class="segmented__item" role="radio" data-set="fontSize" data-value="15" aria-checked="${session.fontSize === 15}">S</button>
          <button class="segmented__item" role="radio" data-set="fontSize" data-value="17" aria-checked="${session.fontSize === 17}">M</button>
          <button class="segmented__item" role="radio" data-set="fontSize" data-value="20" aria-checked="${session.fontSize === 20}">L</button>
        </div>
      </div>`;
    el.appendChild(popover);
    el.querySelector('[data-act="settings"]')?.setAttribute("aria-expanded", "true");

    popover.addEventListener("click", (event) => {
      const target = event.target.closest("[data-set]");
      if (!target) return;
      const key = target.dataset.set;
      const value = target.dataset.value;
      if (key === "scrolling" || key === "explanationMode") {
        const isSwitch = key === "scrolling";
        session[key] = isSwitch ? !session[key] : session[key] === "split" ? "inline" : "split";
        target.setAttribute("aria-checked", String(isSwitch ? session[key] : session[key] === "split"));
        if (isSwitch) {
          applyScrolling();
        } else {
          paintSplit();
          paintPages();
          paintExplanation();
          paintTabs();
        }
      } else if (key === "fontSize") {
        session.fontSize = Number(value);
        popover.querySelectorAll('[data-set="fontSize"]').forEach((b) => {
          b.setAttribute("aria-checked", String(b.dataset.value === value));
        });
        paintPages();
        paintExplanation();
      } else if (key === "mode") {
        session.mode = value;
        popover.querySelectorAll('[data-set="mode"]').forEach((b) => {
          b.setAttribute("aria-checked", String(b.dataset.value === value));
        });
        paintBar();
        paintExplanation();
      } else if (key === "order") {
        session.order = value;
        popover.querySelectorAll('[data-set="order"]').forEach((b) => {
          b.setAttribute("aria-checked", String(b.dataset.value === value));
        });
      }
      saveSettings({
        mode: session.mode,
        order: session.order,
        scrolling: session.scrolling,
        explanationMode: session.explanationMode,
        fontSize: session.fontSize,
        splitRatio: session.splitRatio,
      });
    });
  }

  /* ── Events ─────────────────────────────────────────────────────────── */

  el.addEventListener("click", (event) => {
    const target = event.target.closest("[data-act]");
    if (!target) return;
    const act = target.dataset.act;

    switch (act) {
      case "exit":
        closePopover();
        onExit(session);
        break;
      case "choose":
        choose(Number(target.dataset.index), Number(target.dataset.choice));
        break;
      case "next":
        next();
        break;
      case "prev":
        prev();
        break;
      case "jump":
        setCurrent(Number(target.dataset.index));
        break;
      case "flag":
        toggleFlag();
        break;
      case "pause":
        togglePause();
        break;
      case "resume":
        togglePause();
        break;
      case "settings":
        openPopover();
        break;
      case "tab-question":
        session.mobileTab = "question";
        paintTabs();
        break;
      case "tab-explanation":
        if (session.revealed[session.current] === true) {
          session.mobileTab = "explanation";
          paintTabs();
        }
        break;
      default:
        break;
    }
  });

  // Long-press / right-click a choice to strike it through (as in the host app).
  el.addEventListener("contextmenu", (event) => {
    const option = event.target.closest('[data-act="choose"]');
    if (!option) return;
    event.preventDefault();
    option.classList.toggle("option--struck");
  });

  // Divider drag
  let dragging = false;
  divider.addEventListener("pointerdown", (event) => {
    dragging = true;
    divider.setPointerCapture(event.pointerId);
    divider.classList.add("divider--active");
  });
  divider.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const rect = split.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / rect.width;
    session.splitRatio = Math.min(PROX_MAX_RATIO, Math.max(PROX_MIN_RATIO, ratio));
    paintSplit();
  });
  const endDrag = (event) => {
    if (!dragging) return;
    dragging = false;
    divider.classList.remove("divider--active");
    try {
      divider.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    saveSettings({ splitRatio: session.splitRatio });
  };
  divider.addEventListener("pointerup", endDrag);
  divider.addEventListener("pointercancel", endDrag);
  divider.addEventListener("dblclick", () => {
    session.splitRatio = 0.55;
    paintSplit();
  });
  divider.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") {
      session.splitRatio = Math.max(PROX_MIN_RATIO, session.splitRatio - 0.02);
      paintSplit();
    } else if (event.key === "ArrowRight") {
      session.splitRatio = Math.min(PROX_MAX_RATIO, session.splitRatio + 0.02);
      paintSplit();
    } else if (event.key === "Home") {
      session.splitRatio = 0.55;
      paintSplit();
    }
  });

  // Gallery scroll → current question
  let observer = null;
  let observerLock = false;
  const setupObserver = () => {
    observer?.disconnect();
    if (!session.scrolling) return;
    observer = new IntersectionObserver(
      (entries) => {
        if (observerLock) return;
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!visible) return;
        const index = Number(visible.target.dataset.page);
        if (index === session.current) return;
        session.current = index;
        paintBar();
        paintNav();
        paintExplanation();
        paintTabs();
      },
      { root: gallery, threshold: [0.55] },
    );
    gallery.querySelectorAll("[data-page]").forEach((page) => observer.observe(page));
  };

  // Keyboard shortcuts
  const onKeyDown = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = event.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;

    if (event.key === "Escape") {
      closePopover();
      return;
    }
    if (event.key === "ArrowRight" || event.key === "Enter") {
      if (event.key === "Enter" && event.target.closest("button")) return;
      event.preventDefault();
      next();
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      prev();
      return;
    }
    if (event.key.toLowerCase() === "f") {
      event.preventDefault();
      toggleFlag();
      return;
    }
    if (/^[1-9]$/.test(event.key)) {
      const choice = Number(event.key) - 1;
      if (session.questions[session.current]?.choices?.[choice] !== undefined) {
        event.preventDefault();
        choose(session.current, choice);
      }
      return;
    }
    const letter = event.key.toUpperCase();
    const q = session.questions[session.current];
    if (q?.choices?.length) {
      const idx = "ABCDEFGHIJ".indexOf(letter);
      if (idx >= 0 && idx < q.choices.length) {
        event.preventDefault();
        choose(session.current, idx);
      }
    }
  };
  document.addEventListener("keydown", onKeyDown);

  /* ── Timer ──────────────────────────────────────────────────────────── */

  function tick() {
    if (session.paused) return;
    const now = Date.now();
    if (session.mode === "timed" && session.deadline) {
      const remaining = Math.max(0, Math.round((session.deadline - now) / 1000));
      timerValue.textContent = formatTime(remaining);
      if (remaining <= 300) timerEl.classList.add("timer--danger");
      if (remaining <= 0) {
        haptic("warning");
        finish();
      }
    } else {
      const elapsed = Math.max(0, Math.round((now - session.startedAt - session.pausedMs) / 1000));
      timerValue.textContent = formatTime(elapsed);
    }
  }

  const tickHandle = setInterval(tick, 1000);

  /* ── Mount ──────────────────────────────────────────────────────────── */

  paintPages();
  paintNav();
  paintBar();
  paintSplit();
  paintExplanation();
  paintTabs();
  applyScrolling();

  const onResize = () => {
    paintTabs();
  };
  window.addEventListener("resize", onResize);

  return {
    el,
    session,
    destroy() {
      clearInterval(tickHandle);
      observer?.disconnect();
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
      closePopover();
    },
  };
}
