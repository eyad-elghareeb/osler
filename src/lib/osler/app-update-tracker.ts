/**
 * "A deploy landed while you were using the app" — the decision of when to say
 * it.
 *
 * The worker activates with skipWaiting, so the open page keeps running the old
 * JS until it reloads. The shell shows a toast with a Reload action, but a
 * toast is transient: a student who was reading a question for 30 seconds
 * missed it and then ran stale code for the rest of the session with nothing on
 * screen to say so.
 *
 * So the prompt is repeated once — the next time the tab becomes visible — and
 * never again for that build. Three rules, which is why this is a module rather
 * than three refs in a component:
 *   - a first build id on a cold load is the build we are running: no prompt;
 *   - a different build id prompts, and a later different id prompts again;
 *   - the re-show happens at most once per build id, and nothing is shown after
 *     a reload (a fresh page has no previous id to compare against).
 */

export interface AppUpdateTracker {
  /** A build id arrived from the controlling worker. True = prompt the user. */
  noteBuild: (id: string) => boolean;
  /** The tab became visible. True = show the same prompt once more. */
  noteVisible: () => boolean;
  /** The build id waiting to be acknowledged, for diagnostics and tests. */
  pendingBuild: () => string | null;
}

export function createAppUpdateTracker(): AppUpdateTracker {
  let lastSeen: string | null = null;
  let pending: string | null = null;
  let reshown: string | null = null;

  return {
    noteBuild(id: string): boolean {
      if (!id) return false;
      if (lastSeen === null) {
        // Cold load: this is the build the page is already running.
        lastSeen = id;
        return false;
      }
      if (id === lastSeen) return false;
      lastSeen = id;
      if (pending === id) return false;
      pending = id;
      reshown = null;
      return true;
    },
    noteVisible(): boolean {
      if (!pending || reshown === pending) return false;
      reshown = pending;
      return true;
    },
    pendingBuild: () => pending,
  };
}
