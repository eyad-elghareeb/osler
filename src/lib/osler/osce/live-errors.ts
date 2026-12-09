/**
 * Gemini Live failure reporting.
 *
 * A Live failure reaches the browser two ways: an `error` frame on the
 * socket, or the socket closing abnormally (Google rejects a bad key by
 * closing, not by sending a frame). #82 added a destructive toast for the
 * frame path only, so a rejected key showed the banner and nothing else.
 * Both paths now go through `showLiveErrorToast`, and the close path keeps
 * the banner wording it always had, so the two never duplicate each other.
 *
 * Kept out of the component so the close/error/normal-stop behaviour can be
 * driven in a test without a browser.
 */

export interface LiveErrorUi<K extends string = string> {
  /** The destructive toast used for every Live failure. */
  toastError(title: string, description: string): void;
  /** The inline banner above the station grid. */
  setBanner(message: string): void;
  t(key: K, params?: Record<string, string | number>): string;
}

/** Human text from a Live error frame, which is either a string or `{ message }`. */
export function liveErrorDetail(error: unknown): string {
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "";
}

/** The one place the Live failure toast is built, shared by both paths. */
export function showLiveErrorToast<K extends string>(ui: LiveErrorUi<K>, detail: string): void {
  ui.toastError(ui.t("osce.session.voice.liveError" as K), detail || ui.t("osce.session.voice.liveErrorDesc" as K));
}

/**
 * Why a Live socket closed, or null when the close was a normal one.
 * 1000 is a user-initiated stop, 1001 is the page going away; neither is a
 * failure, so neither says anything to the user.
 */
export function liveCloseReason(ev: { code: number; reason?: string }): string | null {
  if (ev.code === 1000 || ev.code === 1001) return null;
  let reason = ev.reason || "";
  // Gemini Live sometimes sends a structured error JSON in the reason field
  // on 400/401/403/429 — extract the human message.
  try {
    const parsed = JSON.parse(reason) as { error?: { message?: unknown } } | null;
    if (typeof parsed?.error?.message === "string" && parsed.error.message) reason = parsed.error.message;
  } catch {}
  if (!reason) {
    if (ev.code === 1006) reason = "Network or auth failure — check your Gemini API key.";
    else if (ev.code === 1008) reason = "Policy violation — check your Gemini API key and model name.";
    else reason = `Connection closed (code ${ev.code})`;
  }
  return reason;
}

/** Error frame: toast with the frame's message, banner with the same text. */
export function reportLiveErrorFrame<K extends string>(ui: LiveErrorUi<K>, error: unknown): string {
  const detail = liveErrorDetail(error);
  showLiveErrorToast(ui, detail);
  ui.setBanner(detail || ui.t("osce.session.voice.liveError" as K));
  return detail;
}

/**
 * Socket close: the same toast as an error frame, with the banner wording the
 * close path has always used. Returns true when the close was reported.
 */
export function reportLiveClose<K extends string>(ui: LiveErrorUi<K>, ev: { code: number; reason?: string }): boolean {
  const reason = liveCloseReason(ev);
  if (!reason) return false;
  showLiveErrorToast(ui, reason);
  ui.setBanner(ui.t("osce.error.liveDisconnected" as K, { reason }));
  return true;
}
