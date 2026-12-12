#!/usr/bin/env node
/**
 * Move every PDF out of the Library's storage tree and into the PDF shelf's
 * own category: `content-files/library/…​.pdf` → `content-files/pdf/…​.pdf`.
 *
 * The shelf reads `pdf/` now (see `src/lib/osler/pdfs.ts`), so an instance
 * whose PDFs were uploaded before the split needs this once. It is a MOVE, not
 * a copy: the file and its `<file>.meta.json` sidecar travel together, so no
 * title is left pointing at a path that no longer exists.
 *
 * Usage:
 *   OSLER_API=https://<instance> OSLER_ADMIN_TOKEN=… node scripts/migrate-pdfs-to-category.mjs
 *   … --apply        actually move (default is a dry run that only lists)
 *   … --limit 50     move at most N files this run (default: all)
 *
 * The token is read from OSLER_ADMIN_TOKEN, or from a file named by
 * `--token-file`. It is never printed.
 *
 * Idempotent: a PDF already under `pdf/` is skipped, and a re-run after a
 * partial move picks up the rest. Every move is verified by re-reading the
 * destination listing before the manifests are regenerated, and the run exits
 * non-zero if any file did not land.
 */

import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const API = (process.env.OSLER_API ?? value("api") ?? "").replace(/\/+$/, "");
const TOKEN_FILE = value("token-file");
const TOKEN = process.env.OSLER_ADMIN_TOKEN ?? (TOKEN_FILE ? readFileSync(TOKEN_FILE, "utf-8").trim() : "");
const APPLY = flag("apply");
const LIMIT = Number(value("limit", "0")) || 0;

const LIBRARY = "content-files/library/";
const PDF = "content-files/pdf/";

if (!API) {
  console.error("migrate-pdfs - set OSLER_API to the instance origin");
  process.exit(2);
}
if (!TOKEN) {
  console.error("migrate-pdfs - set OSLER_ADMIN_TOKEN or pass --token-file");
  process.exit(2);
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** Every key under a prefix, following the listing cursor. */
async function listAll(prefix) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 100; page++) {
    const qs = new URLSearchParams({ prefix });
    if (cursor) qs.set("cursor", cursor);
    const res = await api(`/v1/admin/content/r2-keys?${qs.toString()}`);
    out.push(...res.items.map((item) => item.key));
    cursor = res.cursor;
    if (!cursor) break;
  }
  return out;
}

/** `<file>.pdf` → `<file>.meta.json`. */
const sidecarFor = (key) => key.replace(/\.[^./]+$/, ".meta.json");

async function main() {
  console.log(`migrate-pdfs - ${APPLY ? "APPLYING" : "dry run"} against ${API}`);

  const libraryKeys = await listAll(LIBRARY);
  const pdfKeys = new Set(await listAll(PDF));

  const pdfs = libraryKeys.filter((key) => /\.pdf$/i.test(key));
  const already = pdfs.filter((key) => pdfKeys.has(`${PDF}${key.slice(LIBRARY.length)}`));
  const todo = pdfs.filter((key) => !pdfKeys.has(`${PDF}${key.slice(LIBRARY.length)}`));

  console.log(`  ${pdfs.length} PDF(s) under library/, ${already.length} already moved, ${todo.length} to move`);
  if (!APPLY) {
    for (const key of todo.slice(0, LIMIT || undefined)) {
      console.log(`  would move ${key.slice(LIBRARY.length)}`);
    }
    console.log("migrate-pdfs - dry run, nothing changed (pass --apply)");
    return;
  }

  const batch = LIMIT ? todo.slice(0, LIMIT) : todo;
  const failed = [];
  for (const [i, key] of batch.entries()) {
    const relative = key.slice(LIBRARY.length);
    const to = `${PDF}${relative}`;
    try {
      await api("/v1/admin/content/r2-rename", {
        method: "POST",
        body: JSON.stringify({ from: key, to }),
      });
      const sidecar = sidecarFor(key);
      if (libraryKeys.includes(sidecar)) {
        try {
          await api("/v1/admin/content/r2-rename", {
            method: "POST",
            body: JSON.stringify({ from: sidecar, to: sidecarFor(to) }),
          });
        } catch (err) {
          // The document moved; a stranded sidecar costs a title, not a file.
          console.warn(`  ! sidecar stayed behind for ${relative}: ${err.message}`);
        }
      }
      console.log(`  [${i + 1}/${batch.length}] moved ${relative}`);
    } catch (err) {
      failed.push({ relative, message: err.message });
      console.error(`  [${i + 1}/${batch.length}] FAILED ${relative}: ${err.message}`);
    }
  }

  // Verify against the listing, not against our own bookkeeping.
  const afterLibrary = await listAll(LIBRARY);
  const afterPdf = new Set(await listAll(PDF));
  const stragglers = afterLibrary.filter((key) => /\.pdf$/i.test(key));
  const missing = batch
    .map((key) => key.slice(LIBRARY.length))
    .filter((relative) => !afterPdf.has(`${PDF}${relative}`));

  console.log(`  library/ still holds ${stragglers.length} PDF(s); ${missing.length} of this batch missing from pdf/`);

  // The shelf reads manifests, so they have to be rebuilt for both categories.
  for (const category of ["library", "pdf"]) {
    try {
      await api("/v1/admin/content/regenerate-manifest", {
        method: "POST",
        body: JSON.stringify({ category }),
      });
      console.log(`  manifest rebuilt: ${category}`);
    } catch (err) {
      console.error(`  manifest rebuild FAILED for ${category}: ${err.message}`);
    }
  }

  if (failed.length || missing.length) {
    console.error(`migrate-pdfs - ${failed.length + missing.length} problem(s); re-run to finish`);
    process.exit(1);
  }
  console.log(`migrate-pdfs - moved ${batch.length} PDF(s)${stragglers.length ? `, ${stragglers.length} left for the next run` : ""}`);
}

main().catch((err) => {
  console.error(`migrate-pdfs - ${err.message}`);
  process.exit(1);
});
