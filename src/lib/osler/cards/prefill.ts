import { flattenTree, getEngineMeta, loadCategoryTrees } from "@/lib/osler/content";
import { enabledEngines, getSiteName, getSiteTagline, loadConfig } from "@/lib/osler/config";
import { toCanvasColor } from "./color";
import type { CardChip, CardSpec } from "./types";

/** A published pack the admin can announce on a card. */
export interface CardPackOption {
  uid: string;
  title: string;
  engine: string;
  questions: number;
}

export interface CardPrefill {
  siteName: string;
  tagline: string;
  packs: CardPackOption[];
  engines: Array<{ id: string; label: string; color: string }>;
}

/**
 * Read the instance's own data so the studio can pre-fill a card.
 *
 * Everything here is a starting point the admin edits - the site name from
 * the config, the chips from the enabled engines, the pack list from the
 * published content index.
 */
export async function loadCardPrefill(): Promise<CardPrefill> {
  await loadConfig().catch(() => undefined);
  const trees = await loadCategoryTrees().catch(() => ({}));

  const packs: CardPackOption[] = [];
  for (const nodes of Object.values(trees)) {
    for (const node of flattenTree(nodes)) {
      packs.push({
        uid: node.uid,
        title: node.title,
        engine: node.type,
        questions: node.questionCount ?? node.itemCount ?? 0,
      });
    }
  }
  packs.sort((a, b) => b.questions - a.questions);

  const engines = enabledEngines().map((id) => {
    const meta = getEngineMeta(id);
    return { id, label: meta.label, color: toCanvasColor(meta.color) };
  });

  return {
    siteName: getSiteName(),
    tagline: getSiteTagline(),
    packs,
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
 */
export function applyPackToSpec(
  spec: CardSpec,
  pack: CardPackOption,
  engines: CardPrefill["engines"],
): CardSpec {
  const engine = engines.find((candidate) => candidate.id === pack.engine);
  const chip: CardChip = {
    id: `chip-pack-${pack.uid}`,
    label: engine?.label ?? pack.engine,
    accent: engine?.color,
  };
  const others = spec.chips.filter((existing) => existing.id !== chip.id).slice(0, 3);
  return {
    ...spec,
    headline: {
      ...spec.headline,
      accent: pack.title,
      support: pack.questions > 0 ? `${pack.questions} questions` : spec.headline.support,
    },
    chips: [chip, ...others],
  };
}
