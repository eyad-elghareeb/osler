#!/usr/bin/env node
/**
 * Realtime reconnect guards - `npm run test:realtime-reconnect`.
 *
 * A single browser session minted 56,189 realtime tickets during an e2e run.
 * Three defects in src/lib/osler/cloud/realtime.ts combined into that loop:
 *
 *   1. connect() had no in-flight guard. `if (!o || ws) return;` only stops a
 *      second SOCKET, and `ws` stays null until the ticket fetch resolves. In
 *      this code the defect is latent rather than reachable through the public
 *      API - connect() sets state "connecting" synchronously before its first
 *      await, so evaluate()'s state check already serialises two calls - and
 *      the guard below is therefore a regression guard, not a reproduction.
 *      It is kept because connect() is now idempotent for any future caller
 *      that reaches it by a path other than evaluate().
 *   2. evaluate() cleared the pending reconnect timer before connecting, so
 *      anything that called it during backoff - a visibilitychange, an online
 *      event, a network-info callback, or a listener reacting to the "backoff"
 *      state event - turned the wait into an immediate retry.
 *   3. scheduleReconnect() incremented `attempts` after computing the delay
 *      from it, and the mint-failure path incremented it again, so one failure
 *      advanced the backoff twice.
 *
 * This is a behavioural test, not a source scan: the module is bundled with
 * esbuild and driven in node against a fake WebSocket, fetch, document and
 * timer queue, so each defect is proven by the behaviour it produced rather
 * than by the shape of the code that produced it.
 */
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const failures = [];
const check = (ok, label, detail) => {
  if (!ok) failures.push(detail ? `${label} (${detail})` : label);
};

// ── Fake browser ──────────────────────────────────────────────────────────
const docListeners = new Map();
const timers = [];
let timerId = 1;
let fetchCalls = 0;
let fetchMode = "pending"; // "pending" | "fail" | "ok"
let pendingResolve = null;
const sockets = [];

globalThis.window = globalThis;
globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
globalThis.dispatchEvent = () => true;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.document = {
  visibilityState: "visible",
  addEventListener(type, fn) { docListeners.set(type, fn); },
  removeEventListener(type) { docListeners.delete(type); },
};
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { onLine: true, hardwareConcurrency: 8, deviceMemory: 8 },
});
globalThis.WebSocket = class FakeWebSocket {
  constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
  send() {}
  close() { this.readyState = 3; this.onclose?.(); }
};
globalThis.setTimeout = (fn, delay) => {
  const id = timerId++;
  timers.push({ id, fn, delay, cancelled: false, fired: false });
  return id;
};
globalThis.clearTimeout = (id) => {
  const t = timers.find((x) => x.id === id);
  if (t) t.cancelled = true;
};
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
globalThis.fetch = () => {
  fetchCalls += 1;
  if (fetchMode === "pending") return new Promise((resolve) => { pendingResolve = resolve; });
  if (fetchMode === "fail") return Promise.resolve({ ok: false, status: 429, json: async () => ({}) });
  return Promise.resolve({ ok: true, status: 200, json: async () => ({ ticket: "t1" }) });
};

const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

// ── Load the module ───────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "osler-rt-"));
const outfile = join(dir, "realtime.mjs");
await build({
  entryPoints: ["src/lib/osler/cloud/realtime.ts"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  outfile,
  logLevel: "silent",
});
const rt = await import(pathToFileURL(outfile).href);

const opts = {
  isEnabled: () => true,
  getApiUrl: () => "https://example.test",
  getAccessToken: () => "token",
  onSyncPoke: () => {},
  onSupportPoke: () => {},
};
const liveTimers = () => timers.filter((t) => !t.cancelled && !t.fired);

// ── 1. Concurrent calls mint once ─────────────────────────────────────────
// Two starts before the ticket fetch resolves is the shape a visibility flip
// plus an online event produces in the wild. Each used to mint its own ticket.
fetchCalls = 0;
fetchMode = "pending";
rt.startRealtime(opts);
rt.startRealtime(opts);
await flush();
check(fetchCalls === 1, "concurrent startRealtime must mint one ticket", `minted ${fetchCalls}`);
pendingResolve?.({ ok: false, status: 500, json: async () => ({}) });
await flush();
rt.stopRealtime();
timers.length = 0;

// ── 2. evaluate() during backoff must not become an immediate retry ───────
fetchCalls = 0;
fetchMode = "fail";
rt.startRealtime(opts);
await flush();
check(fetchCalls === 1, "the first failure mints once", `minted ${fetchCalls}`);
check(liveTimers().length === 1, "a failed mint schedules exactly one reconnect", `${liveTimers().length} scheduled`);
const visibility = docListeners.get("visibilitychange");
visibility?.();
await flush();
check(fetchCalls === 1, "a visibility event during backoff must not mint again", `minted ${fetchCalls}`);
check(liveTimers().length === 1, "a visibility event during backoff must leave the reconnect scheduled", `${liveTimers().length} scheduled`);
rt.stopRealtime();
timers.length = 0;

// ── 3. One failure advances the backoff once ──────────────────────────────
fetchCalls = 0;
fetchMode = "fail";
rt.startRealtime(opts);
await flush();
const delays = [];
for (let i = 0; i < 3; i += 1) {
  const pending = liveTimers().at(-1);
  if (!pending) break;
  delays.push(pending.delay);
  pending.fired = true;
  pending.fn();
  await flush();
}
check(
  delays[0] === 1000 && delays[1] === 2000 && delays[2] === 4000,
  "consecutive failures must back off 1000 -> 2000 -> 4000ms",
  `got ${delays.join(" -> ")}`,
);
rt.stopRealtime();

if (failures.length) {
  console.error(`realtime reconnect guards: ${failures.length} failure(s)`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("realtime reconnect guards: ok");
