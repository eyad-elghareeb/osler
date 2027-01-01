/**
 * Settings: the choices that have to outlive the tab.
 *
 * The hub is section-addressed (`/settings?section=<id>`), not a tab strip, so
 * every flow names the section it is about. The section list below is the one
 * `components/osler/settings/index.tsx` declares; a section added there without
 * being added here shows up as a route nobody walked, which is the point.
 *
 * A theme or language that resets on reload is the most common way a settings
 * screen is wrong while looking right, so both flows reload and check again.
 */
import { BASE, captureStates } from "../lib/harness.mjs";

const SECTIONS = [
  "account",
  "sessions",
  "appearance",
  "dashboard",
  "language",
  "ai",
  "plugins",
  "flashcards",
  "shortcuts",
  "downloads",
  "sync",
  "native",
  "notifications",
  "privacy",
  "support",
  "backup",
  "about",
  "danger",
];

const hasDark = (page) => page.evaluate(() => document.documentElement.classList.contains("dark"));
const dir = (page) => page.evaluate(() => document.documentElement.getAttribute("dir") ?? "");

async function openSection(page, section) {
  await page.goto(`${BASE}/settings/?section=${section}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.waitForTimeout(600);
}

/**
 * Find a control by its text, and say what WAS there when it is missing.
 *
 * "the appearance section has no dark theme control" is a dead end: it does not
 * say whether the section rendered at all, or rendered something the locator
 * did not recognise. The failure now lists the controls the section does show,
 * which is the difference between one more guess and a fix.
 */
async function controlByText(page, pattern, what) {
  const candidates = [
    page.getByRole("radio", { name: pattern }).first(),
    page.getByRole("button", { name: pattern }).first(),
    page.getByRole("switch", { name: pattern }).first(),
    page.getByRole("option", { name: pattern }).first(),
    page.getByText(pattern).first(),
  ];
  // Wait for the section, do not sample it once. Sections are code-split
  // chunks (settings/index.tsx mkSection) and openSection only settles for a
  // fixed 600ms, so on a loaded machine the chunk lands after the sample:
  // the dark-theme flow failed with "not in the section" while its own error
  // listing - taken a beat later - showed Select: Osler (Dark)/(Light)
  // already on screen. Polling until the control exists (or the deadline
  // says it never will) is the difference between measuring the screen and
  // measuring the machine.
  const deadline = Date.now() + 30_000;
  for (;;) {
    for (const candidate of candidates) {
      if (await candidate.count()) return candidate;
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(250);
  }
  const shown = await page.evaluate(() =>
    [...document.querySelectorAll('button,[role="radio"],[role="switch"],[role="option"],label,select')]
      .filter((el) => {
        const b = el.getBoundingClientRect();
        return b.width > 0 && b.height > 0;
      })
      .map((el) => (el.getAttribute("aria-label") || el.textContent || el.tagName).replace(/\s+/g, " ").trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 25),
  );
  throw new Error(`${what} is not in the section; it shows: ${shown.join(" | ") || "(no controls at all)"}`);
}

/**
 * The voice panel, which is the one settings screen that talks about money.
 *
 * Its numbers all come from the catalog the worker returns (the stub states a
 * rate the flow can compute against: 200000 micros/min is $0.20/min, and a
 * 600-second ceiling is 10 minutes, so one station is $2.00). Three things are
 * asserted, and the third is why this flow exists:
 *
 *   1. the fields are the fields - model, metered rate, ceiling - by name;
 *   2. the station readback is a sentence with both numbers in it, not a dash;
 *   3. FORCED WARNING: a metered rate that differs from the catalog's produces
 *      the warning, and that warning must name BOTH rates and BOTH station
 *      costs. A translation key that drops a placeholder produces a sentence
 *      that is confidently wrong, and on this screen that sentence is about
 *      money.
 */
const voicePanelFlow = {
  name: "the voice panel states what a station costs and warns when the rate is overridden",
  covers: ["/settings"],
  role: "admin",
  route: "/settings",
  async run({ page }) {
    await page.goto(`${BASE}/admin/settings`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    // The panel is reached by choosing the one AI rail entry, which
    // opens the instance tab for a full admin.
    const rail = page.getByRole("button", { name: /^(AI|الذكاء الاصطناعي)$/ }).first();
    const picked = await rail.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
    if (!picked) {
      const buttons = await page.evaluate(() =>
        [...document.querySelectorAll("button")].map((b) => (b.textContent || "").trim()).filter(Boolean).slice(0, 30),
      );
      throw new Error(`no AI rail entry on /admin/settings. Buttons: ${buttons.join(" | ")}`);
    }
    await rail.click();
    const heading = page.getByText("Voice sessions", { exact: false }).first();
    const shown = await heading.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
    if (!shown) {
      const body = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300);
      throw new Error(`the voice panel never rendered on /admin/settings: ${body}`);
    }

    // 1. The fields, by the names the panel gives them.
    for (const label of ["Voice model", "Metered rate", "Session ceiling"]) {
      const field = page.getByLabel(new RegExp(label, "i")).first();
      const present = await field.count();
      if (!present) {
        const labels = await page.evaluate(() =>
          [...document.querySelectorAll("label")].map((l) => (l.textContent || "").trim()).filter(Boolean).slice(0, 20),
        );
        throw new Error(`the voice panel has no field labelled "${label}". Labels on screen: ${labels.join(" | ")}`);
      }
    }

    // 2. The station readback: minutes and a dollar figure, from the catalog.
    const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
    // The money capture stops at the sentence's own full stop: `[\d.]+` swallowed
    // it and the assertion then compared "$2.00." with "$2.00" - a red that said
    // the panel was wrong when the panel was right.
    const station = body.match(/One station at this ceiling:\s*(\d+(?:\.\d+)?)\s*minutes?,\s*(\$\d+(?:\.\d{1,2})?)/i);
    if (!station) {
      throw new Error(`the panel states no station cost: ${body.slice(body.indexOf("Voice sessions"), body.indexOf("Voice sessions") + 300)}`);
    }
    if (Number(station[1]) !== 10) throw new Error(`one station reads ${station[1]} minutes, but the ceiling is 600 seconds`);
    if (station[2] !== "$2.00") {
      throw new Error(`one station reads ${station[2]}, but 200000 micros/min for 10 minutes is $2.00`);
    }

    // 3. Force the override: 500000 micros/min against a $0.20/min catalog.
    const rate = page.getByLabel(/Metered rate/i).first();
    await rate.fill("500000");
    await page.waitForTimeout(600);
    const after = (await page.locator("body").innerText()).replace(/\s+/g, " ");
    const warning = after.match(/Metering at [^.]*\.[^.]*\$[\d.]+[^.]*\.[^.]*\$[\d.]+[^.]*\.?/i);
    const line = warning ? warning[0] : "";
    const missing = ["$0.50", "$0.20", "$5.00", "$2.00", "Voice Alpha"].filter((piece) => !line.includes(piece));
    if (missing.length) {
      throw new Error(
        `the override warning is missing ${missing.join(", ")}. It reads: ${line || "(no warning appeared at all)"}. ` +
          `Expected the metered rate, the catalog rate, both station costs and the model name.`,
      );
    }

    // The artifact: both themes and a phone, because a panel that states what it
    // costs is one a person has to look at.
    const shots = await captureStates(page, "voice-panel", {
      // The override does not survive a reload, so it is re-applied before each
      // capture: the artifact has to show the warning, not a panel that has
      // forgotten it.
      before: async (p) => {
        const field = p.getByLabel(/Metered rate/i).first();
        if (await field.count()) {
          await field.fill("500000");
          await p.waitForTimeout(600);
        }
      },
    });
    return `station ${station[2]} at ${station[1]} minutes; warning named both rates; screenshots ${shots.light}, ${shots.dark}, ${shots.phone}`;
  },
};

/**
 * The voice panel's SAVE path: the rate a person sets is the rate the instance
 * comes back with.
 *
 * The first flow proves the screen states the right thing. This one proves the
 * setting takes effect, and it asserts the round trip rather than the request:
 * save, reload, read the panel again from the endpoint, and the value is the
 * one that was saved. That catches the failure a user reports as "it doesn't
 * stick" and a developer reproduces only sometimes - a save that succeeds while
 * the screen keeps showing stale local state.
 */
const voiceSaveFlow = {
  name: "a saved voice rate comes back from the endpoint, and the warning clears when it matches the catalog",
  covers: ["/settings"],
  role: "admin",
  route: "/settings",
  async run({ page, world }) {
    await page.goto(`${BASE}/admin/settings`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    // The panel is reached by choosing the one AI rail entry, which
    // opens the instance tab for a full admin.
    const rail = page.getByRole("button", { name: /^(AI|الذكاء الاصطناعي)$/ }).first();
    const picked = await rail.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
    if (!picked) {
      const buttons = await page.evaluate(() =>
        [...document.querySelectorAll("button")].map((b) => (b.textContent || "").trim()).filter(Boolean).slice(0, 30),
      );
      throw new Error(`no AI rail entry on /admin/settings. Buttons: ${buttons.join(" | ")}`);
    }
    await rail.click();
    const heading = page.getByText("Voice sessions", { exact: false }).first();
    if (!(await heading.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false))) {
      throw new Error("the voice panel never rendered on /admin/settings");
    }

    // Override, then save. The line must FLIP on the edit: a screen that says
    // "no changes" while a change sits on it is the same lie as a Save that
    // will not press, only friendlier, so both directions are asserted.
    const statusLine = async () => (await page.locator("body").innerText()).replace(/\s+/g, " ");
    const beforeEdit = await statusLine();
    if (/unsaved changes/i.test(beforeEdit)) {
      throw new Error(`the screen says it has unsaved changes before anything was edited: ${beforeEdit.slice(0, 240)}`);
    }
    const rate = page.getByLabel(/Metered rate/i).first();
    await rate.fill("500000");
    await page.waitForTimeout(400);
    // One config object, one Save. The screen's Save sits at the end of the card
    // stack, and the flow asserts that there is exactly one: two buttons writing
    // one object each look authoritative for their own card while PUTting the
    // whole thing, which is how a screen ends up with two answers to one value.
    const saves = await page.evaluate(() => {
      const nameOf = (b) => ((b.getAttribute("aria-label") || b.textContent || "").replace(/\s+/g, " ").trim().toLowerCase());
      // The config Save only ("Save" / "Save changes"). "Save key" writes the
      // instance API key through its own endpoint, not this config object, so
      // counting it made a correct screen read as two Saves for one object.
      const all = [...document.querySelectorAll("button")].filter((b) => /^(save|save changes|حفظ|حفظ التغييرات)$/.test(nameOf(b)));
      return { count: all.length, labels: all.map(nameOf), disabled: all.map((b) => b.disabled) };
    });
    if (!saves.count) throw new Error("the voice panel has no Save control");
    if (saves.count > 1) {
      throw new Error(
        `the screen has ${saves.count} Save controls (${saves.labels.join(", ")}) for one config object: ` +
          `each one looks authoritative for its own card while saving all of them`,
      );
    }
    const save = page.getByRole("button", { name: /^\s*(save|save changes|حفظ|حفظ التغييرات)\s*$/i }).first();
    // The button must never be disabled for being clean (a wrong dirty
    // comparison would then be an admin who cannot save at all). What the
    // screen owes is to SAY that something is pending.
    if (saves.disabled[0]) {
      throw new Error("the screen's Save is disabled, so a wrong dirty check would make saving impossible");
    }
    const pending = await statusLine();
    if (!/unsaved changes/i.test(pending)) {
      throw new Error(
        `the rate was changed and the screen still says everything is saved, so the dirty comparison is wrong: ` +
          `${pending.slice(0, 240)}`,
      );
    }
    const writes = [];
    const recordWrite = (request) => {
      if (request.method() === "GET") return;
      writes.push({ method: request.method(), url: request.url(), body: request.postData() || "" });
    };
    const shown = () =>
      writes.map((w) => `${w.method} ${w.url} body=${w.body.replace(/\s+/g, " ").slice(0, 300) || "(empty)"}`).join(" || ") || "(none)";
    page.on("request", recordWrite);
    await save.click();
    await page.waitForTimeout(1_200);
    page.off("request", recordWrite);

    // The claim is "the rate reached the API", and it is read from the request
    // the page made. It used to be read from the stub's own `world.configSaves`,
    // which stayed empty while the PUT was provably on the wire - a check that
    // could not see a save it had just recorded, and so could never pass.
    const configPuts = writes.filter((w) => w.method === "PATCH" && w.url.includes("/admin/config"));
    const alerts = async () =>
      page
        .evaluate(() =>
          [...document.querySelectorAll('[role="alert"], .osler-form-field__error')]
            .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
            .filter(Boolean)
            .slice(0, 5),
        )
        .catch(() => []);
    if (!configPuts.length) {
      const saveName = await save
        .evaluate((el) => ({
          text: (el.textContent || "").replace(/\s+/g, " ").trim(),
          disabled: el.disabled,
          inForm: Boolean(el.closest("form")),
        }))
        .catch(() => null);
      throw new Error(
        `pressing Save sent no PATCH to /admin/config, so nothing was persisted. ` +
          `Non-GET requests the page made: ${shown()}. ` +
          `The Save control clicked: ${JSON.stringify(saveName)}. ` +
          `Panel alerts: ${(await alerts()).join(" | ") || "(none)"}.`,
      );
    }
    const voiceBlocks = configPuts
      .map((w) => {
        try {
          return JSON.parse(w.body)?.patch?.ai?.voice ?? null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (!voiceBlocks.length) {
      throw new Error(`the PATCH to /admin/config carried no patch.ai.voice block, so the rate was not in it. Requests: ${shown()}`);
    }
    const saved = voiceBlocks[voiceBlocks.length - 1];
    if (saved.priceMicrosPerMin !== 500_000) {
      throw new Error(`the saved voice block carries priceMicrosPerMin ${saved.priceMicrosPerMin}, not the 500000 the flow typed. Requests: ${shown()}`);
    }

    // Re-read from the endpoint: a reload is the honest way to ask "what does
    // the instance say now" rather than "what does the page still remember".
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1_500);
    const rateAfter = await page.getByLabel(/Metered rate/i).first().inputValue();
    if (Number(rateAfter) !== 500_000) {
      throw new Error(`after a save and a reload the panel shows ${rateAfter}, not the 500000 it saved`);
    }
    const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
    if (!/Metering at/i.test(body)) {
      throw new Error("the panel came back with the overridden rate but no warning: the warning is derived from the same numbers, so one of them is stale");
    }

    // Back to the catalog rate, save, reload: now the two agree and the warning
    // must be gone. Typed into the rate field rather than by re-picking the
    // model: after the reload that model is already selected, and a select that
    // is already on its value fires no change, so "pick the model again" was a
    // no-op that the flow read as the app refusing to reset the rate.
    await page.getByLabel(/Metered rate/i).first().fill("200000");
    await page.waitForTimeout(400);
    await page.getByRole("button", { name: /^\s*(save|save changes|حفظ|حفظ التغييرات)\s*$/i }).first().click();
    await page.waitForTimeout(1_200);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1_500);
    const rateBack = await page.getByLabel(/Metered rate/i).first().inputValue();
    if (Number(rateBack) !== 200_000) {
      throw new Error(`the rate was set back to 200000 and the panel shows ${rateBack} after a reload`);
    }
    const cleared = (await page.locator("body").innerText()).replace(/\s+/g, " ");
    if (/Metering at/i.test(cleared)) {
      throw new Error("the rate matches the catalog again but the override warning is still on screen");
    }
    return `saved 500000 through the screen's one Save, read it back after a reload, warning shown; back to 200000 and the warning cleared`;
  },
};

/**
 * The admin settings section lives in the URL, and these are the three
 * consequences a person would notice if it did not: a link opens the panel it
 * names, a reload keeps the panel, and the back button steps back through the
 * panels visited. Anything else about the rail is design, not this.
 */
const adminSectionUrlFlow = {
  name: "an admin settings panel can be linked, survives a reload, and steps back with the browser",
  covers: ["/admin/settings"],
  role: "admin",
  route: "/admin/settings",
  async run({ page }) {
    const voice = page.getByText("Voice sessions", { exact: false }).first();
    const sectionIn = () => new URL(page.url()).searchParams.get("section");

    // 1. A link opens the panel it names.
    await page.goto(`${BASE}/admin/settings?section=aiProviders`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    if (!(await voice.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false))) {
      throw new Error(`?section=aiProviders did not open the AI providers panel; the page reads ${page.url()}`);
    }

    // 2. A reload keeps it. The panel is data-gated (AiProviderSettingsSection
    //    renders a spinner until its Promise.all settles), so this waits the
    //    way step 1 does instead of sampling after a fixed 1.2s: on a loaded
    //    machine that sample read the spinner and reported "a reload lost
    //    the panel" with the panel's own URL still in the address bar. The
    //    URL and the panel are asserted separately so a real loss says which
    //    of the two went.
    await page.reload({ waitUntil: "domcontentloaded" });
    if (sectionIn() !== "aiProviders") {
      throw new Error(`a reload lost the panel URL: the URL is ${page.url()}`);
    }
    if (!(await voice.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false))) {
      throw new Error(`a reload kept ${page.url()} but the AI providers panel never rendered`);
    }

    // 3. Choosing another panel, then going back, steps through them. Each
    //    step waits on the URL it claims to check, not on a fixed settle.
    const sectionIs = (id) =>
      page
        .waitForFunction((want) => new URL(location.href).searchParams.get("section") === want, id, { timeout: 30_000 })
        .then(() => true)
        .catch(() => false);
    await page.goto(`${BASE}/admin/settings?section=appearance`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    const rail = page.getByRole("button", { name: /^(AI|الذكاء الاصطناعي)$/ }).first();
    await rail.waitFor({ timeout: 30_000 });
    await rail.click();
    if (!(await sectionIs("ai"))) {
      throw new Error(`choosing a panel did not put it in the URL: ${page.url()}`);
    }
    await page.goBack({ waitUntil: "domcontentloaded" });
    if (!(await sectionIs("appearance"))) {
      throw new Error(`the back button did not step back to the previous panel: ${page.url()}`);
    }

    // 4. A section that does not exist drops the parameter instead of rendering
    //    nothing, which is what a stale bookmark looks like.
    await page.goto(`${BASE}/admin/settings?section=nonsense`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    if (!(await sectionIs(null))) {
      throw new Error(`an unknown section stayed in the URL: ${page.url()}`);
    }
    await page.waitForTimeout(600);
    const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
    if (text.trim().length < 40) throw new Error("an unknown section rendered an empty screen instead of the default panel");

    return "linked ?section=aiProviders, kept it across a reload, stepped back with the browser, dropped an unknown section";
  },
};

/**
 * The AI settings screen's Save, as a person sees it.
 *
 * It is one Save at the end of the card stack, in the flow rather than pinned:
 * a pinned bar was the shape that went wrong on a device, covering the last
 * field by 28px and sitting in a second scroller that let it jump. What is
 * checked here is the corrected placement - nothing pinned around the Save, the
 * Save fully in view at the bottom of the scroll, and the field above it clear -
 * at the iPad width as well as the desktop one. Both viewports are photographed
 * full-page into the artifact so a person can judge the placement rather than
 * read about it.
 */
const aiSavePlacementFlow = {
  name: "the AI settings screen's Save sits at the end of the stack without covering the last field",
  covers: ["/admin/settings"],
  role: "admin",
  route: "/admin/settings",
  async run({ page }) {
    await page.goto(`${BASE}/admin/settings?section=aiProviders`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await page.getByText("Voice sessions", { exact: false }).first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(800);

    const shots = [];
    const overlaps = [];
    for (const [tag, size] of [["desktop", { width: 1280, height: 900 }], ["ipad", { width: 820, height: 1180 }]]) {
      await page.setViewportSize(size);
      await page.waitForTimeout(500);
      const scrollers = await page.evaluate(() => {
        const list = [document.scrollingElement, ...document.querySelectorAll("div,main,section")].filter(
          (el) => el && el.scrollHeight > el.clientHeight + 40,
        );
        for (const el of list) el.scrollTop = el.scrollHeight;
        window.scrollTo(0, document.body.scrollHeight);
        return list.length;
      });
      await page.waitForTimeout(700);
      const path = `/tmp/e2e-ui-shots/ai-save-${tag}.png`;
      await page.screenshot({ path, fullPage: true }).catch(() => {});
      shots.push(path);

      // The fix took the Save out of a sticky bar and put it at the end of the
      // section's own stack, so the checks measure that placement: nothing
      // pinned around it, the Save fully in view at the bottom of the scroll,
      // and the last field above it clear rather than run under it. The first
      // version only knew how to fail when it found a pinned bar, which made
      // the corrected layout read as a failure - a check that could not pass.
      const measure = await page.evaluate(() => {
        const nameOf = (b) => (b.getAttribute("aria-label") || b.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        // The config Save ("Save" / "Save changes"), not "Save key": the key
        // button sits in the provider row, so finding it first measured that
        // row and reported the Save covering the provider select beside it.
        const save = [...document.querySelectorAll("button")].find((b) => /^(save|save changes|حفظ|حفظ التغييرات)$/.test(nameOf(b)));
        if (!save) return { found: false };
        let pinned = null;
        for (let el = save.parentElement; el && el !== document.body; el = el.parentElement) {
          const pos = getComputedStyle(el).position;
          if (pos === "sticky" || pos === "fixed") { pinned = `${pos}: ${String(el.className).slice(0, 60)}`; break; }
        }
        const saveRect = save.getBoundingClientRect();
        const controls = [...document.querySelectorAll("input,select,textarea,button")].filter(
          (el) => el !== save && el.getBoundingClientRect().height > 0,
        );
        const above = controls
          .filter((el) => el.getBoundingClientRect().bottom <= saveRect.top + 1)
          .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0] || null;
        const aboveRect = above ? above.getBoundingClientRect() : null;
        const under = controls.find((el) => {
          const r = el.getBoundingClientRect();
          const overlap = Math.min(r.bottom, saveRect.bottom) - Math.max(r.top, saveRect.top);
          return overlap > r.height * 0.5 && r.width > 0;
        }) || null;
        return {
          found: true,
          pinned,
          saveInView: saveRect.top >= 0 && saveRect.bottom <= window.innerHeight + 1,
          gapAbove: aboveRect ? Math.round(saveRect.top - aboveRect.bottom) : null,
          under: under ? under.id || under.tagName.toLowerCase() : null,
        };
      });
      if (!measure.found) {
        overlaps.push(`${tag}: no Save button on the AI settings screen`);
        continue;
      }
      if (measure.pinned) overlaps.push(`${tag}: the Save is still inside a pinned bar (${measure.pinned})`);
      if (!measure.saveInView) overlaps.push(`${tag}: the Save is outside the viewport at the bottom of the scroll`);
      if (measure.under) overlaps.push(`${tag}: the Save covers ${measure.under}`);
      if (measure.gapAbove !== null && measure.gapAbove < 0) overlaps.push(`${tag}: the last field runs ${-measure.gapAbove}px under the Save`);
    }
    if (overlaps.length) throw new Error(`the Save bar's placement is wrong: ${overlaps.join("; ")}`);
    return `Save at the end of the stack, clear of the last field at 1280x900 and 820x1180; ${shots.join(", ")}`;
  },
};

/**
 * How much of a region in a screenshot differs from the image's own background.
 *
 * The background is sampled from the top-left of the shot rather than assumed to
 * be white: a dark theme or a tinted panel would otherwise make every region look
 * like content, which is a check passing for the wrong reason.
 */
async function inkInShot(path, region, expectedHeight = null) {
  try {
    const { PNG } = await import("pngjs");
    const { readFileSync } = await import("node:fs");
    const png = PNG.sync.read(readFileSync(path));
    // A shot shorter than the box it is supposed to show is a clipped capture,
    // and the clamp below would sample its last row over and over and call that
    // painted. That is how a blank lower half passed three versions of this
    // check: fail on the mismatch instead.
    if (expectedHeight != null && png.height < expectedHeight - 4) {
      return {
        error:
          `the capture is clipped: ${png.height}px tall for a ${Math.round(expectedHeight)}px block, ` +
          `so the pixels below the fold were never photographed`,
      };
    }
    const at = (x, y) => {
      const i = (png.width * Math.min(png.height - 1, Math.max(0, y)) + Math.min(png.width - 1, Math.max(0, x))) * 4;
      return [png.data[i], png.data[i + 1], png.data[i + 2]];
    };
    const bg = at(2, 2);
    // Interior only: two pixels in from each edge, and below the first line of the
    // row, so a border or a header rule cannot count as content.
    const x0 = region.x + 2;
    const x1 = Math.min(png.width - 1, region.x + region.w - 2);
    const y0 = region.y + Math.min(10, Math.max(2, Math.floor(region.h / 3)));
    const y1 = Math.min(png.height - 1, region.y + region.h - 2);
    let differing = 0;
    let total = 0;
    for (let y = y0; y <= y1; y += 2) {
      for (let x = x0; x <= x1; x += 2) {
        const [r, g, b] = at(x, y);
        total += 1;
        if (Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]) > 24) differing += 1;
      }
    }
    if (!total) return { error: "the region is outside the image" };
    return { fraction: differing / total };
  } catch (error) {
    return { error: String(error?.message || error).split("\n")[0].slice(0, 100) };
  }
}

export const settingsSpec = {
  name: "settings",
  role: "student",
  flows: [
    {
      name: "an unknown plugin page explains itself and links back to plugin settings",
      covers: ["/plugins"],
      route: "/plugins",
      async run({ page }) {
        await page.goto(`${BASE}/plugins/?plugin=com.example.missing&page=home`, {
          waitUntil: "domcontentloaded", timeout: 120_000,
        });
        const note = page.getByText(/plugin page is not available|صفحة الإضافة دي مش متاحة/i).first();
        const shown = await note.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
        if (!shown) throw new Error("unknown plugin page did not show its not-available state");
        return "unknown plugin page showed the not-available state";
      },
    },
    voicePanelFlow,
    voiceSaveFlow,
    adminSectionUrlFlow,
    aiSavePlacementFlow,
    {
      name: "the retired AI section links open the AI section on the matching tab",
      covers: ["/settings"],
      route: "/settings",
      async run({ page }) {
        // aiKeys/agents used to be rail sections; they are tabs inside the
        // one AI section now. A bookmark, a global-search pick or the MCP
        // consent exit still names them, so each link must land on the AI
        // section with its tab selected - not bounce to Account.
        const landed = [];
        for (const [section, tab] of [["aiKeys", /providers|المزوّدون/i], ["agents", /agents|الوكلاء/i]]) {
          await openSection(page, section);
          const selected = page.getByRole("tab", { name: tab, selected: true }).first();
          const shown = await selected.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
          if (!shown) {
            const tabs = await page.evaluate(() =>
              [...document.querySelectorAll('[role="tab"]')].map((el) => `${el.textContent.trim()}:${el.getAttribute("aria-selected")}`),
            );
            throw new Error(`?section=${section} did not open its AI tab; tabs read ${tabs.join(" | ") || "(none)"}`);
          }
          landed.push(section);
        }
        return `${landed.join(" and ")} opened their AI tabs`;
      },
    },
    {
      name: "a marketplace plugin toggle lands, reads back, and its card opens",
      covers: ["/settings"],
      route: "/settings",
      async run({ page }) {
        // QC round 2 (2027-01-01): the stub had no PATCH /v1/plugins/:id,
        // so the switch rolled back and no flow could prove a toggle;
        // both installed switches were also labelled just "Enable", and
        // opening the UrWorld card crashed on install.surfaces. The
        // switch is named for its plugin, the toggle persists across a
        // reload, and the card modal opens with its surface switches.
        await openSection(page, "plugins");
        const toggle = page.getByRole("switch", { name: /enable urworld player/i }).first();
        await toggle.waitFor({ timeout: 30_000 });
        if ((await toggle.getAttribute("aria-checked")) !== "true") {
          throw new Error("UrWorld does not start enabled");
        }
        await toggle.scrollIntoViewIfNeeded().catch(() => {});
        await toggle.click({ timeout: 10_000 });
        await page.waitForFunction(
          () => document.querySelector('[role="switch"][aria-label*="UrWorld"]')?.getAttribute("aria-checked") === "false",
          null, { timeout: 15_000 },
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForTimeout(600);
        const after = page.getByRole("switch", { name: /enable urworld player/i }).first();
        await after.waitFor({ timeout: 30_000 });
        if ((await after.getAttribute("aria-checked")) !== "false") {
          throw new Error("the disabled state did not read back after reload");
        }
        await after.scrollIntoViewIfNeeded().catch(() => {});
        await after.click({ timeout: 10_000 });
        await page.waitForFunction(
          () => document.querySelector('[role="switch"][aria-label*="UrWorld"]')?.getAttribute("aria-checked") === "true",
          null, { timeout: 15_000 },
        );
        await page.getByText("UrWorld player").first().click({ timeout: 10_000 });
        const dialog = page.getByRole("dialog").first();
        await dialog.waitFor({ timeout: 15_000 });
        const surface = dialog.getByRole("switch", { name: /quiz theme|مظهر الاختبار/i }).first();
        await surface.waitFor({ timeout: 15_000 });
        return "UrWorld toggle off/on persisted across reload; card modal opened with surface switches";
      },
    },
    {
      name: "the dark theme is applied and survives a reload",
      covers: ["/settings"],
      route: "/settings",
      async run({ page }) {
        await openSection(page, "appearance");
        // The variant buttons are named for the family and variant together -
        // aria-label "Select: Osler (Dark)" (theme-section.tsx) - so an
        // anchored /^dark/ matches no accessible name on the screen, and the
        // flow reported a missing control that was sitting in its own error
        // listing. Match the variant the label states, in either language.
        const target = await controlByText(page, /\(dark\)|داكن/i, "a dark theme control");
        await target.click();
        await page.waitForTimeout(600);
        if (!(await hasDark(page))) throw new Error("dark was chosen and the page is still light");
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_200);
        if (!(await hasDark(page))) throw new Error("dark did not survive a reload");
        const light = page.getByRole("radio", { name: /\(light\)|فاتح/i }).first();
        const lightButton = page.getByRole("button", { name: /\(light\)|فاتح/i }).first();
        const back = (await light.count()) ? light : lightButton;
        if (await back.count()) await back.click();
        return "dark applied and persisted";
      },
    },
    {
      name: "Arabic switches the app to RTL and stays that way",
      covers: ["/settings"],
      route: "/settings",
      async run({ page }) {
        await openSection(page, "language");
        // The control is a radio-card button whose label is the language's own
        // name, so the search is for the text rather than for a role, and a
        // miss now lists what the section does show.
        const arabic = await controlByText(page, /العربية|arabic/i, "an interface language control");
        await arabic.click();
        const option = page.getByRole("menuitem", { name: /العربية/i }).first();
        if (await option.count()) await option.click();
        await page.waitForTimeout(1_000);
        if ((await dir(page)) !== "rtl") throw new Error(`the page is still ${(await dir(page)) || "ltr"} after choosing Arabic`);
        await page.reload({ waitUntil: "domcontentloaded" });
        // Poll, do not sample at a fixed 1.5s: under concurrency hydration
        // lands after the sample and a persisted RTL reads as lost.
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline && (await dir(page)) !== "rtl") await page.waitForTimeout(250);
        if ((await dir(page)) !== "rtl") throw new Error("Arabic did not survive a reload");
        return "RTL applied and persisted";
      },
    },
    {
      name: "every settings section renders",
      covers: ["/settings"],
      route: "/settings",
      async run({ page, hardErrors }) {
        // One page load, then the sidebar - the way a student walks the
        // sections. This used to `goto ?section=<id>` per section: 17 full
        // app boots plus openSection's fixed 600ms settle each (10.2s of
        // fixed waiting alone), which made it the suite's third-slowest
        // flow (19.7s on the dev CI run at 8d357a51) for assertions that
        // are about the sections, not about booting. The ?section= deep
        // link keeps its coverage from the appearance/language flows.
        await page.goto(`${BASE}/settings/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const rail = page.locator("aside nav button");
        await rail.first().waitFor({ timeout: 30_000 });
        const railCount = await rail.count();
        if (railCount !== SECTIONS.length) {
          throw new Error(`the settings rail shows ${railCount} section(s), expected ${SECTIONS.length} - a section was added or removed without updating SECTIONS here`);
        }
        const walked = [];
        let previous = "";
        for (const [index, section] of SECTIONS.entries()) {
          await rail.nth(index).click();
          // Give the section its own data before judging what it rendered. The
          // account section reads /v1/auth/me and paints a skeleton until it
          // answers, so reading the text immediately measures the network, not
          // the section - and reports "rendered almost nothing" for a screen
          // that was about to render. The rail's aria-current proves the pick
          // landed, and the text must move on from the previous section's:
          // body text alone is >=60 chars from the shell before any section
          // chunk arrives, so length by itself would pass on the shell.
          let text = "";
          let current = false;
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            current = (await rail.nth(index).getAttribute("aria-current")) === "true";
            text = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim();
            if (current && text.length >= 60 && text !== previous) break;
            await page.waitForTimeout(100);
          }
          if (!current) throw new Error(`picking settings section ${section} never marked it current in the rail`);
          if (text.length < 60 || text === previous) throw new Error(`settings section ${section} rendered almost nothing (${text.length} chars) after 15s`);
          if (/application error|unhandled runtime error/i.test(text)) throw new Error(`settings section ${section} crashed`);
          previous = text;
          walked.push(section);
        }
        const hard = hardErrors();
        if (hard.length) throw new Error(`console errors while walking settings: ${hard.slice(0, 2).join(" | ")}`);
        return `${walked.length} sections rendered`;
      },
    },
    {
      name: "the Cloudflare panel shows live readings, each with its provenance",
      covers: ["/admin/analytics"],
      role: "admin",
      route: "/admin/analytics",
      async run({ page }) {
        // The screen exists to save him a tab, so the evidence is the picture and
        // the numbers in it. The payload is a fixture (world.mjs) standing in for
        // his account's readings: this proves the layout and the provenance
        // chips, never that his instance reports these figures.
        const problems = [];
        const shots = [];
        // One load, two viewports: the tablet pass resizes the mounted panel
        // instead of booting the admin app a second time. What differs at
        // 820 is layout and paint, which a resize re-runs honestly; a reload
        // only re-proved the boot the desktop pass already proved. (19.5s
        // on the dev CI run at 8d357a51, fourth-slowest flow, half of it
        // the second boot plus fixed settles.)
        let mounted = false;
        for (const [tag, size] of [["desktop", { width: 1280, height: 900 }], ["tablet", { width: 820, height: 1180 }]]) {
          await page.setViewportSize(size);
          if (!mounted) {
            await page.goto(`${BASE}/admin/analytics`, { waitUntil: "domcontentloaded", timeout: 120_000 });
            // The Cloudflare section lives on the Performance tab, not on the
            // default Platform usage tab: looking for it there is why the first
            // run reported "no Cloudflare section" with the page rendering fine.
            // The tab strip is a SegmentedControl: a role=radiogroup of
            // role=radio buttons, so neither getByRole("tab") nor
            // getByRole("button", {name}) matches it - the first version clicked
            // nothing and reported the panel missing.
            const perfTab = page.getByRole("radio", { name: /performance|الأداء/i }).first();
            const clicked = await perfTab.click({ timeout: 15_000 }).then(() => true).catch(() => false);
            if (!clicked) {
              problems.push(`${tag}: the Performance tab could not be selected, so the Cloudflare section was never mounted`);
              continue;
            }
            mounted = true;
          }
          const heading = page.getByText(/cloudflare/i).first();
          const found = await heading.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
          if (!found) {
            problems.push(`${tag}: no Cloudflare section on /admin/analytics`);
            continue;
          }
          // The panel is the dashboard section that carries BOTH the quota title
          // and the D1 rows. Taking the LAST section that mentions Cloudflare
          // picked the inner "three things the quota numbers cannot tell you"
          // block, so the section text had no D1 row while the page did, and the
          // flow failed on its own locator rather than on the panel. `.first()`
          // is the outer section in document order.
          const panel = page
            .locator("section")
            .filter({ hasText: /Free Tier & Quotas/i })
            .filter({ hasText: /\bD1\b/ })
            .first();
          const hasPanel = await panel.count();
          const section = hasPanel ? panel : page.locator('section:has-text("Cloudflare")').first();
          // No whole-section picture: it was evidence, not verdict, and a
          // section this tall cannot be photographed honestly in one shot
          // (see below) - the per-block shots are the evidence, and the
          // clipped whole-section capture only cost time.

          // PAINTED, one block at a time.
          //
          // Three versions of this check have now sampled the wrong box. The
          // first used document.elementFromPoint on the section, which proves a
          // box is hit-testable and says nothing about its contents. The second
          // read the section screenshot's pixels, which was the same defect one
          // level down: the section is ~1600px tall in a 900px viewport, the
          // admin shell scrolls an inner <main> (admin-shell.tsx: h-screen
          // overflow-hidden, main overflow-y-auto), so window.scrollBy does
          // nothing and an element screenshot of the section comes back clipped
          // at the fold. The lower blocks are then simply absent from the image
          // while the sampled coordinates run off its bottom edge and get
          // clamped to the last row - a blank lower half that measures as
          // painted.
          //
          // The unit is the block, not the section: each block is photographed
          // on its own, small enough to fit the viewport so the capture cannot
          // be clipped, and its own pixels decide. A block that is missing
          // fails by name; a capture that comes back shorter than the block it
          // claims to show fails too, instead of passing on clamped samples.
          const BLOCKS = [
            { name: "the D1 table breakdown", marker: "analytics_events", slug: "d1" },
            { name: "the live rows (errors, Turnstile, deployments)", marker: "Live from Cloudflare", slug: "live" },
            { name: "the safety throttles", marker: "Analytics Daily Write Cap", slug: "throttles" },
          ];

          for (const block of BLOCKS) {
            // Tag the card the marker sits in, so the screenshot is of the block
            // and not of the one row inside it: a block whose header painted but
            // whose body did not is exactly the defect this exists to catch.
            const tagged = await section
              .evaluate((root, marker) => {
                const node = [...root.querySelectorAll("*")].find(
                  (el) => el.children.length === 0 && (el.textContent || "").includes(marker),
                );
                if (!node) return false;
                const card = node.closest("section, div[class*='rounded-xl']") || node.parentElement || node;
                root.querySelectorAll("[data-e2e-block]").forEach((el) => el.removeAttribute("data-e2e-block"));
                card.setAttribute("data-e2e-block", marker);
                return true;
              }, block.marker)
              .catch(() => false);
            if (!tagged) {
              problems.push(`${tag}: ${block.name} is not in the panel at all (no "${block.marker}")`);
              continue;
            }
            const blockEl = section.locator("[data-e2e-block]").first();
            // scrollIntoViewIfNeeded walks the nested scroll container, which is
            // what the earlier window.scrollBy loop could not do.
            await blockEl.scrollIntoViewIfNeeded().catch(() => {});
            const box = await blockEl.boundingBox();
            // In view, not merely scrolled. A block photographed below the fold
            // comes back as a blank strip - the exact failure this check exists
            // to catch - so its position inside the scroll container is
            // asserted here rather than assumed from the scroll call above.
            const seen = await blockEl
              .evaluate((el) => {
                const r = el.getBoundingClientRect();
                const scroller = el.parentElement?.closest("main, [class*='overflow-y-auto']");
                const s = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
                return {
                  height: Math.round(r.height),
                  visible: Math.round(Math.max(0, Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top))),
                };
              })
              .catch(() => null);
            if (!seen || seen.visible < Math.min(seen.height, 40)) {
              problems.push(
                `${tag}: ${block.name} was not in view when it was photographed ` +
                  `(${seen ? `${seen.visible}px of ${seen.height}px inside the scroll container` : "its position could not be read"})`,
              );
              continue;
            }
            const blockShot = `/tmp/e2e-ui-shots/admin-cloudflare-block-${block.slug}-${tag}.png`;
            const taken = await blockEl
              .screenshot({ path: blockShot })
              .then(() => true)
              .catch(() => false);
            if (!taken) {
              problems.push(`${tag}: ${block.name} could not be photographed`);
              continue;
            }
            shots.push(blockShot);
            const ink = await inkInShot(blockShot, { x: 0, y: 0, w: box?.width ?? 0, h: box?.height ?? 0 }, box?.height ?? null);
            if (ink.error) {
              problems.push(`${tag}: ${block.name} could not be measured (${ink.error})`);
            } else if (ink.fraction < 0.015) {
              // Calibrated on real shots rather than guessed: a region carrying
              // the quota cards measured 11.4% differing pixels, a blank one
              // 0.8%. 1.5% separates them with room on both sides.
              problems.push(
                `${tag}: ${block.name} is in the DOM but nothing is painted inside it ` +
                  `(${(ink.fraction * 100).toFixed(2)}% of the sampled pixels differ from the background)`,
              );
            }
          }
        }
        if (problems.length) throw new Error(`the Cloudflare panel did not render: ${problems.join("; ")}`);
        return `live panel with its chips and numbers; ${shots.join(", ")}`;
      },
    },
  ],
};
