import { build } from "esbuild";
import { resolve } from "node:path";

const STUBS = {
  "@/components/osler/admin/admin-api": "stubs/admin-api.ts",
  "@/components/osler/admin/editors/image-upload": "stubs/image-upload.ts",
  "@/components/osler/epub-reader": "stubs/epub-reader.tsx",
  "@/components/osler/admin/image-lightbox": "stubs/image-lightbox.tsx",
  "@/components/osler/admin/content-studio/content-preview": "stubs/content-preview.tsx",
  "next/link": "stubs/next-link.tsx",
  "next/navigation": "stubs/next-navigation.ts",
};

const stubPlugin = {
  name: "stubs",
  setup(b) {
    const entries = Object.entries(STUBS).map(([spec, file]) => [spec, resolve("/tmp/h", file)]);
    b.onResolve({ filter: /.*/ }, (args) => {
      const hit = entries.find(([spec]) => args.path === spec);
      return hit ? { path: hit[1] } : null;
    });
  },
};

await build({
  entryPoints: ["/tmp/h/entry.tsx"],
  bundle: true,
  outfile: "/tmp/h/bundle.js",
  format: "iife",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  loader: { ".css": "empty", ".png": "empty", ".svg": "empty", ".woff2": "empty" },
  alias: { "@": resolve("/tmp/osler/src") },
  nodePaths: ["/tmp/osler/node_modules"],
  define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_API_URL": '""' },
  plugins: [stubPlugin],
  logLevel: "warning",
});
console.log("bundled");
