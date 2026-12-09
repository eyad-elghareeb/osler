/**
 * Split a translated string around one `{token}` placeholder so the caller can
 * render real elements in that slot.
 *
 * Why not `text.replace("{icon}", "")` and render the icon next to the string?
 * Because the placeholder's POSITION is part of the translation: Arabic may put
 * the icon-bearing phrase in a different place in the sentence, and the whole
 * point of the placeholder is that each language decides where the element
 * lands. Dropping the token and appending the element at the end also silently
 * duplicates whatever text follows the token.
 *
 * Returns `null` when the token is absent, so a caller can fall back to the
 * plain text instead of rendering a stray literal or nothing at all.
 */
export interface PlaceholderSplit {
  /** Text before the token. */
  before: string;
  /** Text after the token. */
  after: string;
}

export function splitOnPlaceholder(text: string, token: string): PlaceholderSplit | null {
  if (!token) return null;
  const at = text.indexOf(token);
  if (at < 0) return null;
  return {
    before: text.slice(0, at),
    after: text.slice(at + token.length),
  };
}
