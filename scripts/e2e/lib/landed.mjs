/**
 * Did the flow land where it asked to go?
 *
 * Twenty-two routes "passed" while sitting on the login screen: the route flows
 * asserted the page had text, a shell or no crash, but nothing compared the URL
 * they ended on with the route they asked for. A flow that is redirected
 * somewhere else, renders a real screen there, and reports green is worse than
 * a failure - a red suite gets read, a green one does not.
 *
 * Pure, so it can be tested without a browser: the caller passes the pathname
 * the page ended on and the route it wanted.
 */

/** Normalise a pathname so "/qbank" and "/qbank/" are the same place. */
export function normalisePath(path) {
  if (!path) return "/";
  const trimmed = path.split("?")[0].split("#")[0];
  if (trimmed.length <= 1) return "/";
  return trimmed.replace(/\/+$/, "");
}

/**
 * Compare where a flow landed with where it meant to go.
 *
 * Returns `{ ok, reason }` rather than throwing, so the caller can put the
 * numbers in its own message.
 */
export function landedOn(actualPath, route, allowed = []) {
  const actual = normalisePath(actualPath);
  const wanted = normalisePath(route);
  const permitted = new Set([wanted, ...allowed.map(normalisePath)]);
  if (permitted.has(actual)) return { ok: true, actual, wanted };
  const hint =
    actual === "/login" && wanted !== "/login"
      ? " - it landed on the login screen, so the session did not restore and everything on the page belongs to a signed-out visitor"
      : actual === "/"
        ? " - it landed on the dashboard, so something redirected it"
        : allowed.length
          ? ` - it was allowed to land on ${[...permitted].join(" or ")}`
          : "";
  return {
    ok: false,
    actual,
    wanted,
    reason: `the flow asked for ${wanted} and landed on ${actual}${hint}`,
  };
}
