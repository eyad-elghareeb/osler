/**
 * Did the page paint yet, and waiting until it has.
 *
 * The sweep used to sleep a fixed 900ms after `domcontentloaded` and then
 * photograph whatever was on screen. On a loaded runner that sleep expires
 * while the route chunk is still resolving, so the shot is the loading
 * boundary - a spinner, a skeleton, or nothing - and the sweep reports the
 * route "unpainted" for a screen that paints a second later. That is the
 * check measuring its own timing, the same shape as counting dialog choices
 * before they mount: /cram, /admin/review, /admin/exams and guest /login all
 * came back under the ink floor on a loaded local run while painting fine
 * given time.
 *
 * So the wait is for paint itself, not for a duration: poll what the page
 * has painted until it carries real content, no loading placeholder is
 * still up, and two consecutive reads agree - then photograph. The bounds
 * matter as much as the polling:
 *
 *   - A minimum settle (the old 900ms) is kept, because DOM text present is
 *     not pixels presented: entrance animations run up to 0.3s and a shot
 *     taken mid-fade measures the fade, not the screen.
 *   - A hard cap (15s) after which the caller photographs anyway and the
 *     ink verdict judges the shot exactly as before. A page that never
 *     paints still fails the sweep; it just fails after being given the
 *     chance a slow machine needed, and the manifest records that the wait
 *     never settled so the next reader can tell "blank" from "slow".
 *   - Nothing here lowers the ink floor or widens what counts as painted.
 *     `paintReady` only decides when to take the photograph; the pixels
 *     still decide the verdict.
 */

/**
 * Main-content text a route must carry before the block scan's silence is
 * forgiven. /nbme paints 946 chars in markup the block scan cannot read, so
 * blocks alone would wait out the cap on a painted page; the thinnest real
 * route measured in CI carries ~250 chars. 120 sits below every real screen
 * and above a brand mark plus a spinner label. It is a wait criterion, not
 * a verdict - the ink floor remains the judge.
 */
export const PAINT_TEXT_FLOOR = 120;

const EMPTY_PAINT = { chars: 0, mainChars: 0, blocks: 0, blockText: [], loading: 0, title: "" };

/**
 * What the page painted: text length, each block's own opening words, and
 * whether a loading placeholder is still standing in for the content.
 *
 * The first version also asked `document.elementFromPoint` whether a block
 * was hit-testable, which an opacity-0 block answers yes to - the same check
 * that passed on a blank panel in the Cloudflare flow. Presence of words is
 * the honest measure; whether anything is visible is answered by the pixels.
 *
 * `mainChars` is scoped to <main> when there is one, because the shell's
 * nav is hundreds of chars that paint even while the route under it is
 * still a spinner - body text alone would call that painted. `loading`
 * counts the app's own placeholders (`.osler-loading` spinners and
 * `[data-slot="skeleton"]` shimmer blocks) inside that same scope, so a
 * skeleton that mimics the hub cannot pass for the hub.
 */
export async function painted(page) {
  return page
    .evaluate(() => {
      const collapse = (value) => (value || "").replace(/\s+/g, " ").trim();
      const text = collapse(document.body.innerText);
      const main = document.querySelector("main");
      const scope = main || document.body;
      const seen = [];
      for (const el of document.querySelectorAll("main section, main [data-section], main > div > div")) {
        if (el.closest('[aria-hidden="true"]')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;
        const words = collapse(el.innerText).slice(0, 40);
        if (words) seen.push(words);
      }
      let loading = 0;
      for (const el of scope.querySelectorAll('.osler-loading, [data-slot="skeleton"]')) {
        if (el.closest('[aria-hidden="true"]')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) continue;
        const style = getComputedStyle(el);
        if (style.visibility === "hidden" || style.display === "none") continue;
        loading += 1;
      }
      return {
        chars: text.length,
        mainChars: collapse(scope.innerText).length,
        blocks: seen.length,
        // What was counted, so a blank page and a painted page cannot produce
        // the same number by coincidence.
        blockText: seen.slice(0, 12),
        loading,
        title: document.title || "",
      };
    })
    .catch(() => ({ ...EMPTY_PAINT }));
}

/**
 * Is this read a painted screen worth photographing?
 *
 * Real content (a block the scan can read, or main text past the floor -
 * the /nbme shape) and no placeholder still standing in for it. A shell
 * around a spinner fails on both counts: the spinner is counted, and the
 * shell's words are outside <main> so they do not lift `mainChars`.
 */
export function paintReady(paint) {
  if (!paint || paint.loading > 0) return false;
  return paint.blocks > 0 || paint.mainChars >= PAINT_TEXT_FLOOR;
}

function samePaint(a, b) {
  return (
    a.blocks === b.blocks &&
    a.chars === b.chars &&
    a.mainChars === b.mainChars &&
    a.loading === b.loading
  );
}

/**
 * Poll `painted` until the screen is ready and stable, or the cap passes.
 *
 * Stability is two consecutive identical reads: a list still streaming in
 * changes the char count between polls and keeps the wait going, while a
 * live clock ticking a digit keeps the same length and does not. A page
 * whose text genuinely never settles (a counter growing every poll) waits
 * out the cap and is photographed anyway - `settled: false` in the result
 * and the manifest, never a thrown error, because the sweep's job is to
 * photograph and report, and the ink verdict still applies to the shot.
 *
 * `read`, `sleep` and `now` are injectable so the timing contract - settle
 * floor honoured, cap honoured, slow paint waited for, blank paint not
 * waited on forever - is tested without a browser.
 *
 * The reads are scheduled, not just spaced. Spacing alone (read, sleep the
 * interval, read again) put the first possible verdict one interval past
 * the settle floor - 900ms of settle became a 1000ms wait on every fast
 * route, six `painted` evaluations deep - and the sweep pays that per shot,
 * 126 times. So the first read is taken one interval before the floor and
 * the second on it: a fast route still proves two identical reads a full
 * interval apart and still waits the whole settle, it just stops paying
 * the overshoot and the four evaluations inside the floor that could not
 * change the verdict. A slow route is then polled every interval as
 * before, with the cap itself as the last read time.
 */
export async function waitForPaint(
  page,
  {
    timeout = 15_000,
    settleMs = 900,
    intervalMs = 200,
    read = painted,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
  } = {},
) {
  const cap = Math.max(0, timeout);
  const settle = Math.max(0, settleMs);
  const interval = Math.max(1, intervalMs);
  const started = now();
  let previous = null;
  let paint = { ...EMPTY_PAINT };
  let polls = 0;
  // First read one interval before the settle floor (or at the cap, when
  // the cap is sooner), so the floor itself is a read time.
  let readAt = Math.min(cap, Math.max(0, settle - interval));
  for (;;) {
    const beforeMs = now() - started;
    if (readAt > beforeMs) await sleep(readAt - beforeMs);
    paint = await read(page).catch(() => ({ ...EMPTY_PAINT }));
    polls += 1;
    const waitedMs = now() - started;
    if (
      paintReady(paint) &&
      waitedMs >= settle &&
      previous &&
      samePaint(previous, paint)
    ) {
      return { paint, waitedMs, settled: true, polls };
    }
    if (waitedMs >= cap) {
      return { paint, waitedMs, settled: false, polls };
    }
    previous = paint;
    readAt = Math.min(cap, waitedMs < settle ? settle : waitedMs + interval);
  }
}

/**
 * Let the browser present a frame of what the DOM already holds.
 *
 * Two animation frames: the first callback runs before the next paint, the
 * second after it, so resolving there means the settled DOM has actually
 * been presented once. Raced against a timeout because a throttled page
 * may not run animation frames at all, and a photograph must not hang on
 * one - the screenshot that follows is the evidence either way.
 */
export async function nextFrame(page, timeout = 1_000) {
  await Promise.race([
    page
      .evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          }),
      )
      .catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve(false), timeout)),
  ]);
}
