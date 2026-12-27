// ---------------------------------------------------------------------------
// Engine toggles, on the server.
//
// An engine is a product surface (OSCE, the QBank, the Library, videos,
// flashcards, written sets), and an instance owner can switch each one off in
// the instance config. Until now that switch was enforced in the browser only:
// the client hid the tab and skipped the manifest, while the Worker kept
// serving every pack body to anyone who asked for the URL. "Off" therefore
// meant "hidden", not "gone" — a disabled engine's content was still one
// guessed path away.
//
// These helpers let the content routes answer for a disabled engine with the
// same 404 a missing pack gets, so the switch holds at the source. They are
// pure: the parsed settings come from the isolate-level config read that
// `refreshWorkerPlan` already performs once a minute, so the gate costs no
// extra R2 read on the hot path.
// ---------------------------------------------------------------------------

/** Every engine id the config can carry, in the canonical order the admin UI
 *  uses. Keep in step with `ENGINE_PLUGIN_IDS` (+ `exam`) in
 *  `src/lib/osler/config.ts`. */
export const ENGINE_IDS = [
  "quiz",
  "bank",
  "written",
  "flashcard",
  "osce",
  "library",
  "video",
  "exam",
] as const;

export type EngineId = (typeof ENGINE_IDS)[number];

/**
 * What an engine does when the config says nothing about it.
 *
 * `exam` is the one opt-in engine: exams need the dedicated EXAMS_DB binding,
 * so an instance that never asked for them must not get them by omission. Every
 * other engine has always been on. Mirrors `DEFAULT_CONFIG.engines` in
 * `src/lib/osler/config.ts`.
 */
const DEFAULT_ENABLED: Readonly<Record<EngineId, boolean>> = {
  quiz: true,
  bank: true,
  written: true,
  flashcard: true,
  osce: true,
  library: true,
  video: true,
  exam: false,
};

export type EngineSettings = Record<EngineId, boolean>;

/**
 * Which engines a content category belongs to.
 *
 * A category is served as a whole, so it stays open while ANY engine that reads
 * it is on: `qbank` carries quiz, bank and written packs side by side, and
 * turning off written sets must not take the MCQs with it. `pdf` is library
 * content in its own folder. A category missing from this table is not gated —
 * a new category must not disappear because nobody updated the map.
 */
export const CATEGORY_ENGINES: Readonly<Record<string, readonly EngineId[]>> = {
  qbank: ["quiz", "bank", "written"],
  flashcard: ["flashcard"],
  osce: ["osce"],
  library: ["library"],
  pdf: ["library"],
  videos: ["video"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read the `engines` section into a complete id → enabled map.
 *
 * Only a literal `false` disables an engine. A missing entry, a typo'd shape or
 * a non-boolean keeps the default, because a malformed config must never be the
 * reason a whole surface vanishes.
 */
export function parseEngineSettings(raw: unknown): EngineSettings {
  const out: EngineSettings = { ...DEFAULT_ENABLED };
  if (!isRecord(raw)) return out;
  for (const id of ENGINE_IDS) {
    const entry = raw[id];
    if (isRecord(entry) && typeof entry.enabled === "boolean") out[id] = entry.enabled;
  }
  return out;
}

/**
 * The write-side twin of parseEngineSettings, for the config doors. The
 * reader keeps the default for anything it cannot use, so
 * `quiz: { enabled: "false" }` — or a typo'd engine id — saved cleanly and
 * the engine kept serving. Absent keeps each default; label/singular are
 * the client-side display overrides the same entry carries.
 */
export function validateEngineSettings(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!isRecord(raw)) return { ok: false, errors: ["engines must be an object keyed by engine id"] };
  const errors: string[] = [];
  for (const [id, entry] of Object.entries(raw)) {
    if (!(ENGINE_IDS as readonly string[]).includes(id)) {
      errors.push(`engines.${id}: unknown engine (known: ${ENGINE_IDS.join(", ")})`);
      continue;
    }
    if (!isRecord(entry)) {
      errors.push(`engines.${id} must be an object like { enabled: false }`);
      continue;
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      errors.push(`engines.${id}.enabled must be true or false`);
    }
    for (const field of ["label", "singular"] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== "string") {
        errors.push(`engines.${id}.${field} must be a string`);
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

export function engineEnabledIn(settings: EngineSettings, id: EngineId): boolean {
  return settings[id] ?? DEFAULT_ENABLED[id];
}

/** True when at least one engine behind the category is on (see CATEGORY_ENGINES). */
export function categoryEnabledIn(settings: EngineSettings, category: string): boolean {
  const engines = CATEGORY_ENGINES[category];
  if (!engines) return true;
  return engines.some((id) => engineEnabledIn(settings, id));
}
