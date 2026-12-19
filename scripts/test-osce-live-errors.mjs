/**
 * Gemini Live failures must reach the user on both paths.
 *
 * Google rejects a bad key by CLOSING the socket, not by sending an error
 * frame, so the toast added for the frame path alone never fired for the most
 * common failure. This drives a fake socket through close-with-reason,
 * error-frame and normal-close and checks what the user is told.
 *
 * Checks the real reporting module, plus a source assertion that
 * osce-studio.tsx's handlers go through it (a correct helper nobody calls is
 * exactly the bug this fixes).
 *
 * Run: npm run test:osce-live-errors
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".osce-live-errors-build";

let mod = null;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/osce/live-errors.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent" });
  mod = require(path.resolve(DIR, "live-errors.js"));
} catch (e) {
  console.log("  FAIL module missing or unbuildable:", String(e.message).split("\n")[0]);
} finally {
  fs.rmSync(DIR, { recursive: true, force: true });
}

let failures = 0;
const check = (n, c, d) => {
  if (c) console.log(`  ok   ${n}`);
  else {
    failures++;
    console.log(`  FAIL ${n}${d ? " :: " + d : ""}`);
  }
};

/** Fake UI: records the toast and the banner exactly as the component would show them. */
function makeUi() {
  const ui = { toasts: [], banners: [], tCalls: [] };
  ui.toastError = (title, description) => ui.toasts.push({ title, description });
  ui.setBanner = (message) => ui.banners.push(message);
  ui.t = (key, params) => {
    ui.tCalls.push(key);
    return params ? `${key}(${JSON.stringify(params)})` : key;
  };
  return ui;
}

const LIVE_ERROR_KEY = "osce.session.voice.liveError";
const LIVE_ERROR_DESC_KEY = "osce.session.voice.liveErrorDesc";
const DISCONNECTED_KEY = "osce.error.liveDisconnected";

/** A fake socket wired the way the studio wires the real one. */
function fakeSocket() {
  const sock = { onopen: null, onmessage: null, onerror: null, onclose: null, sent: [], closed: false };
  sock.send = (m) => sock.sent.push(m);
  sock.close = () => {
    sock.closed = true;
    // The browser reports a user-initiated close as 1000.
    sock.onclose?.({ code: 1000, reason: "" });
  };
  return sock;
}

/** Drive a message frame through the socket exactly as onmessage would. */
function deliver(sock, frame) {
  sock.onmessage?.({ data: JSON.stringify(frame) });
}

// 1. close with a reason (a rejected key): toast AND banner
{
  const ui = makeUi();
  const sock = fakeSocket();
  let reported = null;
  sock.onclose = (ev) => {
    reported = mod ? mod.reportLiveClose(ui, ev) : "module missing";
  };
  sock.onclose({ code: 1006, reason: "" });
  check("close 1006: toast shown", ui.toasts.length === 1, JSON.stringify(ui.toasts));
  check("close 1006: toast title is the Live error title", ui.toasts[0]?.title === LIVE_ERROR_KEY, ui.toasts[0]?.title);
  check("close 1006: toast description names the failure", /Network or auth failure/.test(ui.toasts[0]?.description ?? ""), ui.toasts[0]?.description);
  check("close 1006: banner still shows the disconnected wording", (ui.banners[0] ?? "").startsWith(DISCONNECTED_KEY), ui.banners[0]);
  check("close 1006: banner and toast do not repeat the same sentence", ui.banners[0] !== ui.toasts[0]?.description);
  check("close 1006: reported as a failure", reported === true, String(reported));
}

// 2. close carrying a structured error JSON in the reason field
{
  const ui = makeUi();
  const sock = fakeSocket();
  sock.onclose = (ev) => mod?.reportLiveClose(ui, ev);
  sock.onclose({ code: 1007, reason: JSON.stringify({ error: { code: 401, message: "API key not valid. Please pass a valid API key." } }) });
  check("close with JSON reason: toast shows the extracted message",
    ui.toasts[0]?.description === "API key not valid. Please pass a valid API key.", ui.toasts[0]?.description);
  check("close with JSON reason: banner carries the same reason", /API key not valid/.test(ui.banners[0] ?? ""), ui.banners[0]);
}

// 3. error frame: same toast as the close path
{
  const ui = makeUi();
  const sock = fakeSocket();
  sock.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    if (data.error) mod?.reportLiveErrorFrame(ui, data.error);
  };
  deliver(sock, { error: { code: 400, message: "Request contains an invalid argument." } });
  check("error frame: toast shown", ui.toasts.length === 1, JSON.stringify(ui.toasts));
  check("error frame: toast title matches the close path", ui.toasts[0]?.title === LIVE_ERROR_KEY);
  check("error frame: toast description is the frame message",
    ui.toasts[0]?.description === "Request contains an invalid argument.", ui.toasts[0]?.description);
  check("error frame: banner shows the frame message, not the disconnected wording",
    ui.banners[0] === "Request contains an invalid argument.", ui.banners[0]);
}

// 4. an error frame with no message falls back to the generic description
{
  const ui = makeUi();
  mod?.reportLiveErrorFrame(ui, {});
  check("error frame without a message: generic description used", ui.toasts[0]?.description === LIVE_ERROR_DESC_KEY, ui.toasts[0]?.description);
}

// 5. the two paths build the toast identically
{
  const uiClose = makeUi();
  mod?.reportLiveClose(uiClose, { code: 1006, reason: "boom" });
  const uiFrame = makeUi();
  mod?.reportLiveErrorFrame(uiFrame, "boom");
  check("same toast shape on both paths",
    JSON.stringify(uiClose.toasts[0]) === JSON.stringify(uiFrame.toasts[0]),
    `${JSON.stringify(uiClose.toasts[0])} vs ${JSON.stringify(uiFrame.toasts[0])}`);
}

// 6. normal closes stay silent
for (const code of [1000, 1001]) {
  const ui = makeUi();
  const sock = fakeSocket();
  let reported = "unset";
  sock.onclose = (ev) => {
    reported = mod ? mod.reportLiveClose(ui, ev) : "module missing";
  };
  sock.onclose({ code, reason: "" });
  check(`close ${code} (normal): no toast`, ui.toasts.length === 0, JSON.stringify(ui.toasts));
  check(`close ${code} (normal): no banner`, ui.banners.length === 0, JSON.stringify(ui.banners));
  check(`close ${code} (normal): reported as not a failure`, reported === false, String(reported));
}
{
  // A user-initiated stop that carries a reason string is still a normal stop.
  const ui = makeUi();
  mod?.reportLiveClose(ui, { code: 1000, reason: "user hung up" });
  check("close 1000 with a reason: still silent", ui.toasts.length === 0 && ui.banners.length === 0);
}

// 7. the component actually routes both handlers through the module
{
  const src = fs.readFileSync("src/components/osler/osce-studio/index.tsx", "utf8");
  const onclose = src.slice(src.indexOf("ws.onclose = (ev: CloseEvent)"));
  const closeBody = onclose.slice(0, onclose.indexOf("function stopGeminiLive"));
  check("wiring: onclose reports through reportLiveClose", closeBody.includes("reportLiveClose("));
  check("wiring: onclose no longer sets the banner inline", !closeBody.includes('t("osce.error.liveDisconnected"'));
  check("wiring: onclose no longer builds its own toast", !closeBody.includes("toast({"));
  const errFrame = src.slice(src.indexOf("if (data.error)"), src.indexOf("const sc = data.serverContent"));
  check("wiring: error frame reports through reportLiveErrorFrame", errFrame.includes("reportLiveErrorFrame("));
  check("wiring: error frame no longer calls toast directly", !errFrame.includes("toast({"));
  check("wiring: the module owns the toast title string", !src.includes('title: t("osce.session.voice.liveError")'));
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
