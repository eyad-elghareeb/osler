/** Per-route executed-script totals from out/*.html (post-round-2 check). */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

/** The build output of the repository this script lives in. */
const outDir = process.env.OUT_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../out");
if (!fs.existsSync(outDir)) {
  console.error("out/ missing — run the build first");
  process.exit(1);
}
const routes = [
  ["login", "login/index.html"],
  ["dashboard", "index.html"],
  ["qbank", "qbank/index.html"],
  ["flashcards", "flashcards/index.html"],
  ["videos", "videos/index.html"],
  ["osce", "osce/index.html"],
  ["library", "library/index.html"],
  ["profile", "profile/index.html"],
  ["settings", "settings/index.html"],
];

function sizeOf(url) {
  const p = path.join(outDir, url.replace(/^\//, "").replace(/\?.*$/, ""));
  try {
    const raw = fs.readFileSync(p);
    return { raw: raw.length, gz: zlib.gzipSync(raw).length };
  } catch {
    return { raw: 0, gz: 0 };
  }
}

for (const [name, file] of routes) {
  const html = fs.readFileSync(path.join(outDir, file), "utf8");
  const regs = [...html.matchAll(/src="(\/_next\/static\/[^"]+\.js)"/g)].map(m => m[1]);
  const totals = { raw: 0, gz: 0 };
  for (const u of regs) {
    const s = sizeOf(u);
    totals.raw += s.raw;
    totals.gz += s.gz;
  }
  console.log(name.padEnd(12), regs.length, "scripts", ((totals.gz / 1024) | 0) + "KB gzip");
}
