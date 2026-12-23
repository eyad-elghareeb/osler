/**
 * Motion behind a modal.
 *
 * The pause-under-modal primitive stops CSS and framer animations inside
 * `#main` while a modal is open and plays them again on close. Its
 * author has no page in their sandbox that animates behind a modal - the
 * animation-bearing surfaces are content-pack gated - so this flow is the only
 * place it can be observed.
 *
 * The hard part is not "is it paused", it is "did it resume where it was".
 * A restarted animation has the same name, the same count and the same state;
 * only its `currentTime` tells you it went back to zero. So every sample
 * carries the time, and the judge in `lib/motion.mjs` fails on a restart.
 *
 * The flow refuses to run on a still page. If nothing is moving at rest there
 * is nothing to pause, and a flow that measured that would report green for
 * having observed nothing - which is the failure this suite keeps finding.
 */
import { BASE } from "../lib/harness.mjs";
import { assertPaused, assertResumed } from "../lib/motion.mjs";
import { seedContent } from "../lib/fixtures.mjs";

/**
 * Surfaces that animate at rest, in the order they are tried.
 *
 * /profile is in the list because its achievement icons run a framer loop
 * (`repeat: Infinity` in profile.tsx:1269) once one is unlocked, and the
 * content fixture seeds an attempt. It is the only candidate that animates
 * persistently rather than during a load, which is what "at rest" needs.
 */
const SURFACES = ["/qbank", "/library", "/", "/profile"];

/**
 * Every animation under the shell's `#main`, with a stable id so the same
 * animation can be recognised after the modal closes. The WeakMap lives on
 * `window`, so the ids survive between evaluations on one page load.
 *
 * `#main` and not `.osler-page`: the pause was moved to `#main` precisely so it
 * would reach a route's Suspense fallback, which renders ABOVE the route root
 * and therefore OUTSIDE `.osler-page`. This sampler used to keep only what was
 * inside `.osler-page`, so it discarded the position the fix added before
 * asserting anything - it went green while a fallback shimmer swept behind a
 * dialog, which is the defect the fix repaired. `outsidePage` is that position,
 * named, so a flow can require it and so a run with none of them says so
 * instead of reading as coverage.
 */
async function sampleAnimations(page) {
  return page.evaluate(() => {
    if (!window.__e2eAnim) window.__e2eAnim = { ids: new WeakMap(), next: 1 };
    const store = window.__e2eAnim;
    const main = document.getElementById("main") || document.querySelector("main") || document.body;
    const inMain = (a) => {
      const target = a.effect && a.effect.target;
      return Boolean(target && target.closest && (main === document.body ? true : main.contains(target)));
    };
    const inPage = (a) => {
      const target = a.effect && a.effect.target;
      // #main is the pause primitive's own scope (globals.css and
      // use-covered-motion-pause.ts): a route's loading skeleton is a
      // Suspense fallback that renders above the route root, outside
      // .osler-page, so sampling .osler-page missed the one animation the
      // held library manifest exists to keep on screen.
      const main = document.getElementById("main");
      return Boolean(target && main && main.contains(target));
    };
    const describe = (a) => {
      if (!store.ids.has(a)) store.ids.set(a, store.next++);
      // Whether it can finish on its own. A finite entrance animation that is
      // running at the rest sample and gone by the dialog sample has not been
      // un-paused or replaced - it ended, on schedule. The empty-state icon
      // on /library is exactly that (550ms, sampled at 462ms, absent 600ms
      // later), and requiring it to persist made this flow fail for a
      // finished animation while saying nothing about the pause. Only an
      // infinite animation - the skeleton shimmer this flow exists for - can
      // be required to still be there, paused, and to resume.
      const timing = a.effect && a.effect.getTiming ? a.effect.getTiming() : null;
      return {
        id: store.ids.get(a),
        name: a.animationName || (a.constructor && a.constructor.name) || "animation",
        state: a.playState,
        time: Math.round(Number(a.currentTime) || 0),
        infinite: Boolean(timing && timing.iterations === Infinity),
      };
    };
    const all = document.getAnimations();
    return {
      inside: all.filter(inMain).map(describe),
      outsidePage: all.filter((a) => inMain(a) && !inPage(a)).map(describe),
      runningInDocument: all.filter((a) => a.playState === "running").length,
    };
  });
}

export const motionSpec = {
  name: "motion",
  role: "student",
  flows: [
    {
      name: "animations behind a modal pause and resume without restarting",
      // No route is claimed: this flow is about the page container's
      // behaviour, not about a screen being covered.
      covers: [],
      // Hold the qbank manifest open so its skeletons stay on screen.
      // The only animation that runs at rest anywhere in this app is
      // `.osler-skeleton` (osler-shimmer, 1.6s, infinite, globals.css:505) and
      // it exists only while content is loading - on an instant stub it flashes
      // for a frame and the flow measures a still page. A held response is a
      // real loading state, not a simulator: the app is doing exactly what it
      // does on a slow network, and the shimmer is exactly what a student sees.
      // Qbank, not library: measured, the library renders its empty state
      // while its manifest is held (0 skeletons, only finite entrance
      // animations), while the qbank hub holds 42 shimmering skeletons for
      // as long as the manifest is held.
      overrides: {
        "/content-manifests/qbank/manifest.json": async (route, url, world) => {
          // 25s expired under local-prod concurrency (4 flows): the empty
          // manifest landed mid-measurement, the skeletons unmounted, and
          // assertResumed reported the shimmer "replaced". Hold well past
          // any load the flow itself tolerates (its gotos allow 120s).
          await new Promise((resolve) => setTimeout(resolve, 180_000));
          return route.fulfill({ status: 200, json: { items: [] } });
        },
      },
      async run({ page }) {
        // The content fixture gives the hub real packs, which is what makes
        // its skeletons and shimmer run at all.
        await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await seedContent(page);

        let surface = null;
        let rest = null;
        for (const candidate of SURFACES) {
          await page.goto(`${BASE}${candidate}${candidate.endsWith("/") ? "" : "/"}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
          // Poll, do not sample once at 1.5s: under load the held manifest's
          // skeletons can paint after that sample, and the flow then called
          // a loading page still. The deadline is what says it never will.
          const deadline = Date.now() + 20_000;
          while (Date.now() < deadline) {
            const sample = await sampleAnimations(page);
            const running = sample.inside.filter((a) => a.state === "running" && a.infinite);
            if (running.length) {
              // Persistent, not merely present: an entrance animation is
              // running at the first sample and finished - replaced, in the
              // judge's terms - by the time the modal closes, through no
              // fault of the pause. Only animations still running a beat
              // later are the at-rest motion this flow can judge.
              await page.waitForTimeout(1_200);
              const again = await sampleAnimations(page);
              const stillRunning = new Set(again.inside.filter((a) => a.state === "running" && a.infinite).map((a) => a.id));
              const persistent = running.filter((a) => stillRunning.has(a.id));
              if (persistent.length) {
                surface = candidate;
                rest = { ...again, inside: again.inside.filter((a) => persistent.some((p) => p.id === a.id)) };
                break;
              }
            }
            await page.waitForTimeout(500);
          }
          if (surface) break;
        }
        if (!surface) {
          const classes = await page.evaluate(() => ({
            skeletons: document.querySelectorAll(".osler-skeleton").length,
            animations: document.getAnimations().length,
          }));
          // UNVERIFIED, not FAIL. The app is idle and a still page has nothing
          // to pause, so a red here would be a false red - and a green would be
          // worse. The reason travels with the status.
          const idle = new Error(
            `nothing was moving at rest on ${SURFACES.join(", ")} even with the qbank manifest held open, so the pause cannot be observed. ` +
              `On the last surface: ${classes.skeletons} .osler-skeleton element(s), ${classes.animations} animation(s) in the document. ` +
              `This flow needs a surface that animates while idle; until one exists it measures nothing and says so.`,
          );
          idle.unverified = true;
          throw idle;
        }
        const restRunning = rest.inside.filter((a) => a.state === "running" && a.infinite);
        if (!restRunning.length) throw new Error(`no infinite animation was running inside #main on ${surface} at rest`);

        // A scroll position to lose: the modal must not move the page under it.
        await page.evaluate(() => window.scrollBy(0, 240));
        await page.waitForTimeout(300);
        const scrollBefore = await page.evaluate(() => Math.round(window.scrollY));

        // A modal that exists on every surface: the shortcut cheatsheet
        // (`?`), a real Dialog. The shell's global search is a Popover on
        // desktop, and the pause primitive is scoped to dialog overlays -
        // measured, the shimmer kept running behind the search popover,
        // which is the popover not being a modal, not the pause failing.
        await page.keyboard.press("?");
        const dialog = page.locator('[role="dialog"], [role="alertdialog"]').first();
        await dialog.waitFor({ timeout: 20_000 });
        // Sample until the judge can tell a pause from a stalled page: it
        // needs a witness animation running outside #main, and the only
        // reliable one is the dialog's own entrance - finished by 600ms,
        // after which the sync pulse comes and goes. A sample with motion
        // still running inside #main is judged immediately (that is the
        // defect); a sample with nothing running anywhere is retried while
        // the entrance may still be going.
        let during = await sampleAnimations(page);
        const witnessDeadline = Date.now() + 3_000;
        while (
          !during.inside.some((a) => a.state === "running") &&
          !during.runningInDocument &&
          Date.now() < witnessDeadline
        ) {
          await page.waitForTimeout(100);
          during = await sampleAnimations(page);
        }
        const checkedWhileOpen = assertPaused(during.inside, during.runningInDocument, `on ${surface} with the cheatsheet dialog open`);

        // The position the pause was moved for: inside #main, outside
        // .osler-page. Asserted whenever it exists at rest, and COUNTED so a run
        // where none existed cannot read as if it had been checked.
        const fallbackAtRest = rest.outsidePage.filter((a) => a.state === "running" && a.infinite);
        let fallbackChecked = 0;
        if (fallbackAtRest.length > 0) {
          const still = new Set(during.outsidePage.map((a) => a.id));
          const running = during.outsidePage.filter((a) => a.state === "running");
          if (running.length > 0) {
            throw new Error(
              `${running.length} animation(s) inside #main but outside .osler-page kept running with the dialog open on ${surface} - ` +
                `that is the route fallback the pause was moved to cover, sweeping behind a modal`,
            );
          }
          for (const a of fallbackAtRest) {
            if (!still.has(a.id)) {
              throw new Error(`an animation outside .osler-page (${a.name}) disappeared while the dialog was open on ${surface}, so its pause could not be observed`);
            }
          }
          fallbackChecked = fallbackAtRest.length;
        }

        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden", timeout: 20_000 }).catch(() => {});
        await page.waitForTimeout(900);

        const after = await sampleAnimations(page);
        const resumed = assertResumed(rest.inside.filter((a) => a.infinite), after.inside, `on ${surface} after the dialog closed`);

        const scrollAfter = await page.evaluate(() => Math.round(window.scrollY));
        if (Math.abs(scrollAfter - scrollBefore) > 2) {
          throw new Error(`the page moved from ${scrollBefore} to ${scrollAfter} while a modal was opened and closed`);
        }
        const fallbackNote = fallbackChecked > 0
          ? `${fallbackChecked} outside-.osler-page animation(s) paused too`
          : "no infinite animation existed outside .osler-page at rest, so that position was not checked this run";
        return `${surface}: ${restRunning.length} infinite running at rest, ${checkedWhileOpen} sampled inside #main paused under the modal, ${fallbackNote}, ${resumed} resumed without restarting, scroll ${scrollBefore} kept`;
      },
    },
  ],
};
