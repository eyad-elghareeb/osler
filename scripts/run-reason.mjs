// run-reason.mjs — publish why a workflow refused to do anything, where the app
// can read it.
//
// The admin app cannot read a job log: the API does not offer one to a token,
// so a refused run reached the window as "failed" with nothing else. GitHub's
// commit statuses are readable, and the app already reads one of them for the
// D1 bookmark. This publishes a second one, on the same commit, with the
// sentence the guard refused with.
//
// It is best-effort on purpose: a guard that cannot publish its reason must
// still refuse. Nothing here can turn a refusal into a run.

export const REASON_CONTEXT = "osler/run-reason";

/** A description GitHub will accept: one line, at most 140 characters. */
export function reasonDescription(text, limit = 140) {
  const flat = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= limit) return flat;
  return flat.slice(0, limit - 1).trimEnd() + "…";
}

/**
 * Post the reason as a commit status. Returns what happened, never throws.
 *
 * Only runs inside Actions, where the token, the commit and the repository are
 * already in the environment; a local run of the same guard has nothing to
 * publish to and must stay quiet.
 */
export async function publishReason(text, env = process.env, fetchImpl = globalThis.fetch) {
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  const sha = env.GITHUB_SHA;
  if (!env.GITHUB_ACTIONS || !token || !repo || !sha || typeof fetchImpl !== "function") {
    return { published: false, why: "not in Actions" };
  }
  const description = reasonDescription(text);
  if (!description) return { published: false, why: "nothing to say" };
  const url = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${repo}/statuses/${sha}`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "osler-run-reason",
      },
      body: JSON.stringify({ state: "failure", context: REASON_CONTEXT, description }),
    });
    return { published: res.ok, status: res.status, description };
  } catch (e) {
    return { published: false, why: String(e) };
  }
}

/** Fire and forget, so a guard's exit code never depends on the network. */
export function publishReasonQuietly(text) {
  publishReason(text).catch(() => {});
}
