// upstream.js — the Instances badge: has upstream main moved past this instance?
//
// The check is asked once when the window opens, in the background, and again
// whenever the Instances list is refreshed. The answer comes from GitHub, not
// from the folder, so opening the app never waits for it and a launch is never
// slower because of it.
//
// Only an instance that is really behind earns a badge. Current, unknown and
// "could not ask" all produce nothing: a list that carries a permanent warning
// nobody can clear is worse than a list that is quiet.

(function () {
  "use strict";

  // path (normalized) -> { behind }
  let badges = {};
  let pending = null;
  const listeners = [];

  function norm(path) {
    return String(path || "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  }

  // Which rows deserve a badge. Pure, so the rule is testable without a window:
  // "behind" is the only state that is news.
  function badgesFrom(rows) {
    const out = {};
    for (const row of rows || []) {
      if (!row || row.state !== "behind") continue;
      const key = norm(row.path);
      if (!key) continue;
      out[key] = { behind: typeof row.behind === "number" ? row.behind : null };
    }
    return out;
  }

  // Which sentence a badge uses. GitHub's count is exact, so it is shown;
  // without it the app knows only that the recorded commit is not main's tip,
  // and says that instead of inventing a number.
  function badgeKey(state) {
    if (!state) return null;
    return typeof state.behind === "number" ? "instances.upstreamAheadCount" : "instances.upstreamMoved";
  }

  function stateFor(path) {
    const key = norm(path);
    return key && badges[key] ? badges[key] : null;
  }

  function notify() {
    for (const fn of listeners.slice()) {
      try {
        fn();
      } catch {
        // One view that throws must not stop the list from redrawing.
      }
    }
  }

  function subscribe(fn) {
    listeners.push(fn);
    return function unsubscribe() {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  async function start() {
    if (pending) return pending;
    pending = (async () => {
      try {
        const res = await window.OslerAdmin.invoke("instances_upstream_status");
        badges = badgesFrom(res && res.instances);
      } catch {
        // No sign-in, no network, an older backend: nothing to say, and no
        // error to keep on screen.
        badges = {};
      } finally {
        pending = null;
        notify();
      }
    })();
    return pending;
  }

  const api = { start, stateFor, subscribe, badgesFrom, badgeKey };

  if (typeof window !== "undefined") {
    window.OslerAdminUpstream = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { badgesFrom, badgeKey };
  }
})();
