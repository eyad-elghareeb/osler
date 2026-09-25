import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Osler runs as a fully static export (`output: "export"`).
 *
 * Architecture:
 *   - Frontend: built to `out/` and deployed to Cloudflare Pages (.pages.dev).
 *     No server runtime, no middleware, no SSR. All UI is client-rendered.
 *   - Backend: a single Cloudflare Worker (see `cloudflare/worker/`) hosts
 *     auth, sync, admin, and content endpoints. The frontend talks to it
 *     cross-origin via `cloud.apiUrl` (set in `public/osler.config.json`)
 *     or `NEXT_PUBLIC_CLOUD_API_URL` at build time.
 *
 * Notes:
 *   - `images.unoptimized = true` — Next.js Image Optimization requires a
 *     server runtime; static export must serve images as-is.
 *   - `trailingSlash = true` — Cloudflare Pages serves `/path/index.html`
 *     for `/path`, and a trailing slash keeps client-side navigation
 *     consistent with the static file layout.
 *   - The service worker is built separately by `scripts/build-sw.js`
 *     (esbuild) and emitted to `public/sw.js`. The provider loads it
 *     directly; there is no Next.js turbopack SW integration.
 */

/** Version string baked into the bundle for the admin About panel. */
function readAdminVersion(): string {
  try {
    const conf = JSON.parse(
      readFileSync(join(process.cwd(), "tauri-admin", "tauri.conf.json"), "utf8"),
    ) as { version?: string };
    return conf.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: {
    unoptimized: true,
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  compress: true,
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  // The admin About panel used to hardcode "Osler Admin v0.2.1", which went
  // stale the moment the admin app shipped a new build. tauri.conf.json is the
  // admin app's authoritative version, so bake it in at build time and let
  // the UI read one constant.
  env: {
    NEXT_PUBLIC_OSLER_VERSION: readAdminVersion(),
  },
  // Slice heavy icon/chart/animation packages so they stay out of the main
  // chunk until first use. Next tree-shakes them per-entry in dev and splits
  // them into secondary chunks in production.
  experimental: {
    optimizePackageImports: [
      "lucide-react",
      "recharts",
      "framer-motion",
      "date-fns",
      "react-markdown",
    ],
  },
};

export default nextConfig;
