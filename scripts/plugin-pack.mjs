#!/usr/bin/env node
/**
 * Scaffold and pack an Osler plugin source (offline, local files only).
 *
 *   node scripts/plugin-pack.mjs init <name> [--id com.example.timer] [--name "Study timer"] [--surface all|page|search|context-menu|dashboard|navigation|quiz-theme|progress|webhook|question|flashcard|article|command-palette|notes|video|plan]
 *   node scripts/plugin-pack.mjs pack <plugin-folder|manifest.json> --index <index.json> --manifest-url <github-raw-url>
 *   node scripts/plugin-pack.mjs pack <plugin-folder|manifest.json> --zip <plugin.zip> [--readme README.md] [--license LICENSE]
 *   node scripts/plugin-pack.mjs pack <plugin-folder|manifest.json> --print-sha
 *
 * One structure for every plugin, official or community: a folder whose
 * root is the installable package (manifest.json + README.md + optional
 * LICENSE — exactly what the drag-and-drop ZIP carries; see
 * plugins/_host/local-package.ts). `init <name>` scaffolds
 * plugins/<name>/ (a path with a slash is used as-is). `pack` takes the
 * folder itself and zips the package files from its root, leaving any
 * src/ host code, index.json and receiver.mjs out of the ZIP.
 * `init` writes manifest.json + index.json + README.md + receiver.mjs into a
 * new directory (refuses to overwrite). `pack` validates the manifest,
 * recomputes the SHA-256 of its exact bytes, and upserts the index entry
 * (id/version/manifestUrl/sha256) — the step makers otherwise do by hand
 * and get wrong after every edit. It never fetches or pushes anything:
 * publishing is `git push` to your own GitHub repo, then students add the
 * raw index URL. See docs/plugins.md.
 *
 * Exit codes: 0 ok, 1 invalid/refused, 2 usage error.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isGithubRawUrl, validateIndex, validateManifest } from "./validate-plugin-manifest.mjs";

function help() {
  console.log(`Scaffold and pack an Osler plugin source (offline).

Usage:
  node scripts/plugin-pack.mjs init <name> [--id com.example.timer] [--name "Study timer"] [--surface all|page|search|context-menu|dashboard|navigation|quiz-theme|progress|webhook|question|flashcard|article|command-palette|notes|video|plan]
  node scripts/plugin-pack.mjs pack <plugin-folder|manifest.json> --index <index.json> --manifest-url <github-raw-url>
  node scripts/plugin-pack.mjs pack <plugin-folder|manifest.json> --zip <plugin.zip> [--readme README.md] [--license LICENSE]
  node scripts/plugin-pack.mjs pack <plugin-folder|manifest.json> --print-sha
  node scripts/plugin-pack.mjs --help

See docs/plugins.md (quickstart) and plugins/sample/.`);
}

const RECEIVER = `#!/usr/bin/env node
// Minimal Osler webhook receiver: verifies the HMAC signature over
// "<timestamp>.<rawBody>" with the secret shown once at webhook creation.
// Run: OSLER_WEBHOOK_SECRET=... node receiver.mjs   (listens on :8788)
// Expose it over public HTTPS (your own host / tunnel) and paste that URL
// into Settings -> Plugins -> your plugin -> Webhooks.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.OSLER_WEBHOOK_SECRET;
if (!secret) { console.error("set OSLER_WEBHOOK_SECRET"); process.exit(2); }

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const timestamp = req.headers["x-osler-timestamp"] ?? "";
    const given = String(req.headers["x-osler-signature"] ?? "").replace(/^sha256=/, "");
    const expected = createHmac("sha256", secret).update(\`\${timestamp}.\${raw}\`).digest("base64url");
    const ok = given.length === expected.length
      && timingSafeEqual(Buffer.from(given), Buffer.from(expected))
      && Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
    if (!ok) { res.writeHead(401).end("bad signature"); return; }
    const body = JSON.parse(raw);
    console.log(req.headers["x-osler-event"], body.id, body.data);
    // TODO: your logic. Answer 2xx fast; Osler retries non-2xx up to 5 times.
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
}).listen(8788, () => console.log("listening on http://127.0.0.1:8788"));
`;

function init(dir, id, name, surfaces = ["all"]) {
  // $schema points at the repo schemas when the folder lives in this repo
  // (plugins/<name>/ -> ../_schema/); outside it, keep the old guess.
  const schemaRel = relative(resolve(dir), resolve("plugins/_schema")).split("\\").join("/");
  const schemaDir = schemaRel.startsWith("..") && !resolve(dir).startsWith(resolve(".")) ? "../../" : schemaRel;
  if (existsSync(join(dir, "manifest.json"))) {
    console.error(`refusing to overwrite ${join(dir, "manifest.json")}`);
    return 1;
  }
  mkdirSync(dir, { recursive: true });
  const L = (en, ar) => ({ en, ar });
  const want = (surface) => surfaces.includes("all") || surfaces.includes(surface);
  const permissions = new Set(["ui.page", "ui.action", "plugin.settings"]);
  const actions = [{
    id: `${id}.open-page`, slot: "settings.sections",
    label: L(`Open ${name}`, `افتح ${name}`), kind: "page", target: `${id}.page`,
  }];
  const contributes = {
    actions,
    pages: [{
      id: `${id}.page`, path: "home", label: L(name, name),
      ...(want("navigation") ? { navigation: true } : {}),
      blocks: [{ type: "text", body: L("TODO: page text.", "TODO: نص الصفحة.") }],
    }],
    exporters: [],
    settings: [{
      key: "label", type: "text",
      label: L("Label", "الاسم"), default: "",
    }],
    webhookEvents: [],
    searchItems: [],
    dashboardCards: [],
    quizThemes: [],
  };
  if (want("navigation")) permissions.add("ui.navigation");
  if (want("search")) {
    permissions.add("ui.search");
    contributes.searchItems.push({
      id: `${id}.search`, label: L(name, name),
      description: L(`Open ${name}`, `افتح ${name}`),
      keywords: { en: ["todo"], ar: ["مثال"] },
      actionId: `${id}.open-page`,
    });
  }
  if (want("webhook") || want("context-menu")) {
    permissions.add("webhooks.send"); permissions.add("network.declared");
    contributes.webhookEvents.push("plugin.action");
    actions.push({
      id: `${id}.ping`, slot: "settings.sections",
      label: L("Send a test event", "ابعت حدث تجريبي"),
      kind: "webhook", target: "plugin.action",
    });
  }
  if (want("context-menu")) {
    permissions.add("ui.contextMenu"); permissions.add("ui.contextSelection");
    actions.push({
      id: `${id}.send-selection`, slot: "context.menu",
      label: L(`Send selection to ${name}`, `ابعت التحديد لـ ${name}`),
      kind: "webhook", target: "plugin.action",
    });
  }
  if (want("dashboard")) {
    permissions.add("ui.dashboard");
    if (want("progress")) permissions.add("progress.read");
    contributes.dashboardCards.push({
      id: `${id}.card`, title: L(name, name),
      body: L("TODO: card text.", "TODO: نص الكارت."),
      ...(want("progress") ? { source: "progress-summary" } : {}),
      actionId: `${id}.open-page`,
    });
  }
  if (want("progress")) {
    permissions.add("progress.read"); permissions.add("progress.write");
    permissions.add("ui.contextMenu");
    actions.push({
      id: `${id}.flag-question`, slot: "context.menu",
      label: L("Flag this question", "علّم على السؤال ده"),
      kind: "progress", target: "flag",
    });
  }
  // Contextual action surfaces: one page action per slot, each with
  // its own permission. Question/flashcard actions render only after
  // the answer is revealed / the card is flipped, never in exams.
  for (const [surface, slot, permission] of [
    ["question", "question.actions", "ui.questionActions"],
    ["flashcard", "flashcard.actions", "ui.flashcardActions"],
    ["article", "lesson.toolbar", "ui.lessonToolbar"],
    ["command-palette", "command.palette", "ui.commandPalette"],
    ["notes", "notes.actions", "ui.notesActions"],
    ["video", "video.toolbar", "ui.videoToolbar"],
    ["plan", "plan.actions", "ui.planActions"],
  ]) {
    if (!want(surface)) continue;
    permissions.add(permission);
    actions.push({
      id: `${id}.${surface}`, slot,
      label: L(`Open ${name}`, `افتح ${name}`),
      kind: "page", target: `${id}.page`,
    });
  }
  if (want("quiz-theme")) {
    permissions.add("ui.quizTheme");
    contributes.quizThemes.push({
      id: `${id}.calm`, label: L("Calm focus", "تركيز هادي"),
      description: L("Soft green layout, comfortable density.", "تخطيط أخضر هادي وكثافة مريحة."),
      base: "urworld",
      tokens: {
        background: { l: 0.97, c: 0.02, h: 150 },
        surface: { l: 1, c: 0, h: 0 },
        text: { l: 0.25, c: 0.03, h: 150 },
        mutedText: { l: 0.45, c: 0.03, h: 150 },
        accent: { l: 0.45, c: 0.12, h: 150 },
        border: { l: 0.85, c: 0.03, h: 150 },
        correct: { l: 0.5, c: 0.14, h: 150 },
        incorrect: { l: 0.5, c: 0.18, h: 25 },
      },
      layout: {
        density: "comfortable", choices: "stacked", width: "standard",
        header: "standard", font: "sans", radius: "large",
      },
    });
  }
  const manifest = {
    $schema: `${schemaDir}/manifest.schema.json`,
    id, version: "1.0.0", apiVersion: 1,
    name: L(name, name),
    description: L(
      "TODO: one sentence. Arabic text is required too — replace both.",
      "TODO: جملة واحدة. النص العربي مطلوب أيضًا — استبدل الاتنين.",
    ),
    author: "TODO your name", license: "MIT", trust: "community",
    permissions: [...permissions],
    networkDomains: permissions.has("network.declared") ? ["example.com"] : [],
    offline: { mode: "online-only" },
    storageQuotaBytes: 0,
    contributes,
  };
  const errors = validateManifest(manifest);
  if (errors.length) { console.error(errors.join("\n")); return 1; }
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(dir, "manifest.json"), manifestText);
  const sha256 = createHash("sha256").update(manifestText).digest("hex");
  writeFileSync(join(dir, "index.json"), `${JSON.stringify({
    $schema: `${schemaDir}/index.schema.json`, version: 1,
    plugins: [{ id, version: "1.0.0", manifestUrl: "https://raw.githubusercontent.com/YOU/REPO/main/manifest.json", sha256 }],
  }, null, 2)}\n`);
  writeFileSync(join(dir, "receiver.mjs"), RECEIVER);
  writeFileSync(join(dir, "README.md"), `# ${name} (Osler plugin)\n\nGuide: docs/plugin-authoring.md in the Osler repo (contract: docs/plugins.md).\n\nEdit manifest.json (English AND Arabic labels, declared networkDomains, minimal permissions), then either:\n\n- Local ZIP: \`npm run plugin:pack -- manifest.json --zip ${id}.zip --readme README.md\` and share the .zip — students drop it in Settings -> Plugins and review before installing.\n- GitHub source: \`npm run plugin:pack -- manifest.json --index index.json --manifest-url <raw-url>\` after every edit, push, and share the raw index.json URL.\n`);
  console.log(`created ${dir}/manifest.json, index.json, receiver.mjs, README.md`);
  console.log("next: edit labels/domains, validate, then pack --zip for a local file or set the real manifestUrl and push for a GitHub source");
  return 0;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
/** Stored (uncompressed) ZIP with exactly the allowlisted entries. */
export function buildPluginZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

function packZip(manifestPath, zipPath, readmePath, licensePath) {
  let manifestBytes; let manifest;
  try {
    manifestBytes = readFileSync(manifestPath);
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    console.error(`cannot read/parse manifest: ${error.message}`);
    return 1;
  }
  const errors = validateManifest(manifest);
  if (errors.length) { console.error(errors.map((e) => `FAIL ${e}`).join("\n")); return 1; }
  const entries = [{ name: "manifest.json", data: manifestBytes }];
  for (const [path, name] of [[readmePath, "README.md"], [licensePath, "LICENSE"]]) {
    if (!path) continue;
    try {
      entries.push({ name, data: readFileSync(path) });
    } catch (error) {
      console.error(`cannot read ${path}: ${error.message}`);
      return 1;
    }
  }
  const zip = buildPluginZip(entries);
  if (zip.length > 512 * 1024) {
    console.error(`package is ${zip.length} bytes; the local-install limit is 512 KiB`);
    return 1;
  }
  writeFileSync(zipPath, zip);
  console.log(`packed ${manifest.id} ${manifest.version} -> ${zipPath} (${entries.map((e) => e.name).join(", ")})`);
  console.log("students drop this file in Settings -> Plugins and review before installing");
  return 0;
}

function pack(manifestPath, indexPath, manifestUrl, printSha) {
  let bytes; let manifest;
  try {
    bytes = readFileSync(manifestPath);
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    console.error(`cannot read/parse manifest: ${error.message}`);
    return 1;
  }
  const errors = validateManifest(manifest);
  if (errors.length) { console.error(errors.map((e) => `FAIL ${e}`).join("\n")); return 1; }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (printSha) { console.log(sha256); return 0; }
  if (!indexPath || !manifestUrl) {
    console.error("usage: plugin-pack.mjs pack <manifest.json> --index <index.json> --manifest-url <github-raw-url>");
    return 2;
  }
  if (!isGithubRawUrl(manifestUrl)) {
    console.error("manifest-url must be https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>");
    return 1;
  }
  let index = { version: 1, plugins: [] };
  if (existsSync(indexPath)) {
    try { index = JSON.parse(readFileSync(indexPath, "utf8")); }
    catch (error) { console.error(`cannot parse index: ${error.message}`); return 1; }
    if (!index || index.version !== 1 || !Array.isArray(index.plugins)) {
      console.error("index must be {version:1, plugins:[...]}");
      return 1;
    }
  }
  const entry = { id: manifest.id, version: manifest.version, manifestUrl, sha256 };
  const at = index.plugins.findIndex((e) => e && e.id === manifest.id);
  if (at >= 0) index.plugins[at] = entry; else index.plugins.push(entry);
  const indexErrors = validateIndex(index, manifest, bytes);
  if (indexErrors.length) { console.error(indexErrors.map((e) => `FAIL ${e}`).join("\n")); return 1; }
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  console.log(`packed ${manifest.id} ${manifest.version} sha256=${sha256} -> ${indexPath}`);
  return 0;
}

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h") || !argv.length) { help(); return argv.length ? 0 : 2; }
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv[0] === "init") {
    if (!argv[1]) { help(); return 2; }
    // Bare name -> plugins/<name>/, the one folder per plugin. A path
    // (contains a slash) is used as given, for scaffolding elsewhere.
    const dir = argv[1].includes("/") ? argv[1] : join("plugins", argv[1]);
    const surface = opt("--surface") ?? "all";
    const known = ["all", "page", "search", "context-menu", "dashboard", "navigation", "quiz-theme", "progress", "webhook", "question", "flashcard", "article", "command-palette", "notes", "video", "plan"];
    if (!known.includes(surface)) {
      console.error(`--surface must be one of ${known.join(", ")}`);
      return 2;
    }
    return init(dir, opt("--id") ?? "com.example.my-plugin", opt("--name") ?? "My plugin", [surface]);
  }
  if (argv[0] === "pack") {
    if (!argv[1]) { help(); return 2; }
    // Folder = package root: manifest.json/README.md/LICENSE at its root
    // are the ZIP; src/, index.json, receiver.mjs stay out. A manifest
    // path still works exactly as before.
    let manifestPath = argv[1];
    let readme = opt("--readme");
    let license = opt("--license");
    try {
      if (statSync(argv[1]).isDirectory()) {
        manifestPath = join(argv[1], "manifest.json");
        if (!readme && existsSync(join(argv[1], "README.md"))) readme = join(argv[1], "README.md");
        if (!license && existsSync(join(argv[1], "LICENSE"))) license = join(argv[1], "LICENSE");
      }
    } catch { /* missing path: pack/packZip report it */ }
    if (opt("--zip")) return packZip(manifestPath, opt("--zip"), readme, license);
    return pack(manifestPath, opt("--index") ?? (manifestPath !== argv[1] && existsSync(join(argv[1], "index.json")) ? join(argv[1], "index.json") : undefined), opt("--manifest-url"), argv.includes("--print-sha"));
  }
  help();
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv.slice(2));
}
