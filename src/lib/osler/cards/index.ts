/**
 * The social card engine.
 *
 * Public surface only - the internals stay private to this folder so the
 * templates can be reshaped without touching the studio.
 */
export { CARD_PRESETS, CARD_PRESET_ORDER, type CardPreset } from "./presets";
export { CARD_PALETTES, CARD_SIZES, type CardPalette } from "./tokens";
export {
  cardFileName,
  copyCardToClipboard,
  downloadCard,
  exportCardPng,
  renderCard,
  type RenderCardOptions,
} from "./export";
export { CAPTURE_MANIFEST_URL, groupCaptures, loadCaptureLibrary } from "./captures";
export { loadCardImage, loadSpecImages } from "./images";
export { toCanvasColor } from "./color";
export {
  applyPackToSpec,
  engineChips,
  loadCardPrefill,
  type CardPrefill,
} from "./prefill";
export {
  baseSpec,
  specFromExamTop3,
  specFromProgress,
  specFromTopUsers,
  type BaseCardInput,
  type ExamTop3Input,
  type ProgressInput,
  type TopUsersInput,
} from "./builders";
export { deleteCardDraft, getCardDraft, listCardDrafts, saveCardDraft } from "./drafts";
export { cardFontStack, effectiveDirection, ensureCardFonts } from "./text";
export type {
  CaptureEntry,
  CaptureLibrary,
  CardChip,
  CardDevice,
  CardDirection,
  CardDraft,
  CardPaletteId,
  CardSizeId,
  CardSpec,
  CardStatRow,
  DeviceKind,
} from "./types";
