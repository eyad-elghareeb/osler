/**
 * Build identity for the Osler admin surface.
 *
 * `NEXT_PUBLIC_OSLER_VERSION` is injected by `next.config.ts`, which reads
 * `tauri-admin/tauri.conf.json` — the admin desktop app's own version, and the
 * number an admin actually reports when something looks wrong. Inlining the
 * string here meant the About panel lied after every release.
 */

export const APP_VERSION: string = process.env.NEXT_PUBLIC_OSLER_VERSION || "0.0.0";
