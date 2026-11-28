/** Placeholder i18n key for each view's search input.
 *
 * Lives on its own so the app shell can read one constant without pulling the
 * full search index (articles, content, videos, storage) into the global
 * first-load graph. The actual search panel is lazy-loaded.
 */
export const VIEW_PLACEHOLDER_KEY: Record<string, string> = {
  dashboard: "search.globalPlaceholder",
  learn: "search.placeholder.learn",
  library: "search.placeholder.library",
  qbank: "search.placeholder.qbank",
  flashcards: "search.placeholder.flashcards",
  osce: "search.placeholder.osce",
  videos: "search.placeholder.videos",
  profile: "search.placeholder.profile",
  settings: "search.placeholder.settings",
  notes: "search.placeholder.notes",
};
