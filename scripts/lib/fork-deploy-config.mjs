// fork-deploy-config.mjs — point a generated wrangler config at a fork's own
// site, for one deploy only.
//
// The committed cloudflare/worker/wrangler.toml is deliberately generic:
// workers_dev = false (no public hostname until an operator chooses one),
// ALLOWED_ORIGIN / WORKER_URL on localhost, and no database_ids (wrangler
// resolves the D1 bindings by database_name, and the fork workflow creates
// the databases by those names before migrating). A fresh fork therefore has
// no URL to deploy to until something fills these in.
//
// That something is the deploy itself, not a committed edit the fork would
// fight upstream over on every merge: when SITE_URL is set, the deploy script
// rewrites a generated copy of the config —
//   * name              -> OSLER_WORKER_NAME, when the fork chose one
//   * workers_dev       -> true only when SITE_URL is a *.workers.dev host,
//                          so the fork gets its URL; false for a custom
//                          domain, which is attached as a custom_domain route
//                          instead (an existing routes line is the operator's
//                          own and is left alone)
//   * ALLOWED_ORIGIN, WORKER_URL, APP_ORIGIN -> the SITE_URL origin, because
//                          worker-only hosting serves the app and the API
//                          from that one origin
// The committed file is never touched, so a manual deploy with no SITE_URL
// behaves exactly as before. See docs/fork-deploy.md.

import { parseSiteUrl } from "../fork-deploy-guard.mjs";

function replaceLine(toml, pattern, line, label) {
  if (!pattern.test(toml)) {
    throw new Error(`wrangler.toml has no ${label} line to point at SITE_URL; refusing to guess.`);
  }
  return toml.replace(pattern, line);
}

/**
 * Rewrite `toml` for a fork deploy to `siteUrl`. Returns the generated config
 * text; throws rather than guessing when the committed shape is unexpected.
 */
export function applyForkDeployConfig(toml, { siteUrl, workerName } = {}) {
  const worker = (workerName || "").trim();
  // The workflow guard refuses osler-mu61 before any deploy step, but a
  // manual deploy script run never passes through it. Refuse here too,
  // at the one transform every generated config goes through.
  if (/osler-mu61/i.test(worker) || /osler-mu61/i.test(siteUrl || "")) {
    throw new Error("Refusing: SITE_URL or the worker name points at osler-mu61, which is off limits.");
  }
  let out = toml;

  if (worker) {
    out = replaceLine(out, /^name\s*=.*$/m, `name = ${JSON.stringify(worker)}`, "name");
  }
  // A worker name on its own renames the worker and changes nothing else;
  // pointing the deploy at a site needs the site.
  if (!(siteUrl || "").trim()) return out;
  const site = parseSiteUrl(siteUrl);

  const workersDev = site.isWorkersDev ? "true" : "false";
  if (/^workers_dev\s*=.*$/m.test(out)) {
    out = out.replace(/^workers_dev\s*=.*$/m, `workers_dev = ${workersDev}`);
  } else {
    out = replaceLine(out, /^name\s*=.*$/m, (match) => `${match}\nworkers_dev = ${workersDev}`, "name");
  }

  // A custom domain is attached by the deploy; a workers.dev site needs no
  // route. An existing top-level routes line is an operator decision (their
  // own pattern or zone) and wins over the generated one.
  if (!site.isWorkersDev && !/^routes\s*=/m.test(out)) {
    out = out.replace(
      /^workers_dev\s*=.*$/m,
      (match) =>
        `${match}\n# Added by the fork deploy for this deploy only: the SITE_URL custom domain.\n` +
        `routes = [{ pattern = ${JSON.stringify(site.hostname)}, custom_domain = true }]`,
    );
  }

  for (const key of ["ALLOWED_ORIGIN", "WORKER_URL"]) {
    out = replaceLine(
      out,
      new RegExp(`^${key}\\s*=.*$`, "m"),
      `${key} = ${JSON.stringify(site.origin)}`,
      key,
    );
  }
  // APP_ORIGIN ships commented out; a fork deploy knows its origin, so set it
  // (password-reset and email-verify links are built from it).
  if (/^APP_ORIGIN\s*=.*$/m.test(out)) {
    out = out.replace(/^APP_ORIGIN\s*=.*$/m, `APP_ORIGIN = ${JSON.stringify(site.origin)}`);
  } else if (/^#\s*APP_ORIGIN\s*=.*$/m.test(out)) {
    out = out.replace(/^#\s*APP_ORIGIN\s*=.*$/m, `APP_ORIGIN = ${JSON.stringify(site.origin)}`);
  } else {
    out = out.replace(
      /^ALLOWED_ORIGIN\s*=.*$/m,
      (match) => `${match}\nAPP_ORIGIN = ${JSON.stringify(site.origin)}`,
    );
  }
  return out;
}
