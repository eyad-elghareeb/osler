/**
 * The settings each pen keeps for itself.
 *
 * Size, colour, opacity and the pressure and tilt switches belong to the tool,
 * not to the reader: a highlighter the student made wide and yellow has to
 * still be wide and yellow the next time they pick it up, whatever the pen was
 * set to in between.
 *
 * These are preferences, so they are stored as one settings record, not as
 * annotation records. That is the whole point of the split: the annotations
 * sync merges record by record with newest-wins, and a preferences blob riding
 * inside it would either be resurrected by an old device or would outrank a
 * stroke. Kept apart, a restore or a sync merge cannot touch a single stroke
 * by changing a pen, and the pens still travel with the student's settings.
 */

export type AnnotationToolId = "pen" | "chisel" | "mono" | "marker" | "pencil";

export const ANNOTATION_TOOL_IDS: AnnotationToolId[] = ["pen", "chisel", "mono", "marker", "pencil"];

export interface ToolSettings {
  /** The ink colour, as a hex string. */
  colour: string;
  /** 1, 2 or 3: the three sizes in the panel. */
  size: number;
  /** 0.1–1. */
  opacity: number;
  /** Whether the pen's pressure changes the width of the stroke it records. */
  pressure: boolean;
  /** Kept so a record written by an older build still parses. Nothing records
   *  tilt any more: the outline the pen draws with cannot carry it (see the
   *  note on strokeOutline in ink-geometry.ts), and a switch that stores an
   *  angle no renderer reads is worse than no switch. */
  tilt: boolean;
  /** The chisel nib's angle, in radians. Only the chisel reads it. */
  nibAngle: number;
}

/** Where the record lives. A settings key, so it syncs with the rest of the
 *  student's preferences and never enters the annotations store. */
export const TOOL_SETTINGS_KEY = "annotations:tools:v1";

export const DEFAULT_TOOL_SETTINGS: Record<AnnotationToolId, ToolSettings> = {
  // The round pen is the one that starts in the hand. Constant width,
  // settled: pressure never thins a stroke, so the line is the weight
  // picked. Full opacity, because a translucent pen reads as a lighter
  // one whatever width it draws.
  pen: { colour: "#2f6fed", size: 2, opacity: 1, pressure: false, tilt: false, nibAngle: Math.PI / 4 },
  chisel: { colour: "#1f2329", size: 2, opacity: 0.9, pressure: false, tilt: false, nibAngle: Math.PI / 4 },
  mono: { colour: "#1f2329", size: 2, opacity: 1, pressure: false, tilt: false, nibAngle: Math.PI / 4 },
  marker: { colour: "#f2b01e", size: 3, opacity: 0.45, pressure: false, tilt: false, nibAngle: Math.PI / 4 },
  pencil: { colour: "#1f2329", size: 1, opacity: 0.75, pressure: false, tilt: false, nibAngle: Math.PI / 4 },
};

/** The shape of the stored record, so a migration can run exactly once.
 *  2 is the pen that matches the reference ink: full opacity, and no tilt. */
const TOOL_SETTINGS_VERSION = 3;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function readOne(raw: unknown, fallback: ToolSettings): ToolSettings {
  const record = (raw && typeof raw === "object" ? raw : {}) as Partial<ToolSettings>;
  return {
    colour:
      typeof record.colour === "string" && /^#[0-9a-f]{6}$/i.test(record.colour)
        ? record.colour
        : fallback.colour,
    size: typeof record.size === "number" && Number.isFinite(record.size)
      ? clamp(Math.round(record.size), 1, 3)
      : fallback.size,
    opacity: typeof record.opacity === "number" && Number.isFinite(record.opacity)
      ? clamp(record.opacity, 0.1, 1)
      : fallback.opacity,
    pressure: typeof record.pressure === "boolean" ? record.pressure : fallback.pressure,
    tilt: typeof record.tilt === "boolean" ? record.tilt : fallback.tilt,
    nibAngle: typeof record.nibAngle === "number" && Number.isFinite(record.nibAngle)
      ? clamp(record.nibAngle, (15 * Math.PI) / 180, (75 * Math.PI) / 180)
      : fallback.nibAngle,
  };
}

/** Whatever was stored, made into a complete set: a record written by an older
 *  build, a hand-edited file or a partly corrupt one fills its gaps from the
 *  defaults instead of leaving a tool with no colour. */
export function normaliseToolSettings(raw: unknown): Record<AnnotationToolId, ToolSettings> {
  const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = {} as Record<AnnotationToolId, ToolSettings>;
  for (const id of ANNOTATION_TOOL_IDS) {
    out[id] = readOne(record[id], DEFAULT_TOOL_SETTINGS[id]);
  }
  return out;
}

/** Read the stored pens from the raw settings value. Whatever was stored, made
 *  into a complete set: a record written by an older build, a hand-edited file
 *  or a partly corrupt one fills its gaps from the defaults instead of leaving
 *  a tool with no colour. */
export function readToolSettings(raw: string | null): Record<AnnotationToolId, ToolSettings> {
  if (!raw) return normaliseToolSettings(null);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return normaliseToolSettings(null);
  }
  const settings = normaliseToolSettings(parsed);
  const version = parsed && typeof parsed === "object" ? (parsed as { v?: unknown }).v : undefined;
  if (version === TOOL_SETTINGS_VERSION) return settings;
  // A record written before v2 carries the old pen: a stored 0.9 would outrank
  // the new default for ever, so the reader would keep the lighter pen however
  // the defaults change. Only the untouched 0.9 is moved; a pen the student has
  // dimmed below it is their own choice and is left alone.
  if (settings.pen.opacity === 0.9) settings.pen.opacity = 1;
  // Nothing records tilt any more, so no pen should claim to.
  for (const id of ANNOTATION_TOOL_IDS) settings[id].tilt = false;
  // Constant width (v3): a stored pressure switch from before must not
  // resurrect thinning the student no longer has a control for.
  for (const id of ANNOTATION_TOOL_IDS) settings[id].pressure = false;
  return settings;
}

/** The value written back to the settings store. */
export function serialiseToolSettings(map: Record<AnnotationToolId, ToolSettings>): string {
  return JSON.stringify({ ...map, v: TOOL_SETTINGS_VERSION });
}
