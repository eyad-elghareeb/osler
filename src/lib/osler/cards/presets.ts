import type { CardPaletteId, CardSizeId } from "./types";

/**
 * The four templates.
 *
 * A preset is the STRUCTURE of a card - its size, which device frames it
 * shows, its palette. The copy is the admin's (or the studio's localised
 * default), so nothing here is user-facing text.
 */
export interface CardPreset {
  size: CardSizeId;
  /** Device frames the template shows, back to front. */
  devices: Array<"phone" | "tablet" | "laptop">;
  palette: CardPaletteId;
  showEcg: boolean;
}

export const CARD_PRESETS: Record<CardSizeId, CardPreset> = {
  square: { size: "square", devices: ["laptop", "tablet", "phone"], palette: "brand", showEcg: true },
  slide: { size: "slide", devices: ["laptop", "tablet", "phone"], palette: "brand", showEcg: true },
  story: { size: "story", devices: ["laptop", "tablet", "phone"], palette: "brand", showEcg: true },
  link: { size: "link", devices: [], palette: "brand", showEcg: false },
};

export const CARD_PRESET_ORDER: CardSizeId[] = ["square", "slide", "story", "link"];
