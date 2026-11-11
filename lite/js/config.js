/**
 * Osler Lite — static configuration.
 *
 * The lite client talks to the SAME Cloudflare Worker the full app uses.
 * Only the read-only, CDN-cacheable routes are touched:
 *   GET /v1/content-version
 *   GET /v1/content-manifests/<category>/manifest.json
 *   GET /v1/content/<category>/<pack file>
 *
 * Override the base URL at runtime with `?api=https://…` — handy when
 * pointing the prototype at a local worker (`npm run dev:worker`).
 */

const DEFAULT_API_BASE = "https://osler-cloud.eyad-elghareeb.workers.dev";

/** The port `scripts/mock-api.mjs` listens on by default. */
export const LOCAL_PROXY_PORT = 8898;

/**
 * Resolve the worker origin: query override → localStorage → a local
 * default when the page is served from localhost → the live worker.
 *
 * The local default matters: the worker pins CORS to a single
 * `ALLOWED_ORIGIN` and answers every other browser origin with
 * `403 Origin is not allowed`. A page served from `localhost` therefore
 * cannot read the live worker directly — it goes through
 * `scripts/mock-api.mjs`, which forwards server-side.
 */
function resolveApiBase() {
  try {
    const fromQuery = new URLSearchParams(location.search).get("api");
    if (fromQuery) return fromQuery.replace(/\/$/, "");
  } catch {
    /* ignore */
  }
  try {
    const saved = localStorage.getItem("osler-lite:api-base");
    if (saved) return saved.replace(/\/$/, "");
  } catch {
    /* ignore */
  }
  const isLocal = ["localhost", "127.0.0.1", "::1"].includes(location.hostname);
  return isLocal ? `http://127.0.0.1:${LOCAL_PROXY_PORT}` : DEFAULT_API_BASE;
}

export const API_BASE = resolveApiBase();

/** The content category this client reads. Q-Bank packs live under `qbank`. */
export const CATEGORY = "qbank";

/** How long a cached content-version stamp is trusted (ms). */
export const VERSION_TTL_MS = 3 * 60 * 1000;

/** Engine metadata — mirrors ENGINE_META in `@/lib/osler/content.ts`. */
export const ENGINE_META = {
  quiz: { label: "Quiz", color: "oklch(0.62 0.16 250)", icon: "clipboard-check" },
  bank: { label: "Bank", color: "oklch(0.58 0.14 245)", icon: "book-open" },
  written: { label: "Written", color: "oklch(0.78 0.16 80)", icon: "pen-tool" },
  mixed: { label: "Mixed", color: "oklch(0.65 0.16 260)", icon: "layers" },
};

export function engineMeta(type) {
  return ENGINE_META[type] ?? ENGINE_META.quiz;
}

/** Answer letters — Latin for English packs, Arabic for Arabic packs. */
export const LATIN_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
export const ARABIC_LETTERS = ["أ", "ب", "ج", "د", "ه", "و", "ز", "ح", "ط", "ي"];

/** The letter chip for option `index` (0-based). */
export function choiceLetter(index, lang) {
  const set = lang === "ar" ? ARABIC_LETTERS : LATIN_LETTERS;
  return set[index] ?? String(index + 1);
}

/** Default session settings, persisted under `osler-lite:settings`. */
export const DEFAULT_SETTINGS = {
  theme: "dark",
  mode: "tutor",
  order: "sequential",
  scrolling: true,
  explanationMode: "split",
  fontSize: 17,
};
