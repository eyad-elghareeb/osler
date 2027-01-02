#!/usr/bin/env node
/**
 * Screenshot-tool Worker mocks match the real API - `npm run test:screenshot-mocks`.
 *
 * The press-kit and card-studio scripts mock `/v1/*` so admin surfaces
 * render without credentials. They drifted twice over (review r4,
 * measured in Chromium against the 3629fcd3 build): both answered
 * `/v1/admin/pending`, a path the app stopped calling when the queue
 * moved to `/v1/admin/content/pending`, and their route gates tested
 * `pathname.startsWith("/v1/admin/")` without stripping the
 * `/c/<cohort>` prefix cohort-scoped admin calls carry - so the
 * review-queue capture fell through to the live demo Worker and
 * photographed a "Failed to load queue" toast instead of the queue.
 *
 * CLAIM: source: screenshot-press-kit.mjs and card-studio-smoke.mjs
 * mock paths and route gates as written, against the pending-queue
 * path admin-api.ts calls.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: screenshot mock paths/gates as written vs admin-api pending path";
void CLAIM;

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

const adminApi = readFileSync("src/components/osler/admin/admin-api.ts", "utf8");
check(
  adminApi.includes('"/v1/admin/content/pending"'),
  "admin-api.ts must still call /v1/admin/content/pending (update this guard with it)",
);

for (const file of ["scripts/screenshot-press-kit.mjs", "scripts/card-studio-smoke.mjs"]) {
  const src = readFileSync(file, "utf8");
  check(
    !src.includes('"/v1/admin/pending"'),
    `${file} mocks the dead /v1/admin/pending path`,
  );
  check(
    src.includes('"/v1/admin/content/pending"'),
    `${file} must mock /v1/admin/content/pending`,
  );
  // Every pathname read that feeds a /v1 prefix test must strip the
  // cohort prefix first, or cohort-scoped calls bypass the mock.
  const lines = src.split("\n");
  lines.forEach((line, i) => {
    const nearV1Gate = lines.slice(i, i + 4).some((l) => l.includes('"/v1/'));
    if (nearV1Gate && line.includes("new URL(route.request().url()).pathname") && !line.includes("replace(")) {
      failures.push(`${file}: route pathname read without cohort-prefix strip: ${line.trim()}`);
    }
  });
}

if (failures.length) {
  console.error("test:screenshot-mocks — screenshot Worker mocks drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log("OK  - screenshot mocks answer the real pending path and strip the cohort prefix");
