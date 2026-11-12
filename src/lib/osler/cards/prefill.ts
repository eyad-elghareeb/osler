import { getEngineMeta } from "@/lib/osler/content";
import { enabledEngines, getSiteName, getSiteTagline, loadConfig } from "@/lib/osler/config";
import { toCanvasColor } from "./color";
import type { CardChip, CardSpec } from "./types";

export interface CardPrefill {
  siteName: string;
  tagline: string;
  engines: Array<{ id: string; label: string; color: string }>;
}

/**
 * Read the instance's own data so the studio can pre-fill a card.
 *
 * Everything here is a starting point the admin edits - the site name from
 * the config and the chips from the enabled engines. The pack list is NOT
 * here: it comes from the admin export's catalog, which already knows how to
 * read the published content index without loading a single pack body.
 */
export async function loadCardPrefill(): Promise<CardPrefill> {
  await loadConfig().catch(() => undefined);

  const engines = enabledEngines().map((id) => {
    const meta = getEngineMeta(id);
    return { id, label: meta.label, color: toCanvasColor(meta.color) };
  });

  return {
    siteName: getSiteName(),
    tagline: getSiteTagline(),
    engines,
  };
}

/** One chip per enabled engine, in the engine accent colour. */
export function engineChips(engines: CardPrefill["engines"], limit = 4): CardChip[] {
  return engines.slice(0, limit).map((engine, index) => ({
    id: `chip-engine-${engine.id}-${index}`,
    label: engine.label,
    accent: engine.color,
  }));
}

/**
 * Rewrite a card around one published pack: the pack title becomes the hero
 * line and its engine becomes a chip.
 *
 * The support line is built by the caller, because it is the caller's
 * language - the engine knows nothing about the admin's UI language.
 */
export function applyPackToSpec(
  spec: CardSpec,
  pack: { uid: string; title: string; type: string; questions: number },
  engines: CardPrefill["engines"],
  formatQuestions: (count: number) => string,
): CardSpec {
  const engine = engines.find((candidate) => candidate.id === pack.type);
  const chip: CardChip = {
    id: `chip-pack-${pack.uid}`,
    label: engine?.label ?? pack.type,
    accent: engine?.color,
  };
  const others = spec.chips.filter((existing) => existing.id !== chip.id).slice(0, 3);
  return {
    ...spec,
    headline: {
      ...spec.headline,
      accent: pack.title,
      support: pack.questions > 0 ? formatQuestions(pack.questions) : spec.headline.support,
    },
    chips: [chip, ...others],
  };
}
