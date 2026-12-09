/**
 * Sandbox tokens for frames that render AUTHORED content.
 *
 * Article HTML and exhibit iframes are content, not app code: a content author
 * writes them, and the student's browser runs them inside the Osler app. They
 * must therefore never share the app's origin, because the refresh token lives
 * in `localStorage` (`cloud.ts`) and any frame on the same origin can read it.
 *
 * `allow-same-origin` is deliberately absent, and must stay absent. Paired with
 * `allow-scripts` it cancels the sandbox outright: the frame keeps the app's
 * origin, reaches `window.parent`, and reads the app's storage — the attribute
 * then reads like a protection while providing none. Without it the frame gets
 * an opaque origin: scripts, forms, popups, modals and fullscreen still work,
 * while cookies, `localStorage` and same-origin `fetch` do not.
 *
 * Every authored frame uses this one value so the decision lives in one place
 * and `scripts/audit-authored-frame-sandbox.mjs` can fail the build if a
 * component hardcodes a weaker one.
 */
export const AUTHORED_FRAME_SANDBOX =
  "allow-scripts allow-popups allow-forms allow-modals allow-presentation";
