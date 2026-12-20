/**
 * The question bank: the screen a student lives in.
 *
 * The hub, a real pack, a real session and a score. The content is the pack the
 * repo ships under `public/osler-content`, served through the stub exactly as
 * the Worker would serve it, so this is the same JSON a student downloads.
 */
import { BASE } from "../lib/harness.mjs";

const PACK = "quiz-cardiology-acute-coronary";

export const qbankSpec = {
  name: "qbank",
  role: "student",
  flows: [
    {
      name: "the hub lists the packs the instance ships",
      covers: ["/qbank"],
      route: "/qbank",
      async run({ page, waitForText }) {
        await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const text = await waitForText(page, /q-bank studio/i, { timeout: 60_000 });
        for (const pack of ["Cardiology", "Arabic Clinical Quiz"]) {
          if (!text.includes(pack)) throw new Error(`the hub does not list ${pack}: ${text.slice(0, 300)}`);
        }
        if (!/\d+\s+questions/i.test(text)) throw new Error("no pack shows its question count");
        return "packs listed with counts";
      },
    },
    {
      name: "a session starts, takes answers and reports a score",
      covers: ["/qbank", "/qbank/history"],
      route: "/qbank",
      async run({ page, waitForText }) {
        await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const start = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
        await start.waitFor({ timeout: 90_000 });
        await start.click();
        // The launch panel asks for a mode; Tutor is the default the picker
        // shows, and starting again commits the session.
        const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|ابدأ)\s*$/i }).first();
        if (await confirm.count()) await confirm.click().catch(() => {});
        await page.waitForTimeout(1_000);
        let answered = 0;
        for (let i = 0; i < 15; i++) {
          const option = page.locator('[role="radio"], [role="option"]').first();
          if (!(await option.count())) break;
          await option.click().catch(() => {});
          answered += 1;
          await page.waitForTimeout(350);
          const next = page.getByRole("button", { name: /^\s*(next|next question|التالي)\s*$/i }).first();
          if (await next.count()) await next.click().catch(() => {});
          await page.waitForTimeout(250);
        }
        if (!answered) throw new Error("no answer options appeared in the session");
        const submit = page.getByRole("button", { name: /submit all|end test|submit|finish|إنهاء/i }).first();
        if (!(await submit.count())) throw new Error(`no submit control after ${answered} answer(s)`);
        await submit.click();
        const dialogConfirm = page.getByRole("dialog").getByRole("button", { name: /submit|end|finish|إنهاء/i }).first();
        if (await dialogConfirm.count()) await dialogConfirm.click().catch(() => {});
        const text = await waitForText(page, /%|score|correct|النتيجة/i, { timeout: 30_000 });
        if (!/%|\d+\s*\/\s*\d+/.test(text)) throw new Error(`no score on the result screen: ${text.slice(0, 240)}`);
        return `answered ${answered}, score shown`;
      },
    },
    {
      name: "the studio tabs switch to the tracker and exams",
      covers: ["/qbank"],
      route: "/qbank",
      async run({ page }) {
        // The tab row belongs to an open pack, not to the hub: on the hub there
        // is nothing to track yet. Open the pack first, then walk the tabs.
        await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForTimeout(1_500);
        for (const name of [/tracker/i, /exams/i]) {
          const asTab = page.getByRole("tab", { name }).first();
          const asButton = page.getByRole("button", { name }).first();
          const asLink = page.getByRole("link", { name }).first();
          const target = (await asTab.count()) ? asTab : (await asButton.count()) ? asButton : asLink;
          if (!(await target.count())) throw new Error(`the open pack has no ${name} control`);
          await target.click();
          await page.waitForTimeout(900);
        }
        const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/exam/i.test(text)) throw new Error("the exams tab rendered nothing about exams");
        return "tracker and exams tabs opened on an open pack";
      },
    },
  ],
};
