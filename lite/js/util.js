/**
 * Osler Lite — small shared helpers.
 */

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * A count that is safe to interpolate into HTML. Manifest fields are
 * authored/imported data, not numbers the client computed: a
 * `questionCount` carrying markup (`<img onerror=…>`) reached the hub's
 * innerHTML unescaped because it was "numeric". Anything that is not a
 * finite non-negative number reads as 0.
 */
export function safeCount(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** `mm:ss`, or `h:mm:ss` past an hour. */
export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/** `42s` / `1m 12s`. */
export function formatMs(ms) {
  if (ms == null) return "—";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/** A short relative date ("2h ago", "3d ago"). */
export function relativeTime(ts) {
  if (!ts) return "";
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

/** Fire a vibration pattern, respecting the platform's capabilities. */
export function haptic(pattern = "light") {
  try {
    if (typeof navigator === "undefined" || !navigator.vibrate) return;
    const patterns = {
      light: 10,
      selection: 8,
      success: [12, 40, 18],
      error: [18, 60, 18],
      warning: [14, 50, 14],
    };
    navigator.vibrate(patterns[pattern] ?? 10);
  } catch {
    /* ignore */
  }
}

/** Fisher–Yates shuffle. */
export function shuffle(items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** A short unique id. */
export function uid(prefix = "s") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
