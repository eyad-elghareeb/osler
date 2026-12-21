/**
 * A switch an admin turned off survives a Worker that cannot answer.
 *
 * The app has two config sources: the build bakes this instance's public config
 * into the bundle, and the Worker serves the live copy at `GET /v1/config`. The
 * baked copy is a build-time document and every engine in it reads
 * `enabled: true`; the admin's toggles live in the Worker. So when the live fetch
 * failed - a timeout, a 5xx, an offline boot - the app used the baked copy, the
 * gate opened, the loader fell back to bundled /osler-content/ packs, and a
 * student reached OSCE on an instance whose owner had removed it.
 *
 * That is the one thing "remove OSCE" promises cannot happen, and the fix is a
 * last-known-good overlay in localStorage preferred over the baked copy when the
 * live fetch fails. These two flows are its two directions, because a cache that
 * only fails closed one way is a new bug: offline must keep the switch OFF, and a
 * Worker that has come back and says ON must win over the stale local copy.
 */
import { BASE } from "../lib/harness.mjs";

const OVERLAY_KEY = "osler-config-overlay:v1";
const OFF_COPY = /this section is turned off|تم إيقاف هذا القسم|هذا القسم مغلق/i;

/** Seed the last-known-good overlay before the app boots. */
async function seedOverlay(page, overlay) {
  await page.addInitScript(
    ([key, value]) => {
      try {
        localStorage.setItem(key, value);
      } catch {}
    },
    [OVERLAY_KEY, JSON.stringify(overlay)],
  );
}

export const engineGateSpec = {
  name: "engine gate",
  role: "student",
  flows: [
    {
      name: "a disabled engine stays disabled when the Worker cannot answer",
      covers: ["/osce"],
      role: "student",
      // No `route`: the flow navigates itself, because the overlay has to be in
      // storage before the app's first boot reads the config.
      overrides: {
        "/v1/config": (route) => route.abort("failed"),
      },
      async run({ page, base }) {
        await seedOverlay(page, { engines: { osce: { enabled: false } } });
        await page.goto(`${base || BASE}/osce`, { waitUntil: "domcontentloaded", timeout: 90_000 });
        const off = page.getByText(OFF_COPY).first();
        await off.waitFor({ timeout: 45_000 });
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (/virtual patient|station|scenario/i.test(body) && !OFF_COPY.test(body)) {
          throw new Error(`the OSCE screen rendered with the live config unreachable, so a failed fetch re-enabled a disabled engine: ${body.slice(0, 200)}`);
        }
        return `live config unreachable, stored overlay said osce off, and the route refused: "${(await off.innerText()).replace(/\s+/g, " ").slice(0, 80)}"`;
      },
    },
    {
      name: "the Worker's answer beats a stale stored overlay",
      covers: ["/osce"],
      role: "student",
      overrides: {
        "/v1/config": (route) =>
          route.fulfill({ json: { engines: { osce: { enabled: true } } } }),
      },
      async run({ page, base }) {
        // The stale copy says off; the admin has since turned it back on.
        await seedOverlay(page, { engines: { osce: { enabled: false } } });
        await page.goto(`${base || BASE}/osce`, { waitUntil: "domcontentloaded", timeout: 90_000 });
        await page.waitForTimeout(3_000);
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (OFF_COPY.test(body)) {
          throw new Error(`the stored overlay kept OSCE off after the Worker said it is on, so a stale cache overrides the admin: ${body.slice(0, 200)}`);
        }
        return "stored overlay said osce off, the Worker said on, and the route opened";
      },
    },
  ],
};
