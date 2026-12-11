// migrate-guard.mjs — decides whether a Migrate workflow run may touch a D1
// database, and whether it has to take a bookmark first.
//
// The workflow calls this and nothing else, so the rule lives in one place and
// can be tested without dispatching anything. Rules, in order:
//
//   1. Only an explicit workflow_dispatch can run: a push can never change a
//      database.
//   2. The action must be one of plan, apply, bookmark, restore.
//   3. The database name must be a plain D1 name. Anything else (a path, a
//      flag, a quoted string) is refused before it reaches wrangler.
//   4. plan is read-only and may run from any branch. apply, bookmark and
//      restore change production, so they must come from main.
//   5. restore needs a bookmark. A restore without one is refused rather than
//      guessed at.
//
// Prints `run=` and `needs_bookmark=` on stdout for $GITHUB_OUTPUT, and every
// human message on stderr. Refusals exit non-zero with a ::error:: line.

import { publishReasonQuietly } from "./run-reason.mjs";

const ACTIONS = new Set(["plan", "apply", "bookmark", "restore"]);
const DATABASE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BOOKMARK = /^[0-9a-fA-F][0-9a-fA-F-]{15,79}$/;

export function decideMigration({ event, ref, action, database, bookmark }) {
  const wanted = (action || "").trim();
  if (!ACTIONS.has(wanted)) {
    throw new Error(
      `Unknown action '${action}'. Use plan, apply, bookmark or restore.`,
    );
  }
  const name = (database || "").trim();
  if (!DATABASE.test(name)) {
    throw new Error(
      `'${database}' is not a D1 database name. Use the name as it appears in wrangler.toml.`,
    );
  }
  const point = (bookmark || "").trim();
  if (wanted === "restore" && !BOOKMARK.test(point)) {
    throw new Error(
      "A restore needs the Time Travel bookmark to restore to. Nothing was changed.",
    );
  }
  if (event !== "workflow_dispatch") {
    return { run: false, needsBookmark: false, database: name, reason: `event '${event}' changes nothing` };
  }
  const changes = wanted === "apply" || wanted === "bookmark" || wanted === "restore";
  if (changes && ref !== "refs/heads/main") {
    throw new Error(
      `A ${wanted} must run from main; this dispatch targets ${ref}.`,
    );
  }
  return {
    run: true,
    needsBookmark: changes,
    database: name,
    reason: changes
      ? `${wanted} on ${name} from main, bookmark taken first`
      : `plan on ${name} (read only)`,
  };
}

const isCli = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;

if (isCli) {
  const { event, ref, action, database, bookmark } = {
    event: process.env.EVENT,
    ref: process.env.REF,
    action: process.env.ACTION,
    database: process.env.DATABASE,
    bookmark: process.env.BOOKMARK,
  };
  try {
    const result = decideMigration({ event, ref, action, database, bookmark });
    console.error(result.reason);
    console.log(`run=${result.run}`);
    console.log(`needs_bookmark=${result.needsBookmark}`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    // The app cannot read this log, so the refusal is also published where it
    // can be read. Best-effort: the refusal stands either way.
    publishReasonQuietly(e.message);
    process.exit(1);
  }
}
