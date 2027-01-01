/**
 * Graphing calculator — official NumWorks simulator embed.
 *
 * The plugin id stays `osler.upsilon` so existing installs and the
 * floating geometry survive the switch; what changed is the
 * simulator itself. Osler no longer asks the student for an
 * `epsilon.js`: NumWorks publishes an official embed for webpages
 * (https://www.numworks.com/simulator/embed/how-to/ — embed the
 * simulator on your webpage for free), and the surface frames
 * exactly that URL.
 *
 * Deliberately NOT loaded: NumWorks' companion `embed.js`. That
 * script would run in the Osler page itself, on the account origin,
 * with access to local storage — remote code there is a much larger
 * trust grant than a cross-origin frame. The frame is sandboxed and
 * cross-origin, so it cannot reach the Osler account; the only
 * network contact is the student's browser talking to
 * www.numworks.com, declared in the manifest. The trade-off is
 * honest: this needs the internet and does not work offline, unlike
 * the old student-supplied package.
 */

export const UPSILON_PLUGIN_ID = "osler.upsilon";
/** Legacy IndexedDB from the student-supplied epsilon.js era. Kept
 * named here so uninstall / local reset still delete it. */
export const UPSILON_DB_NAME = "osler-upsilon-simulator";
/** Official embed size from NumWorks' snippet: 368×720. */
export const UPSILON_ASPECT = 720 / 368;
export const NUMWORKS_EMBED_URL = "https://www.numworks.com/simulator/embed/";
export const NUMWORKS_EMBED_DOCS_URL =
  "https://www.numworks.com/simulator/embed/how-to/";

export interface UpsilonSettings {
  // No declarative settings any more: language/haptics belonged to
  // the student-supplied simulator. Kept as an (empty) shape so the
  // install gate and host surfaces keep one settings type.
  [key: string]: never;
}

export function upsilonSettings(
  _raw: Record<string, unknown> | null | undefined,
): UpsilonSettings {
  return {};
}

/** Delete the legacy student-supplied simulator database, if any. */
export function clearStoredSimulator(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(UPSILON_DB_NAME);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      req.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
