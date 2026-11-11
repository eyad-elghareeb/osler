/**
 * Osler Lite — themes.
 *
 * The lite client ships ONLY the two built-in base themes: `dark` (the
 * default) and `light`. The full app's 14 custom palettes are deliberately
 * not ported here — the lite build is a study surface, not a theming
 * showcase, and every palette is another set of tokens to audit.
 *
 * The token values live in `css/tokens.css`, copied verbatim from
 * `src/app/globals.css`.
 */

export const BASE_THEMES = [
  { id: "dark", name: "Dark", variant: "dark" },
  { id: "light", name: "Light", variant: "light" },
];

export const ALL_THEMES = BASE_THEMES;

/**
 * Apply a theme id to <html>. The base themes are expressed by the `.dark`
 * and `.light` classes, exactly as in the host app.
 */
export function applyTheme(id) {
  const theme = BASE_THEMES.find((t) => t.id === id) ?? BASE_THEMES[0];
  const root = document.documentElement;
  root.classList.remove("dark", "light");
  root.classList.add(theme.variant);
  root.dataset.theme = theme.id;
  return theme;
}

/** The theme that follows `id` in the two-theme cycle. */
export function nextTheme(id) {
  return id === "dark" ? "light" : "dark";
}
