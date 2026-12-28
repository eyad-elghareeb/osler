// fork-deploy-guard.mjs — decides whether a Deploy to Cloudflare (fork) run
// may publish, builds only, or skips quietly.
//
// The workflow (.github/workflows/deploy-cloudflare.yml) calls this and
// nothing else, so the rule lives in one place and can be tested without
// dispatching anything. This is the push-to-deploy path for a FORK: pushing
// the fork's main branch deploys that fork's own Cloudflare instance. It must
// therefore never fire for the upstream repository, where deploys stay manual
// (deploy.yml) and a push to dev is just a push. Rules, in order:
//
//   1. Hard refuse: osler-mu61 in SITE_URL or the worker name. That instance
//      holds real student data and is completely off limits; a fork pointed
//      at it is a misconfiguration that must fail loudly, never skip quietly
//      and never deploy.
//   2. Only push and workflow_dispatch exist. Any other event skips.
//   3. A manual dispatch must say dry_run true or false. dry_run true builds
//      only and reads no Cloudflare credential, in any repository.
//   4. A real deploy must come from refs/heads/main (the fork's default
//      branch). A push to any other branch skips; a manual real dispatch off
//      main is refused, because someone asked for a deploy by hand.
//   5. The upstream repository (eyad-elghareeb/osler) skips, not fails: its
//      main pushes are releases, not fork deploys.
//   6. ALLOW_PRODUCTION_DEPLOY must be exactly "true" on the fork. Anything
//      else skips, not fails, so a fresh fork can push safely before setup
//      and the owner can stop push-deploys with one variable.
//   7. A real deploy needs a valid https SITE_URL (origin only, no path) and
//      a plain worker name; guessing either would publish to the wrong place.
//
// Prints `deploy=` and `dry_run=` on stdout for $GITHUB_OUTPUT, and every
// human message on stderr. Refusals exit non-zero with a ::error:: line.
// Skips exit zero: a skipped run is a green run that deployed nothing.

export const UPSTREAM_REPOSITORY = "eyad-elghareeb/osler";
export const DEFAULT_WORKER_NAME = "osler-cloud";

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const OFF_LIMITS = /osler-mu61/i;

/** The site origin a fork deploy publishes to, or a thrown refusal. */
export function parseSiteUrl(siteUrl) {
  const raw = (siteUrl || "").trim();
  if (!raw) {
    throw new Error(
      "SITE_URL is not set. Set the repository variable SITE_URL to your instance address " +
        "(for example https://osler-cloud.<your-subdomain>.workers.dev) — see docs/fork-deploy.md.",
    );
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`SITE_URL is not a valid URL: ${JSON.stringify(raw)}. See docs/fork-deploy.md.`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`SITE_URL must be https (got ${url.protocol}//${url.host}). See docs/fork-deploy.md.`);
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error(
      `SITE_URL must be an origin only, with no path, query or credentials (got ${JSON.stringify(raw)}).`,
    );
  }
  return {
    origin: url.origin,
    hostname: url.hostname.toLowerCase(),
    isWorkersDev: url.hostname.toLowerCase().endsWith(".workers.dev"),
  };
}

export function decideForkDeploy({ event, ref, repository, allowProduction, dryRun, siteUrl, workerName }) {
  const worker = (workerName || "").trim() || DEFAULT_WORKER_NAME;
  // Rule 1 first, before any skip can hide it.
  if (OFF_LIMITS.test(siteUrl || "") || OFF_LIMITS.test(worker)) {
    throw new Error(
      "Refusing: SITE_URL or the worker name points at osler-mu61, which is off limits. " +
        "Point SITE_URL at your own Cloudflare account — see docs/fork-deploy.md.",
    );
  }
  if (event !== "push" && event !== "workflow_dispatch") {
    return { deploy: false, dryRun: false, workerName: worker, reason: `event '${event}' deploys nothing` };
  }
  if (event === "workflow_dispatch") {
    if (dryRun !== "true" && dryRun !== "false") {
      throw new Error(
        `dry_run must be true or false, got '${dryRun}'. A dispatch that cannot say whether it is a dry run is refused.`,
      );
    }
    if (dryRun === "true") {
      return { deploy: false, dryRun: true, workerName: worker, reason: "dry run: builds only, no Cloudflare credential is read" };
    }
    if (ref !== "refs/heads/main") {
      throw new Error(`A fork deploy must run from main; this dispatch targets ${ref}.`);
    }
  } else if (ref !== "refs/heads/main") {
    return { deploy: false, dryRun: false, workerName: worker, reason: `push to ${ref} deploys nothing; only main deploys` };
  }
  if ((repository || "").trim().toLowerCase() === UPSTREAM_REPOSITORY) {
    return {
      deploy: false,
      dryRun: false,
      workerName: worker,
      reason: "upstream repository: push-deploy is for forks only, upstream deploys stay manual",
    };
  }
  if (allowProduction !== "true") {
    return {
      deploy: false,
      dryRun: false,
      workerName: worker,
      reason:
        "ALLOW_PRODUCTION_DEPLOY is not true, so this push deployed nothing. " +
        "Set it to true when push-deploy is set up — see docs/fork-deploy.md.",
    };
  }
  if (!WORKER_NAME.test(worker)) {
    throw new Error(
      `'${workerName}' is not a Worker name. Use lowercase letters, digits and hyphens, ` +
        "or leave OSLER_WORKER_NAME unset for osler-cloud.",
    );
  }
  const site = parseSiteUrl(siteUrl);
  return {
    deploy: true,
    dryRun: false,
    workerName: worker,
    siteUrl: site.origin,
    reason: `fork deploy of ${worker} to ${site.origin} from main`,
  };
}

const isCli = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;

if (isCli) {
  try {
    const result = decideForkDeploy({
      event: process.env.EVENT,
      ref: process.env.REF,
      repository: process.env.REPOSITORY,
      allowProduction: process.env.ALLOW,
      dryRun: process.env.DRY_RUN,
      siteUrl: process.env.SITE_URL,
      workerName: process.env.WORKER_NAME,
    });
    console.error(result.reason);
    if (!result.deploy && !result.dryRun) console.error(`::notice title=Fork deploy skipped::${result.reason}`);
    console.log(`deploy=${result.deploy}`);
    console.log(`dry_run=${result.dryRun}`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
