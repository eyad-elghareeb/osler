/**
 * Where a dialog's scale comes from.
 *
 * The dialog primitive resolves its transform origin from the element that
 * received the pointerdown which opened it: `press` when it saw that press,
 * `anchor` when the caller passed an anchor ref, and `centre` when it saw
 * neither and fell back. The fallback is the one that matters, because it
 * looks fine - the dialog opens, animates, works - and grows from nowhere,
 * which reads as disconnected from the control the user pressed.
 *
 * A silent fallback is exactly the class of bug this suite exists to catch, so
 * every flow that opens a dialog asserts the origin it resolved to. The read
 * is one attribute on an element the flow is already asserting on.
 *
 * Every observation is also collected here rather than only thrown on, so the
 * run can report the call sites that resolved to `centre` even when the flow
 * around them is green.
 */

/** Origins seen this run: {label, origin}. The runner puts these in the report. */
export const dialogOrigins = [];

export function resetDialogOrigins() {
  dialogOrigins.length = 0;
}

/**
 * Read and check a dialog's origin. Returns the origin, throws when it is the
 * centre fallback, unknown, or missing.
 *
 * A missing attribute is a failure rather than a pass on purpose: it means the
 * primitive did not run on that surface at all, so the origin cannot be known -
 * and "cannot be known" is not "fine".
 */
export async function assertDialogOrigin(dialog, label) {
  const origin = await dialog.getAttribute("data-origin").catch(() => null);
  dialogOrigins.push({ label, origin });
  if (origin === null) {
    throw new Error(`${label} carries no data-origin, so the origin it scaled from cannot be checked`);
  }
  if (origin === "centre") {
    throw new Error(`${label} scaled from the centre: the primitive saw no press and had no anchor, so it grows from nowhere`);
  }
  if (origin !== "press" && origin !== "anchor") {
    throw new Error(`${label} resolved data-origin="${origin}", expected press or anchor`);
  }
  return origin;
}
