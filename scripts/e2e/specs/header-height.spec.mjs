/**
 * One bar height for the two bars a student reads as the same bar.
 *
 * The UrWorld session bar is 52px and the library reader's bar is 48px,
 * so the app's own chrome changes height as the student moves between the
 * question bank and an article. He approved shrinking the headers ("صغرهم
 * كلهم") and the bars are unified on 48.
 *
 * The assertion is the unification, not a constant in two places: both bars
 * are measured on their real screens, and they have to be equal and 48. Before
 * the change this fails with both numbers in the message, which is also the
 * proof that it can fail.
 *
 * The UrWorld bar is reached the way a student reaches it - the saved quiz
 * setting `interfaceMode: "urworld"` in the app's own settings store - rather
 * than by a lookalike harness screen. A bar this flow cannot vouch for would
 * be a picture of the wrong bar.
 *
 * Frames are written into /tmp/e2e-ui-shots, which the UI job uploads: the
 * runner only keeps screenshots for a FAILING flow, so a passing flow has to
 * put its own pixels where the artifact will find them.
 */
import { BASE } from "../lib/harness.mjs";

const PACK = "quiz-ui-fixture";
const ARTICLE = "cardiology/ischemic-syndrome/acute-coronary-syndrome.md";
const BAR = 48;

async function frame(page, name) {
  const path = `/tmp/e2e-ui-shots/${name}.png`;
  await page.screenshot({ path }).catch(() => {});
  return path;
}

/** The saved interface preference, set the way the app stores it. */
async function useUrWorldInterface(page) {
  await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  // The app creates its database when it first touches storage, which is after
  // first paint - not before. Writing once, immediately, found no database at
  // all ("stores on this database: (none)") and the flow then waited 45s for a
  // bar that could never mount. So: retry until the store is there, and return
  // what actually happened.
  return page.evaluate(async () => {
    const open = () =>
      new Promise((resolve) => {
        const req = indexedDB.open("osler-db-v1");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      });
    let last = { ok: false, why: "never attempted" };
    for (let attempt = 0; attempt < 40; attempt++) {
      const db = await open();
      if (!db) {
        last = { ok: false, why: "could not open osler-db-v1" };
      } else if (!db.objectStoreNames.contains("settings")) {
        const stores = [...db.objectStoreNames];
        db.close();
        // Opening a name that does not exist creates an empty database, which
        // the app would then have to migrate. Take it back out.
        if (stores.length === 0) indexedDB.deleteDatabase("osler-db-v1");
        last = { ok: false, why: `no settings store yet (stores: ${stores.join(", ") || "none"})`, attempt };
      } else {
        const wrote = await new Promise((resolve) => {
          const tx = db.transaction("settings", "readwrite");
          tx.objectStore("settings").put({ key: "quiz-settings-v1", value: { interfaceMode: "urworld" } });
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        });
        const read = await new Promise((resolve) => {
          const req = db.transaction("settings").objectStore("settings").get("quiz-settings-v1");
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => resolve(null);
        });
        db.close();
        const ok = wrote && read?.value?.interfaceMode === "urworld";
        if (ok) return { ok: true, wrote, read, attempt };
        last = { ok: false, why: "the write did not read back", wrote, read, attempt };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return last;
  });
}

async function startUrWorldSession(page) {
  const seeded = await useUrWorldInterface(page);
  await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  const start = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
  await start.waitFor({ timeout: 90_000 });
  await start.click();
  const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
  if (await confirm.count()) await confirm.click().catch(() => {});
  // Reachability is asserted, not waited for: a session that mounted the
  // standard runner instead of the UrWorld one is a fact about this flow, and it
  // has to read as that rather than as a timeout with no subject.
  const bar = page.locator(".urworld-experience .rt-top").first();
  const mounted = await bar.waitFor({ state: "visible", timeout: 45_000 }).then(() => true).catch(() => false);
  if (!mounted) {
    const seen = await page.evaluate(() => ({
      urworld: document.querySelectorAll(".urworld-experience").length,
      skin: (() => {
        try {
          return localStorage.getItem("quiz-settings-v1");
        } catch {
          return null;
        }
      })(),
      buttons: [...document.querySelectorAll("button")].map((b) => (b.textContent || "").trim()).filter(Boolean).slice(0, 12),
    }));
    throw new Error(
      `the UrWorld session bar never mounted: ${seen.urworld} .urworld-experience root(s) on screen. The interface preference seed returned ${JSON.stringify(
        seeded,
      )}. Buttons on screen: ${seen.buttons.join(" | ")}`,
    );
  }
  return bar;
}

/**
 * The article header must not absorb the status-bar inset a second time.
 *
 * On an inset tablet (iPad PWA) the app-shell header already grows by
 * `--osler-top-inset`; the article breadcrumb bar below it folding the
 * inset in again left a dead notch-sized strip above the breadcrumb
 * (Eyad's screenshot). Desktop Chrome reports a 0 inset, so the flow
 * simulates one by overriding the var — nothing in JS writes it, and the
 * inline override wins over the :root rule — and proves the simulation
 * took before measuring, so a 0-inset run cannot pass as this check.
 */
async function measureArticleInset(page, { mobile }) {
  await page.goto(`${BASE}/library/?article=${encodeURIComponent(ARTICLE)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.getByRole("heading", { name: /Acute Coronary/i }).first().waitFor({ timeout: 60_000 });
  const out = {};
  for (const inset of [47, 0]) {
    await page.evaluate((px) => document.documentElement.style.setProperty("--osler-top-inset", `${px}px`), inset);
    await page.waitForTimeout(400);
    out[inset] = await page.evaluate((isMobile) => {
      const applied = getComputedStyle(document.documentElement).getPropertyValue("--osler-top-inset").trim();
      const shell = document.querySelector("header.osler-vt-header");
      const anchor = isMobile
        ? document.querySelector('button[aria-label="Back to library"]') ||
          document.querySelector('button[aria-label="العودة إلى المكتبة"]')
        : document.querySelector('[data-walkthrough="library-bookmark"]');
      const header = anchor?.closest("header");
      const rect = (el) => (el ? { top: Math.round(el.getBoundingClientRect().top), h: Math.round(el.getBoundingClientRect().height) } : null);
      return {
        applied,
        shell: rect(shell),
        shellVisible: shell ? getComputedStyle(shell).display !== "none" : false,
        mainPadTop: Math.round(parseFloat(getComputedStyle(document.querySelector("main#main")).paddingTop)),
        header: rect(header),
        headerPadTop: header ? Math.round(parseFloat(getComputedStyle(header).paddingTop)) : null,
      };
    }, mobile);
    out[inset].shot = await frame(page, `header-article-inset-${mobile ? 390 : 1180}-${inset}`);
    if (out[inset].applied !== `${inset}px`) {
      throw new Error(`inset simulation did not take: --osler-top-inset reads "${out[inset].applied}", not ${inset}px`);
    }
    if (!out[inset].header) throw new Error(`no article header found at inset ${inset}px`);
  }
  return out;
}

export const headerHeightSpec = {
  name: "header height",
  role: "student",
  flows: [
    {
      name: "the UrWorld session bar and the library reader bar are the same height",
      covers: ["/qbank", "/library"],
      role: "student",
      async run({ page }) {
        // The library reader is measured FIRST, before any session exists: a
        // session started in this flow makes the app offer "Resume Session"
        // over the library, which covered the reader's own bar on the first
        // attempt and left the flow looking for a button behind a dialog.
        await page.goto(`${BASE}/library/?article=${encodeURIComponent(ARTICLE)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.getByRole("heading", { name: /Acute Coronary/i }).first().waitFor({ timeout: 60_000 });
        // The heading also matches the library list, so wait for the
        // reader's own bookmark control: only the open article has it.
        await page.locator('[data-walkthrough="library-bookmark"]:visible').first().waitFor({ timeout: 60_000 });
        const reader = {};
        for (const width of [1280, 820]) {
          await page.setViewportSize({ width, height: width === 820 ? 1180 : 900 });
          await page.waitForTimeout(400);
          // The reader's own header - the one with the back arrow - is a
          // phone/tablet affordance. At 1280 the reader sits under the app's
          // own title bar and there is no back arrow at all (measured, not
          // assumed: the run that tried to find it printed every header on the
          // screen). So the bar is measured where it exists, and at 1280 the
          // bar the reader actually shows is measured instead and named as
          // that - never a picture of a different bar passed off as this one.
          const m = await page.evaluate(() => {
            const back =
              document.querySelector('button[aria-label="Back to library"]') ||
              document.querySelector('button[aria-label="العودة إلى المكتبة"]');
            if (back) {
              const header = back.closest("header");
              const svg = back.querySelector("svg");
              return {
                kind: "reader header",
                h: header ? Math.round(header.getBoundingClientRect().height) : null,
                icon: svg ? Math.round(svg.getBoundingClientRect().width) : null,
              };
            }
            // The reader bar itself, anchored by its bookmark control.
            // (The app title bar used to be measured here via
            // .osler-titlebar-safe-x, but that class moved to the inner
            // row of the shell header, so no <header> carries it.)
            const bookmark = document.querySelector('[data-walkthrough="library-bookmark"]');
            const bar = bookmark?.closest("header");
            return {
              kind: bar ? "reader header (bookmark anchor, no back arrow at this width)" : "no bar found",
              h: bar ? Math.round(bar.getBoundingClientRect().height) : null,
              icon: null,
            };
          });
          if (m.h === null) throw new Error(`the reader shows no bar at ${width}px (${m.kind})`);
          reader[width] = { ...m, shot: await frame(page, `header-library-${width}`) };
        }

        // Then the UrWorld session bar, which needs a session to exist.
        const bar = await startUrWorldSession(page);
        const urworld = {};
        for (const width of [1280, 820]) {
          await page.setViewportSize({ width, height: width === 820 ? 1180 : 900 });
          await page.waitForTimeout(400);
          const h = await bar.evaluate((el) => Math.round(el.getBoundingClientRect().height));
          urworld[width] = { h, shot: await frame(page, `header-urworld-${width}`) };
        }

        const wrong = [];
        for (const width of [1280, 820]) {
          if (Math.abs(urworld[width].h - BAR) > 1) wrong.push(`the UrWorld session bar is ${urworld[width].h}px at ${width}px wide, not ${BAR}`);
          if (Math.abs(reader[width].h - BAR) > 1) wrong.push(`the library reader bar is ${reader[width].h}px at ${width}px wide, not ${BAR}`);
          if (Math.abs(urworld[width].h - reader[width].h) > 1) {
            wrong.push(`the two bars differ at ${width}px wide: UrWorld ${urworld[width].h}px, library ${reader[width].h}px - the same chrome cannot change height between a question and an article`);
          }
          if (reader[width].icon !== null && reader[width].icon !== 16) {
            wrong.push(`the reader's back arrow is ${reader[width].icon}px at ${width}px wide, not 16 - the bar shrinks and the icon has to shrink with it`);
          }
        }
        if (wrong.length) throw new Error(wrong.join("; "));

        return `UrWorld ${urworld[1280].h}px at 1280 and ${urworld[820].h}px at 820; library ${reader[1280].h}px at 1280 (${reader[1280].kind}) and ${reader[820].h}px at 820 (${reader[820].kind}, back arrow ${reader[820].icon}px) (${urworld[1280].shot}, ${urworld[820].shot}, ${reader[1280].shot}, ${reader[820].shot})`;
      },
    },
    {
      name: "article header inset is owned once on iPad",
      covers: ["/library"],
      role: "student",
      viewport: { width: 1180, height: 820 },
      async run({ page }) {
        const m = await measureArticleInset(page, { mobile: false });
        const wrong = [];
        // Shell owns the inset: 48 + 47. Article bar below it: plain 48,
        // flush under the shell, no inset padding of its own.
        if (m[47].shell?.h !== 95) wrong.push(`shell header is ${m[47].shell?.h}px at inset 47, not 95 (48+47)`);
        if (m[47].header.h !== BAR) wrong.push(`article header is ${m[47].header.h}px at inset 47, not ${BAR} - the inset is being counted twice`);
        if (m[47].header.top !== 95) wrong.push(`article header starts at ${m[47].header.top}px at inset 47, not flush under the 95px shell header`);
        if (m[47].headerPadTop !== 0) wrong.push(`article header pads its top by ${m[47].headerPadTop}px at inset 47, not 0`);
        if (m[0].header.h !== BAR || m[0].header.top !== BAR) {
          wrong.push(`control at inset 0: article header h=${m[0].header.h} top=${m[0].header.top}, not ${BAR}/${BAR}`);
        }
        if (wrong.length) throw new Error(wrong.join("; "));
        return `iPad 1180: shell ${m[47].shell.h}px, article header ${m[47].header.h}px at top ${m[47].header.top} with inset 47; control h=${m[0].header.h} top=${m[0].header.top} (${m[47].shot})`;
      },
    },
    {
      name: "article header inset is owned once on phone",
      covers: ["/library"],
      role: "student",
      viewport: { width: 390, height: 844 },
      async run({ page }) {
        const m = await measureArticleInset(page, { mobile: true });
        const wrong = [];
        // Phone: shell header hidden, main pads the inset once, reader
        // header (inner h-12 + 1px border) sits flush under that pad.
        if (m[47].mainPadTop !== 47) wrong.push(`main pads ${m[47].mainPadTop}px at inset 47, not 47`);
        if (m[47].header.top !== 47) wrong.push(`reader header starts at ${m[47].header.top}px at inset 47, not 47`);
        if (Math.abs(m[47].header.h - (BAR + 1)) > 1) wrong.push(`reader header is ${m[47].header.h}px at inset 47, not ~${BAR + 1}`);
        if (m[47].headerPadTop !== 0) wrong.push(`reader header pads its top by ${m[47].headerPadTop}px at inset 47, not 0`);
        if (m[0].header.top !== 0) wrong.push(`control at inset 0: reader header top=${m[0].header.top}, not 0`);
        if (wrong.length) throw new Error(wrong.join("; "));
        return `phone 390: main pad ${m[47].mainPadTop}px, reader header ${m[47].header.h}px at top ${m[47].header.top} with inset 47 (${m[47].shot})`;
      },
    },

  ],
};
