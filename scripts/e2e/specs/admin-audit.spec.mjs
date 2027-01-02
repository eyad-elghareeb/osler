/**
 * The audit-log filter row must never overlap itself at tablet widths.
 *
 * Reported from an iPad: From date painted over To date and Export CSV
 * painted over To date. The row was a fixed-track grid whose date tracks
 * (10.5rem) were narrower than iPad Safari's intrinsic minimum for a
 * native date field, so the fields overflowed their tracks with no wrap
 * to save them. The row is now a wrapping flex row where each control
 * carries the width it needs (dates 12rem) and search flexes with a
 * floor; globals.css drops the native date appearance on iOS so the box
 * obeys its container.
 *
 * Chromium does not reproduce Safari's intrinsic width, so this spec
 * asserts the geometry that keeps Safari safe: no two filter controls
 * overlap, the page does not overflow horizontally, and each date field
 * is at least 180px wide at tablet widths — a regression to narrow fixed
 * tracks fails here even though Chromium would paint it cleanly.
 */

const WIDTHS = [820, 1180, 1366];

export const adminAuditSpec = {
  name: "admin-audit",
  role: "admin",
  flows: [
    {
      name: "audit filter row wraps without overlap at tablet widths",
      covers: ["/admin/audit"],
      route: "/admin/audit",
      viewport: { width: 1180, height: 820 },
      async run({ page, visit, hardErrors }) {
        const status = await visit(page, "/admin/audit", { timeout: 180_000 });
        if (status >= 400) throw new Error(`HTTP ${status} on /admin/audit`);
        // The audit log is a deferred section: on a free instance it waits
        // behind a "Load data" prompt (OptInBlock) instead of fetching on
        // open. Open the gate the way an admin would, if it is there.
        await page.waitForFunction(
          () =>
            document.querySelector("#audit-filter") ||
            [...document.querySelectorAll("button")].some((b) =>
              /load data|تحميل البيانات/i.test(b.textContent),
            ),
          null,
          { timeout: 30_000 },
        );
        const gate = page.getByRole("button", { name: /load data|تحميل البيانات/i }).first();
        if (await gate.isVisible().catch(() => false)) {
          await gate.click();
        }
        await page.waitForSelector("#audit-filter", { timeout: 30_000 });
        await page.waitForSelector('input[type="date"]', { timeout: 30_000 });

        const measured = [];
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await page.waitForTimeout(400);
          const result = await page.evaluate(() => {
            const els = [
              ["select", document.querySelector("#audit-filter")],
              ["search", document.querySelector("form input")],
              ...[...document.querySelectorAll('input[type="date"]')].map(
                (el, i) => [`date${i}`, el],
              ),
              [
                "export",
                [...document.querySelectorAll("button")].find((b) =>
                  /Export|تصدير/.test(b.textContent),
                ),
              ],
            ].filter(([, el]) => el);
            const boxes = els.map(([label, el]) => {
              const r = el.getBoundingClientRect();
              return {
                label,
                x: r.x,
                y: r.y,
                w: r.width,
                h: r.height,
                right: r.right,
                bottom: r.bottom,
              };
            });
            const overlaps = [];
            for (let i = 0; i < boxes.length; i++) {
              for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i];
                const b = boxes[j];
                const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
                const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
                if (ox > 1 && oy > 1) overlaps.push(`${a.label}~${b.label}`);
              }
            }
            return {
              boxes: boxes.map((b) => `${b.label}:${Math.round(b.w)}x${Math.round(b.h)}@${Math.round(b.x)},${Math.round(b.y)}`),
              overlaps,
              dateWidths: boxes.filter((b) => b.label.startsWith("date")).map((b) => b.w),
              overflowX:
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
            };
          });
          if (result.overlaps.length) {
            throw new Error(
              `audit filters overlap at ${width}px: ${result.overlaps.join(", ")} (${result.boxes.join(" ")})`,
            );
          }
          if (result.overflowX > 2) {
            throw new Error(`audit page overflows horizontally by ${result.overflowX}px at ${width}px`);
          }
          if (result.dateWidths.length !== 2 || result.dateWidths.some((w) => w < 180)) {
            throw new Error(
              `audit date fields too narrow at ${width}px: ${result.dateWidths.map((w) => Math.round(w)).join(", ")}px (iPad Safari needs >=180px)`,
            );
          }
          measured.push(`${width}px [${result.boxes.join(" ")}]`);
        }

        const hard = hardErrors();
        if (hard.length) {
          throw new Error(`console errors on /admin/audit: ${hard.slice(0, 3).join(" | ")}`);
        }
        return `no overlap at ${WIDTHS.join("/")}px; ${measured.join("; ")}`;
      },
    },
  ],
};
