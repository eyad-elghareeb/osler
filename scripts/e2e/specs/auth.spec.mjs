/**
 * Signing in, signing out, and who gets in at all.
 *
 * The `signin` flow in `scripts/e2e/run.mjs` proves the credential submit
 * reaches the Worker and the session persists. These flows widen that to the
 * ways a real visitor arrives and leaves: a wrong password, guest entry, a
 * protected route while signed out, and signing out from the profile menu.
 * Each one is a way the app can look right and strand someone.
 */
import { BASE, SESSION_KEY, escapeRe } from "../lib/harness.mjs";
import { assertDialogOrigin, dialogLocator } from "../lib/dialogs.mjs";

const LOCAL_SESSION_KEY = "osler-local-session";

/** The login screen's own wait: the field exists before React attaches to it. */
async function waitForLoginReady(page) {
  await page.waitForSelector("#username", { timeout: 90_000 });
  await page.waitForTimeout(1_500);
}

async function signIn(page, username, password) {
  await page.fill("#username", username);
  await page.locator('input[type="password"]').first().fill(password);
  const submit = page.getByRole("button", { name: /^\s*(sign in|تسجيل الدخول)\s*$/i });
  if (await submit.count()) await submit.first().click();
  else await page.locator('form button[type="submit"]').last().click();
}

const signedIn = async (page) => {
  await page.waitForFunction((key) => Boolean(sessionStorage.getItem(key)), SESSION_KEY, { timeout: 30_000 });
  return page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)), SESSION_KEY);
};

export const authSpec = {
  name: "auth",
  role: "student",
  flows: [
    {
      name: "a returning student signs in and lands on the dashboard",
      covers: ["/login", "/"],
      signedOut: true,
      route: "/login",
      async run({ page, waitForText }) {
        await page.goto(`${BASE}/login/`, { waitUntil: "domcontentloaded" });
        await waitForLoginReady(page);
        await signIn(page, "student", "correct horse battery");
        const session = await signedIn(page);
        if (session.token !== "ui-token-student") throw new Error(`wrong token stored: ${JSON.stringify(session).slice(0, 120)}`);
        // A credential submit that also leaves a local profile behind is the
        // bug the original flow exists for; it must not come back through the
        // other entry points either.
        const local = await page.evaluate((key) => sessionStorage.getItem(key), LOCAL_SESSION_KEY);
        if (local) throw new Error(`a local profile was created alongside the account: ${local}`);
        const text = await waitForText(page, /good morning|good afternoon|good evening|welcome back|صباح/i, { timeout: 30_000 });
        return `session stored, dashboard shown (${text.length} chars)`;
      },
    },
    {
      name: "a wrong password says so and keeps the form",
      covers: ["/login"],
      signedOut: true,
      route: "/login",
      overrides: {
        "/auth/login": (route) => route.fulfill({ status: 401, json: { error: "invalid_credentials" } }),
      },
      async run({ page }) {
        await page.goto(`${BASE}/login/`, { waitUntil: "domcontentloaded" });
        await waitForLoginReady(page);
        await signIn(page, "student", "wrong password");
        // Assert the ELEMENT, not guessed words. The form's notice is a
        // FormNotice with tone="error", which renders role="alert" and
        // aria-live="assertive" (ui-primitives/states.tsx). The old check
        // searched the page for "no match|invalid|incorrect|wrong|failed" and
        // the app says "No account matches that username/email and password" -
        // so a screen that worked exactly as designed failed a word list, and
        // the report read as "a refused sign-in shows nothing".
        // Not .first() unfiltered: Next's route announcer is an empty
        // role="alert" that can sit earlier in the DOM, so waitFor resolved
        // on it instantly and innerText read "" while the real notice was
        // on screen (CI 160421915006). The notice is the alert with text.
        const alert = page.getByRole("alert").filter({ hasText: /\S/ }).first();
        const appeared = await alert.waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
        if (!appeared) {
          const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          throw new Error(`a refused sign-in showed no role="alert" notice anywhere on the form: ${text.slice(0, 300)}`);
        }
        const message = (await alert.innerText()).replace(/\s+/g, " ").trim();
        if (!message) throw new Error("the alert appeared with no text");
        // The form has to stay: an error that dismisses the form looks like a
        // sign-in that worked and then went nowhere.
        const field = page.locator("#username");
        if (!(await field.count()) || !(await field.isVisible())) throw new Error("the login form was dismissed after a refused sign-in");
        const session = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY);
        if (session) throw new Error("a session was stored for a refused sign-in");
        return `error shown ("${message.slice(0, 60)}"), form kept, no session`;
      },
    },
    {
      name: "a guest enters with a display name and no account",
      covers: ["/login", "/"],
      signedOut: true,
      route: "/login",
      async run({ page, waitForText }) {
        await page.goto(`${BASE}/login/`, { waitUntil: "domcontentloaded" });
        await waitForLoginReady(page);
        await page.getByRole("button", { name: /continue as guest|متابعة كضيف/i }).first().click();
        const dialog = dialogLocator(page);
        try {
          await dialog.first().waitFor({ timeout: 15_000 });
        } catch {
          // the assertion below names the absence in its own words
        }
        await assertDialogOrigin(dialog, "the guest name dialog");
        const name = dialog.locator("input").first();
        await name.fill("Guest Eyad");
        await dialog.getByRole("button", { name: /^\s*(continue|متابعة)\s*$/i }).first().click();
        await waitForText(page, /good morning|good afternoon|good evening|welcome back|صباح/i, { timeout: 30_000 });
        const stored = await page.evaluate((key) => sessionStorage.getItem(key) ?? localStorage.getItem(key), LOCAL_SESSION_KEY);
        if (stored !== "Guest Eyad") throw new Error(`guest name not stored: ${stored}`);
        const cloud = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY);
        if (cloud) throw new Error("guest entry created an account session");
        return "guest session stored, dashboard shown";
      },
    },
    {
      name: "signing out clears the session even when the revoke never answers",
      covers: ["/settings", "/login"],
      role: "admin",
      route: "/",
      overrides: {
        // A stalled revoke is the offline and captive-portal case: the request
        // is held open and never answered.
        "/auth/logout": () => new Promise(() => {}),
      },
      async run({ page }) {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
        const profile = page.getByRole("button", { name: new RegExp(`(${escapeRe("profile")}|EY)`, "i") }).first();
        await profile.waitFor({ timeout: 45_000 });
        await profile.click();
        const signOut = page.getByRole("menuitem", { name: /sign out|تسجيل الخروج/i }).first();
        const fallback = page.getByRole("button", { name: /sign out|تسجيل الخروج/i }).first();
        const target = (await signOut.count()) ? signOut : fallback;
        await target.waitFor({ timeout: 10_000 });
        await target.click();
        await page.waitForFunction(() => location.pathname.includes("/login"), null, { timeout: 15_000 }).catch(() => {});
        const session = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY);
        if (session) throw new Error(`a stalled revoke left the bearer in storage: the tab stays signed in until it closes | writes: ${JSON.stringify(await page.evaluate(() => window.__sessionWrites || []))}`);
        return "session cleared without waiting for the revoke";
      },
    },
    {
      name: "a signed-out visitor asking for a screen is sent to the login page",
      covers: ["/qbank", "/login"],
      signedOut: true,
      route: "/qbank",
      async run({ page }) {
        await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => location.pathname.includes("/login"), null, { timeout: 30_000 }).catch(() => {});
        const url = page.url();
        if (!url.includes("/login")) throw new Error(`a signed-out visitor reached ${url}`);
        // And the page it asked for is remembered, or signing in drops them on
        // the dashboard with the thing they wanted still unfound.
        if (!/next=/.test(url)) throw new Error(`the redirect forgot where it was going: ${url}`);
        await waitForLoginReady(page);
        return url.replace(/^https?:\/\/[^/]+/, "");
      },
    },
    {
      name: "signing out from the profile menu clears the session",
      covers: ["/settings", "/login"],
      role: "admin",
      route: "/",
      async run({ page }) {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
        const profile = page.getByRole("button", { name: new RegExp(`(${escapeRe("profile")}|EY)`, "i") }).first();
        await profile.waitFor({ timeout: 45_000 });
        await profile.click();
        const signOut = page.getByRole("menuitem", { name: /sign out|تسجيل الخروج/i }).first();
        const fallback = page.getByRole("button", { name: /sign out|تسجيل الخروج/i }).first();
        const target = (await signOut.count()) ? signOut : fallback;
        await target.waitFor({ timeout: 10_000 });
        await target.click();
        await page.waitForFunction(() => location.pathname.includes("/login"), null, { timeout: 30_000 }).catch(() => {});
        if (!page.url().includes("/login")) throw new Error(`still on ${page.url()} after signing out`);
        // No polling: at the moment the login page is showing, the stored
        // session must already be gone. Waiting would pass on code where a
        // reload in that window signs the user straight back in.
        const session = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY);
        if (session) throw new Error(`the cloud session survived signing out: the login page is showing while the bearer is still in storage | writes: ${JSON.stringify(await page.evaluate(() => window.__sessionWrites || []))}`);
        return "session cleared, back on the login screen";
      },
    },
  ],
};
