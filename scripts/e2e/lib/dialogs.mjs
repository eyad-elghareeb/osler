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
 * Three ways this check has already been caught checking nothing, so all three
 * are failures now rather than passes:
 *   - the locator matched no element at all (an assertion inside `if (count())`
 *     simply did not run);
 *   - the element was there but had no attribute, and a caught error was read
 *     as "no attribute" when it meant "nothing was read";
 *   - the surface is an ALERT dialog, which has its own primitive and, for a
 *     while, its own absence of the attribute.
 *
 * `helpers.test.mjs` feeds this function each of those cases, because a helper
 * that cannot fail on bad input reports green forever.
 */

/** Origins seen this run: {label, origin}. The runner puts these in the report. */
export const dialogOrigins = [];

export function resetDialogOrigins() {
  dialogOrigins.length = 0;
}

/**
 * The dialog the user is looking at - and nothing else.
 *
 * Both primitives mark their content with `data-slot`, so that is the marker
 * this asks for first: `[data-slot="alert-dialog-content"]` and
 * `[data-slot="dialog-content"]`. The role-plus-aria-modal fallback covers
 * bespoke surfaces that never took the primitive, which is a real class in this
 * app (the uworld modal is one).
 *
 * The exclusion is the part that cost a run: `role="dialog"` is also the
 * walkthrough overlay (`spotlight-walkthrough.tsx`), which is `aria-modal="false"`
 * on purpose - a click-through guide container that is mounted whenever a tour
 * runs, always there, and not a surface with an origin. A first-match query for
 * role="dialog" during a first-run QBank session returns the walkthrough and
 * reports it as the submit confirmation. The failure then reads "the submit
 * confirmation carries no data-origin", which is true of the element it read and
 * false of the confirm: a check failing for a reason other than the one it names.
 */
export const MODAL_DIALOG_SELECTOR = [
  '[data-slot="alert-dialog-content"]:not([aria-modal="false"])',
  '[data-slot="dialog-content"]:not([aria-modal="false"])',
  '[role="alertdialog"][aria-modal="true"]',
  '[role="dialog"][aria-modal="true"]',
].join(", ");

export const dialogLocator = (page) => page.locator(MODAL_DIALOG_SELECTOR);

/** Non-modal role="dialog" containers on the page: the walkthrough is one. */
export const nonModalDialogLocator = (page) => page.locator('[role="dialog"][aria-modal="false"]');

/**
 * Read and check a dialog's origin. Returns the origin, throws otherwise.
 *
 * A missing element, an unreadable element and a missing attribute are three
 * separate failures with three separate messages: they mean different things
 * and the person reading CI should not have to guess which one happened.
 */
export async function assertDialogOrigin(dialog, label) {
  const count = await dialog.count();
  if (!count) {
    dialogOrigins.push({ label, origin: "absent" });
    throw new Error(`${label}: no modal dialog was open, so nothing was asserted`);
  }

  let origin;
  try {
    origin = await dialog.first().getAttribute("data-origin");
  } catch (e) {
    dialogOrigins.push({ label, origin: "unreadable" });
    const reason = String(e?.message || e).split("\n")[0];
    throw new Error(`${label}: the dialog content could not be read (${reason})`);
  }

  dialogOrigins.push({ label, origin: origin ?? null });
  if (origin === null || origin === undefined || origin === "") {
    // Name the element that was read. "Carries no data-origin" is only useful
    // if the reader can tell WHICH surface it was: the next question is always
    // "is this the primitive we think it is", and the role and class answer it
    // without a second run.
    const which = await dialog
      .first()
      .evaluate((el) => ({
        role: el.getAttribute("role"),
        slot: el.getAttribute("data-slot"),
        cls: (el.getAttribute("class") || "").split(/\s+/).slice(0, 4).join(" "),
      }))
      .catch(() => null);
    const described = which
      ? ` (element: role="${which.role ?? ""}"${which.slot ? ` data-slot="${which.slot}"` : ""} class="${which.cls}")`
      : " (element: could not be described)";
    const modal = which ? await dialog.first().getAttribute("aria-modal") : null;
    const hint =
      modal === "false"
        ? " - and it is aria-modal=\"false\", so it is a click-through container, not the dialog the user is looking at"
        : which && !which.slot
          ? " - it carries no data-slot either, so it is a bespoke surface that never took a dialog primitive"
          : "";
    throw new Error(`${label} carries no data-origin, so the origin it scaled from cannot be checked${described}${hint}`);
  }
  if (origin === "centre") {
    throw new Error(`${label} scaled from the centre: the primitive saw no press and had no anchor, so it grows from nowhere`);
  }
  if (origin !== "press" && origin !== "anchor") {
    throw new Error(`${label} resolved data-origin="${origin}", expected press or anchor`);
  }
  return origin;
}
