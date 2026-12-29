#!/usr/bin/env node
/**
 * Scaffold and pack an Osler plugin source (offline, local files only).
 *
 *   node scripts/plugin-pack.mjs init <dir> [--id com.example.timer] [--name "Study timer"]
 *   node scripts/plugin-pack.mjs pack <manifest.json> --index <index.json> --manifest-url <github-raw-url>
 *   node scripts/plugin-pack.mjs pack <manifest.json> --print-sha
 *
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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isGithubRawUrl, validateIndex, validateManifest } from "./validate-plugin-manifest.mjs";

function help() {
  console.log(`Scaffold and pack an Osler plugin source (offline).

Usage:
  node scripts/plugin-pack.mjs init <dir> [--id com.example.timer] [--name "Study timer"]
  node scripts/plugin-pack.mjs pack <manifest.json> --index <index.json> --manifest-url <github-raw-url>
  node scripts/plugin-pack.mjs pack <manifest.json> --print-sha
  node scripts/plugin-pack.mjs --help

See docs/plugins.md (quickstart) and docs/examples/plugins/example-source/.`);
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

function init(dir, id, name) {
  if (existsSync(join(dir, "manifest.json"))) {
    console.error(`refusing to overwrite ${join(dir, "manifest.json")}`);
    return 1;
  }
  mkdirSync(dir, { recursive: true });
  const manifest = {
    $schema: "../../manifest.schema.json",
    id, version: "1.0.0", apiVersion: 1,
    name: { en: name, ar: name },
    description: {
      en: "TODO: one sentence. Arabic text is required too — replace both.",
      ar: "TODO: جملة واحدة. النص العربي مطلوب أيضًا — استبدل الاتنين.",
    },
    author: "TODO your name", license: "MIT", trust: "community",
    permissions: ["ui.page", "ui.action", "plugin.settings", "webhooks.send", "network.declared"],
    networkDomains: ["example.com"],
    offline: { mode: "online-only" },
    storageQuotaBytes: 0,
    contributes: {
      actions: [{
        id: `${id}.ping`, slot: "settings.sections",
        label: { en: "Send a test event", ar: "ابعت حدث تجريبي" },
        kind: "webhook", target: "plugin.action",
      }],
      pages: [{
        id: `${id}.page`, path: "home",
        label: { en: name, ar: name },
        blocks: [{ type: "text", body: { en: "TODO: page text.", ar: "TODO: نص الصفحة." } }],
      }],
      exporters: [],
      settings: [{
        key: "label", type: "text",
        label: { en: "Label", ar: "الاسم" }, default: "",
      }],
      webhookEvents: ["plugin.action"],
    },
  };
  const errors = validateManifest(manifest);
  if (errors.length) { console.error(errors.join("\n")); return 1; }
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(dir, "manifest.json"), manifestText);
  const sha256 = createHash("sha256").update(manifestText).digest("hex");
  writeFileSync(join(dir, "index.json"), `${JSON.stringify({
    $schema: "../../index.schema.json", version: 1,
    plugins: [{ id, version: "1.0.0", manifestUrl: "https://raw.githubusercontent.com/YOU/REPO/main/manifest.json", sha256 }],
  }, null, 2)}\n`);
  writeFileSync(join(dir, "receiver.mjs"), RECEIVER);
  writeFileSync(join(dir, "README.md"), `# ${name} (Osler plugin source)\n\nSee docs/plugins.md in the Osler repo: edit manifest.json (English AND Arabic labels, declared networkDomains), run \`npm run plugin:pack -- manifest.json --index index.json --manifest-url <raw-url>\` after every edit, push to GitHub, and share the raw index.json URL. Students add it in Settings -> Plugins -> Sources and consent to the exact manifest hash.\n`);
  console.log(`created ${dir}/manifest.json, index.json, receiver.mjs, README.md`);
  console.log("next: edit labels/domains, set the real manifestUrl with plugin:pack, push, share the raw index URL");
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
    return init(argv[1], opt("--id") ?? "com.example.my-plugin", opt("--name") ?? "My plugin");
  }
  if (argv[0] === "pack") {
    if (!argv[1]) { help(); return 2; }
    return pack(argv[1], opt("--index"), opt("--manifest-url"), argv.includes("--print-sha"));
  }
  help();
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv.slice(2));
}
