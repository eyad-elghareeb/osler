/**
 * Dashboard section layout — which cards the dashboard shows, in what order.
 *
 * The layout is edited in Settings → Dashboard and rendered by the
 * dashboard itself; both read the same account-scoped settings value
 * (`dashboard-layout-v1`, synced like every other setting), so the
 * arrangement follows the account across devices and never leaks to the
 * next account on a shared device.
 *
 * Five sections ship visible. The rest are opt-in cards the student adds
 * from Settings: they start hidden, and a layout saved before they existed
 * keeps them hidden too — a new card must never appear on a dashboard the
 * student already arranged.
 */

export const DASH_DEFAULT_SECTIONS = ["stats", "streak", "insights", "quick", "recent"] as const;
export const DASH_EXTRA_SECTIONS = ["due", "weak", "exams", "notes", "weekly"] as const;
export const DASH_SECTIONS = [...DASH_DEFAULT_SECTIONS, ...DASH_EXTRA_SECTIONS] as const;

export type BuiltinDashSection = (typeof DASH_SECTIONS)[number];
/** Plugin dashboard cards join the same layout as `plugin:<pluginId>:<cardId>`
 *  sections. They are opt-in extras: a card the stored layout never named
 *  starts hidden and is never auto-added to the dashboard — the student
 *  shows it from Settings -> Dashboard, then can reorder/hide it here. */
export type DashSection = BuiltinDashSection | `plugin:${string}`;

export function pluginDashSectionId(pluginId: string, cardId: string): DashSection {
  return `plugin:${pluginId}:${cardId}`;
}
export function isPluginDashSection(id: string): id is `plugin:${string}` {
  return /^plugin:[a-z0-9][a-z0-9._-]{2,127}:[a-z0-9][a-z0-9._-]{2,127}$/.test(id);
}

/** Card width on the dashboard grid: S = third, M = half, L = full row.
 *  Phones always render full width; the size only bites from `md` up, so
 *  the same saved order reads the same on every device. */
export type DashSize = "s" | "m" | "l";
export const DASH_SIZES = ["s", "m", "l"] as const;

export interface DashLayout {
  order: DashSection[];
  hidden: Set<DashSection>;
  sizes: Partial<Record<DashSection, DashSize>>;
}

export function isDashExtraSection(id: DashSection): boolean {
  return (DASH_EXTRA_SECTIONS as readonly string[]).includes(id) || isPluginDashSection(id);
}

export function defaultDashLayout(): DashLayout {
  return { order: [...DASH_SECTIONS], hidden: new Set<DashSection>(DASH_EXTRA_SECTIONS), sizes: {} };
}

/**
 * Parse the stored layout. Unknown or duplicated ids are dropped, sections
 * the stored value predates are appended at the end — default sections
 * visible, opt-in cards hidden — and a corrupt value falls back to the
 * default layout rather than an empty dashboard.
 */
export function parseDashLayout(raw: string | null): DashLayout {
  const order: DashSection[] = [];
  const hidden = new Set<DashSection>();
  let parsed: { order?: unknown; hidden?: unknown; sizes?: unknown } | null = null;
  try {
    parsed = raw ? (JSON.parse(raw) as { order?: unknown; hidden?: unknown; sizes?: unknown }) : null;
  } catch { /* a corrupt layout falls back to the default order */ }
  if (Array.isArray(parsed?.order)) {
    for (const id of parsed.order) {
      if (typeof id === "string"
        && ((DASH_SECTIONS as readonly string[]).includes(id) || isPluginDashSection(id))
        && !order.includes(id as DashSection)) {
        order.push(id as DashSection);
      }
    }
  }
  if (Array.isArray(parsed?.hidden)) {
    for (const id of parsed.hidden) {
      if (typeof id === "string"
        && ((DASH_SECTIONS as readonly string[]).includes(id) || isPluginDashSection(id))) {
        hidden.add(id as DashSection);
      }
    }
  }
  const sizes: Partial<Record<DashSection, DashSize>> = {};
  if (parsed?.sizes && typeof parsed.sizes === "object" && !Array.isArray(parsed.sizes)) {
    for (const [id, size] of Object.entries(parsed.sizes as Record<string, unknown>)) {
      if (((DASH_SECTIONS as readonly string[]).includes(id) || isPluginDashSection(id))
        && (DASH_SIZES as readonly string[]).includes(size as string) && size !== "l") {
        sizes[id as DashSection] = size as DashSize;
      }
    }
  }
  for (const id of DASH_SECTIONS) {
    if (!order.includes(id)) {
      order.push(id);
      // A section missing from the stored order was never chosen: default
      // sections show (that is what a pre-customize dashboard looked like),
      // opt-in cards stay hidden until the student adds them in Settings.
      if (isDashExtraSection(id)) hidden.add(id);
    }
  }
  return { order, hidden, sizes };
}

export function serializeDashLayout(layout: DashLayout): string {
  return JSON.stringify({ order: layout.order, hidden: [...layout.hidden], sizes: layout.sizes });
}
