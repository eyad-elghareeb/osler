import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { publicConfig } from "./cloudflare/worker/src/public-config";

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
 * Config: `public/osler.config.json` is the instance's ADMIN document, and the
 * site never serves it. `readBundledPublicConfig()` below projects it onto the
 * public schema (`cloudflare/worker/src/public-config-fields.json`, the same
 * allowlist the Worker answers `/v1/config` with) and bakes that into the
 * bundle; `scripts/strip-public-config.mjs` then removes the raw file from
 * `out/`, so `GET /osler.config.json` is a 404 on a deployed instance. When
 * `cloud.enabled` is on, the Worker's live config (R2 `_osler.config.json`,
 * admin-only) overlays the baked copy at runtime.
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
// The desktop app's version, read from its manifest. It used to come from the
// Tauri app's tauri.conf.json inside a try/catch that fell back to "0.0.0":
// when that file went away the About panel would have shipped "0.0.0" and
// nothing would have gone red. A missing or unreadable version is a broken
// build now, not a quiet placeholder.
function readAppVersion(): string {
  const manifest = readFileSync(
    join(process.cwd(), "native-instance-manager", "Cargo.toml"),
    "utf8",
  );
  const match = /^version = "(\d+\.\d+\.\d+)"/m.exec(manifest);
  if (!match) {
    throw new Error(
      "native-instance-manager/Cargo.toml has no plain version line, so the app version cannot be baked in.",
    );
  }
  return match[1];
}

/**
 * The public projection of the instance config, as a JSON string for the
 * bundle.
 *
 * This is the only path by which the instance config reaches the browser. The
 * projection drops every admin-only section (`worker`, `wizard`, `$comment`,
 * and anything added later), so a privileged key in the admin document cannot
 * ride the bundle out. A missing or unreadable file yields `{}`, which the
 * loader merges over `DEFAULT_CONFIG` — the same degradation the old runtime
 * fetch had.
 */
function readBundledPublicConfig(): string {
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), "public", "osler.config.json"), "utf8")) as unknown;
    return JSON.stringify(publicConfig(raw) ?? {});
  } catch {
    return "{}";
  }
}
const nextConfig: NextConfig = {
  // The UI suite boots its own dev server; without a separate build directory
  // it writes the repo's .next, and a later tsc --noEmit then type-checks the
  // generated Next types and reports hundreds of unrelated errors. The suite
  // sets this to .next-e2e, which .gitignore already covers.
  distDir: process.env.OSLER_DIST_DIR || ".next",
  output: "export",
  trailingSlash: true,
  images: {
    unoptimized: true,
  },
  reactStrictMode: false,
  compress: true,
  poweredByHeader: false,
  // Dev only. Next blocks cross-origin requests to dev assets and to the HMR
  // socket unless the request's Origin hostname is `localhost`, a `localhost`
  // subdomain, or the host the dev server was started with. Reaching the dev
  // server as 127.0.0.1, [::1], 0.0.0.0 or a LAN address therefore never
  // hydrates (the boot gate sits on "Still loading…") and the HMR socket is
  // refused. Entries are hostnames only: no scheme, no port.
  // For a LAN or tunnel host add it through OSLER_DEV_ORIGINS, comma separated,
  // e.g. OSLER_DEV_ORIGINS="192.168.1.20,my-box.local". Next cannot wildcard
  // an IP address, so the list has to name the host.
  allowedDevOrigins: [
    "127.0.0.1",
    "[::1]",
    "0.0.0.0",
    ...(process.env.OSLER_DEV_ORIGINS ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
  ],
  productionBrowserSourceMaps: false,
  // The About panel used to hardcode a version, which went stale the moment the
  // app shipped a new build. The app's manifest is the authoritative version,
  // so bake it in at build time and let the UI read one constant.
  env: {
    NEXT_PUBLIC_OSLER_VERSION: readAppVersion(),
    NEXT_PUBLIC_OSLER_CONFIG: readBundledPublicConfig(),
  },
  // Slice heavy icon/chart/animation packages so they stay out of the main
  // chunk until first use. Next tree-shakes them per-entry in dev and splits
  // them into secondary chunks in production.
  experimental: {
    optimizePackageImports: [
      "lucide-react",
      "recharts",
      "framer-motion",
      "react-markdown",
    ],
  },
};

export default nextConfig;
