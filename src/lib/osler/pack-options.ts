/**
 * Pack options for the admin pack picker.
 *
 * A pack id is a content path prefix — `<category>/<pack>`, the first two
 * segments of a published key — and the Worker compares it exactly, so the
 * picker derives its options from the published catalog instead of asking
 * an admin to type ids from memory. Pure functions, kept out of the
 * component so they can be tested without rendering.
 */

export interface PackOption {
  /** The exact pack id the Worker judges: `qbank/2026-cardio`. */
  id: string;
  /** Human title from the published object, when one is known. */
  label: string;
  /** First path segment; the menu groups by it. */
  category: string;
}

/** Derive the pickable packs from published content objects. Several objects
 *  can share one pack (a folder of files); they collapse to one option whose
 *  label is the first title seen. Objects without a published key are not
 *  student-facing yet, so they are not sellable and stay out. */
export function packOptionsFromContent(
  items: Array<{ published_r2_key?: string | null; title: string | null }>,
): PackOption[] {
  const byId = new Map<string, PackOption>();
  for (const item of items) {
    const key = (item.published_r2_key ?? "").replace(/^content-files\//, "").replace(/^\/+/, "");
    const segments = key.split("/").filter(Boolean);
    if (segments.length < 2) continue;
    const id = `${segments[0]}/${segments[1]}`;
    if (!byId.has(id)) {
      byId.set(id, { id, label: item.title?.trim() || segments[1], category: segments[0] });
    }
  }
  return [...byId.values()].sort(
    (a, b) => a.category.localeCompare(b.category) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
  );
}

/** Merge catalog options with ids already configured somewhere, so a saved
 *  pack that is not (or no longer) in the catalog stays visible and
 *  removable instead of silently vanishing from the form. */
export function withConfiguredPacks(options: PackOption[], configured: Iterable<string>): PackOption[] {
  const known = new Set(options.map((option) => option.id));
  const extra: PackOption[] = [];
  for (const raw of configured) {
    const id = raw.trim();
    if (!id || known.has(id)) continue;
    known.add(id);
    const [category, ...rest] = id.split("/");
    extra.push({ id, label: rest.join("/") || id, category: category || id });
  }
  return extra.length ? [...options, ...extra].sort((a, b) => a.id.localeCompare(b.id)) : options;
}

