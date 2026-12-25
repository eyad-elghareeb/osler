// ---------------------------------------------------------------------------
// Realtime sync pokes (part of the opt-in cloud sync).
//
// A single WebSocket to the Worker's /v1/realtime endpoint that receives tiny
// "your other device pushed — pull now" frames, so cross-device sync
// converges in seconds. The socket carries no sync data — a poke just
// triggers the normal HTTP pull in cloud.ts, so the idempotent merge/409
// machinery stays authoritative. There is no polling fallback: pulls happen
// on pokes, local pushes, foregrounding, or a manual "Sync Now".
//
// Free-tier economics (mirrors the worker's UserSyncHub):
//   - The socket is only open while the app is visible and online; a hidden
//     tab closes it and reopening re-evaluates from scratch.
//   - Heartbeats are client-initiated "ping" frames answered at the edge by
//     setWebSocketAutoResponse — they keep the connection alive without
//     waking or billing the hub.
//   - Auth: browsers can't set an Authorization header on a WS upgrade, so a
//     60-second ticket is minted first (POST /v1/realtime/ticket) and passed
//     as a query param.
//   - Everything degrades silently: unsupported, Data Saver, or repeated
//     failures just leave sync to pushes + foreground pulls (and Sync Now).
// ---------------------------------------------------------------------------

import { readNetworkInfo, subscribeNetworkInfo } from "@/lib/osler/native";
import { randomId } from "@/lib/osler/random";
import { isConstrainedDevice, subscribeLowPowerMode } from "@/lib/osler/performance";
import { scopedPath } from "@/lib/osler/scope-path";

const HEARTBEAT_MS = 45_000;
// If no frame (pong or poke) arrives within this window the edge silently
// dropped us — recycle the socket instead of half-listening forever.
const PONG_TIMEOUT_MS = 100_000;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const MAX_POKE_KINDS = 32;

export type RealtimeState = "off" | "connecting" | "open" | "backoff";

/** Window event fired on every state transition (detail: { state }). */
export const REALTIME_STATE_EVENT = "osler-realtime-state";

interface RealtimeOptions {
  isEnabled: () => boolean;
  getApiUrl: () => string | null;
  getAccessToken: () => string | null;
  /** Called with the SYNC_KIND names the hub says changed on the server, so
   *  the sync loop can pull exactly those kinds instead of HEADing first. */
  onSyncPoke: (kinds: string[]) => void;
  /** Called when an admin changes one of the user's support threads. */
  onSupportPoke: (threadId: string) => void;
  /** Called when an exam changed server-side (grades released, exam
   *  converted). The listener re-pulls the exam list + notifications. */
  onExamPoke?: (examId: string) => void;
  /** Called when a publish bumps the content version. The listener drops its
   *  cached stamp so the next hub load refetches manifests right away. */
  onContentPoke?: (version: string) => void;
}

let opts: RealtimeOptions | null = null;
let ws: WebSocket | null = null;
let state: RealtimeState = "off";
let attempts = 0;
let intentionalClose = false;
let lastPongAt = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
/** A ticket mint is in flight. `ws` cannot stand in for this: it stays null
 *  until the fetch resolves, so concurrent calls would each mint a ticket. */
let connecting = false;
let unsubNetwork: (() => void) | null = null;
let unsubLowPower: (() => void) | null = null;
let bound = false;

/** Stable per-tab connection id — lets the hub skip the socket that caused a
 *  push (it just wrote that data locally; it doesn't need to pull it). */
export function getRealtimeConnId(): string {
  if (!connId) connId = randomId();
  return connId;
}
let connId = "";

export function getRealtimeState(): RealtimeState {
  return state;
}

function setState(next: RealtimeState): void {
  if (state === next) return;
  state = next;
  try {
    window.dispatchEvent(new CustomEvent(REALTIME_STATE_EVENT, { detail: { state: next } }));
  } catch { /* ignore */ }
}

function shouldConnect(): boolean {
  if (!opts || typeof WebSocket === "undefined") return false;
  if (!opts.isEnabled()) return false;
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  if (!opts.getApiUrl() || !opts.getAccessToken()) return false;
  // Honor the user's Data Saver: the socket is a convenience, not a need.
  if (readNetworkInfo().saveData || isConstrainedDevice()) return false;
  return true;
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const delay = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts, 5), RETRY_MAX_MS);
  attempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    evaluate();
  }, delay);
}

function finishClose(): void {
  const deliberate = intentionalClose;
  intentionalClose = false;
  stopHeartbeat();
  ws = null;
  if (deliberate) {
    setState("off");
  } else {
    setState("backoff");
    scheduleReconnect();
  }
}

/** Close the live socket. `deliberate` (suspend/disable/stop) lands in "off";
 *  abnormal closes land in "backoff" and schedule a reconnect. */
function closeSocket(deliberate: boolean): void {
  intentionalClose = deliberate;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const sock = ws;
  if (!sock) {
    finishClose();
    return;
  }
  if (sock.readyState === WebSocket.CONNECTING) {
    // A race window leaves sockets in CONNECTING state here (tab hidden
    // right after connect started, suspend mid-handshake). Browsers log
    // "WebSocket is closed before the connection is established" whenever
    // close() hits one, so abandon it instead: fully detach it from the
    // module and let its own open event shut it down once the handshake
    // completes (closing from OPEN is console-clean). finishClose runs
    // NOW so state and reconnect eligibility are consistent immediately —
    // the orphan self-destructs in the background.
    sock.onmessage = null;
    sock.onerror = null;
    sock.onclose = null;
    sock.onopen = () => {
      try { sock.close(1000, "osler-realtime"); } catch { /* ignore */ }
    };
    finishClose();
    return;
  }
  try {
    sock.close(1000, "osler-realtime");
  } catch { /* already closed */ }
  if (sock.readyState === WebSocket.CLOSED) finishClose();
}

async function connect(): Promise<void> {
  const o = opts;
  if (!o || ws || connecting) return;
  const apiUrl = o.getApiUrl()?.replace(/\/$/, "");
  const token = o.getAccessToken();
  if (!apiUrl || !token) return;
  connecting = true;
  setState("connecting");
  let ticket: string;
  try {
    const res = await fetch(`${apiUrl}${scopedPath("/v1/realtime/ticket")}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      // A hung mint must not wedge the module in "connecting" until the next
      // visibility flip — bound it and let the backoff path recover.
      ...(typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal: AbortSignal.timeout(10_000) } : {}),
    });
    if (!res.ok) throw new Error(`ticket ${res.status}`);
    const body = await res.json() as { ticket?: unknown };
    if (typeof body.ticket !== "string" || !body.ticket) throw new Error("no ticket");
    ticket = body.ticket;
  } catch {
    // Mint failed (offline, rate-limited, dead session). Back off — the sync
    // loop owns auth expiry; we just stop hammering the endpoint. The attempt
    // count is advanced by scheduleReconnect alone: incrementing here too made
    // one failure advance the backoff twice.
    connecting = false;
    setState("backoff");
    scheduleReconnect();
    return;
  }
  connecting = false;
  // The tab may have been hidden / disabled while the ticket was in flight.
  if (!opts || !shouldConnect()) {
    setState("off");
    return;
  }
  if (ws) return;
  try {
    const sock = new WebSocket(`${apiUrl.replace(/^http/, "ws")}/v1/realtime?ticket=${encodeURIComponent(ticket)}&conn=${encodeURIComponent(getRealtimeConnId())}`);
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      attempts = 0;
      lastPongAt = Date.now();
      setState("open");
      stopHeartbeat();
      heartbeatTimer = setInterval(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastPongAt > PONG_TIMEOUT_MS) {
          closeSocket(false);
          return;
        }
        try { ws.send("ping"); } catch { /* onclose follows */ }
      }, HEARTBEAT_MS);
    };
    sock.onmessage = (event) => {
      if (ws !== sock) return;
      lastPongAt = Date.now();
      if (typeof event.data !== "string") return;
      try {
        const frame = JSON.parse(event.data) as { t?: unknown; kinds?: unknown; threadId?: unknown; examId?: unknown; version?: unknown };
        if (frame?.t === "sync" && Array.isArray(frame.kinds)) {
          const kinds = frame.kinds.filter((k): k is string => typeof k === "string").slice(0, MAX_POKE_KINDS);
          if (kinds.length > 0) o.onSyncPoke(kinds);
        } else if (frame?.t === "support" && typeof frame.threadId === "string" && frame.threadId) {
          o.onSupportPoke(frame.threadId);
        } else if (frame?.t === "exam" && typeof frame.examId === "string" && frame.examId) {
          o.onExamPoke?.(frame.examId);
        } else if (frame?.t === "content" && typeof frame.version === "string" && frame.version) {
          o.onContentPoke?.(frame.version);
        }
      } catch { /* non-JSON frame ("pong" heartbeat or junk) */ }
    };
    sock.onclose = () => {
      if (ws === sock) finishClose();
    };
    sock.onerror = () => { /* onclose always follows */ };
  } catch {
    connecting = false;
    ws = null;
    setState("backoff");
    scheduleReconnect();
  }
}

function evaluate(): void {
  if (shouldConnect()) {
    if (!ws && (state === "off" || state === "backoff")) {
      // A scheduled reconnect owns the wait. Cancelling it here turned every
      // connectivity event - a visibilitychange, an online event, a network
      // callback, or a listener reacting to the "backoff" state event - into an
      // immediate retry, which is how one 429 became a mint loop.
      if (reconnectTimer) return;
      void connect();
    }
  } else if (ws || state !== "off") {
    closeSocket(true);
  }
}

const onVisibility = () => evaluate();
const onOnline = () => evaluate();

/** Wire the module to app lifecycle. Safe to call again (rebinds options). */
export function startRealtime(options: RealtimeOptions): void {
  if (typeof window === "undefined") return;
  opts = options;
  if (!bound) {
    bound = true;
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    unsubNetwork = subscribeNetworkInfo(onOnline);
    unsubLowPower = subscribeLowPowerMode(onOnline);
  }
  evaluate();
}

/** Full teardown — listeners unbound, socket closed, timers cleared. */
export function stopRealtime(): void {
  opts = null;
  attempts = 0;
  closeSocket(true);
  if (bound) {
    bound = false;
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("online", onOnline);
  }
  if (unsubNetwork) {
    unsubNetwork();
    unsubNetwork = null;
  }
  if (unsubLowPower) {
    unsubLowPower();
    unsubLowPower = null;
  }
  setState("off");
}
