#!/usr/bin/env node
/**
 * Dialog modality audit — `npm run audit:modal-a11y`.
 *
 * `role="dialog"` alone tells a screen reader nothing about whether the rest of
 * the page is still reachable. That is the bug this catches: an overlay that
 * looks modal but never says so, so assistive technology still offers the page
 * behind it, and (if it also lacks a trap) the keyboard walks out of a blocking
 * decision into a screen the user cannot see.
 *
 * Every dialog in the app must therefore declare which it is:
 *
 *   - `aria-modal="true"` on the element, for a real modal overlay; or
 *   - `aria-modal="false"` on the element, for an overlay that is deliberately
 *     not modal (a floating window that shares the screen with its host); or
 *   - a `modal-a11y-ok: <why>` comment on or directly above the attribute, for a
 *     docked panel or a popover whose focus belongs to its own surface.
 *
 * Radix dialogs need neither: the primitive emits its own dialog markup and
 * manages focus, so there is no `role="dialog"` in our source for them.
 *
 * Second rule: a Radix `*Content` surface must not nest inside another one
 * without its own root between them. Three content-editor dialogs shipped
 * `<DialogContent><DialogContent>` (an extraction artifact): two portals, two
 * scrims, two close buttons, double padding/border/shadow, and two focus
 * traps fighting over one dialog. A genuinely nested dialog is fine - it
 * carries its own `<Dialog>` root, which is exactly what this check looks
 * for between the two surfaces.
 *
 * THIS READS THE AST, NOT THE TEXT. It used to scan lines for the characters
 * `role="dialog"`, which cannot tell a declaration from a mention: a comment
 * explaining the attribute, a `"[role=\"dialog\"]"` selector, or a debug note
 * all counted as dialogs. One such comment stopped a production build on a
 * false positive - the audit was right to be strict and wrong to be unable to
 * tell code from prose. Parsing the file with the TypeScript compiler means a
 * dialog is a JSX attribute node, so prose and selector strings cannot be one.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["src/components/osler", "src/app", "plugins"];
const OPT_OUT = "modal-a11y-ok";
/** How far above an element its opt-out comment may sit, in characters. */
const OPT_OUT_LOOKBACK = 600;

function files(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files(full, acc);
    else if (/\.tsx$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

const failures = [];

/** The literal text of a JSX attribute value: `x`, `"x"` or `{"x"}`. */
function attributeText(attr, src) {
  const init = attr.initializer;
  if (!init) return "";
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isJsxExpression(init) && init.expression) {
    const e = init.expression;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  }
  return src.slice(init.getStart(), init.getEnd());
}

/** Attribute by name on a JSX opening element, or null. */
function attr(element, name) {
  return element.attributes?.properties?.find(
    (p) => ts.isJsxAttribute(p) && p.name.getText() === name,
  ) ?? null;
}

/** Every string the element's className could evaluate to, joined. */
function classNames(element, src) {
  const a = attr(element, "className");
  if (!a) return "";
  return attributeText(a, src);
}

/** Walk every JSX element in a source file. */
function jsxElements(sourceFile) {
  const found = [];
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

let dialogs = 0;
let modals = 0;
let panels = 0;
let conditional = 0;

for (const root of ROOTS) {
  for (const file of files(join(ROOT, root))) {
    const src = readFileSync(file, "utf8");
    const rel = relative(ROOT, file);
    const sourceFile = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

    // Nested-surface rule (see header): walk the JSX tree keeping the
    // ancestor tag stack; a *Content whose nearest dialog-family ancestor
    // is another *Content has no root of its own.
    const CONTENT_TAGS = new Set(["DialogContent", "AlertDialogContent", "SheetContent"]);
    const ROOT_TAGS = new Set(["Dialog", "AlertDialog", "Sheet"]);
    const walkNested = (node, stack) => {
      let next = stack;
      if (ts.isJsxElement(node)) {
        const tag = node.openingElement.tagName.getText();
        if (CONTENT_TAGS.has(tag)) {
          for (let i = stack.length - 1; i >= 0; i--) {
            if (ROOT_TAGS.has(stack[i])) break;
            if (CONTENT_TAGS.has(stack[i])) {
              const at = sourceFile.getLineAndCharacterOfPosition(node.openingElement.getStart());
              failures.push(
                `${rel}:${at.line + 1} <${tag}> nested inside <${stack[i]}> with no dialog root between them - one surface, one scrim, one close button: remove the duplicate wrapper`,
              );
              break;
            }
          }
        }
        next = [...stack, tag];
      }
      node.forEachChild((child) => walkNested(child, next));
    };
    walkNested(sourceFile, []);

    for (const element of jsxElements(sourceFile)) {
      const role = attr(element, "role");
      const roleText = role ? attributeText(role, src) : "";
      if (!role || !(roleText === "dialog" || roleText.includes('"dialog"'))) continue;
      dialogs++;

      const ariaModal = attr(element, "aria-modal");
      const modality = ariaModal ? attributeText(ariaModal, src) : null;
      // The opt-out is a comment, so it lives in the element's leading trivia
      // or just inside its opening tag - never in a string this could match.
      const window = src.slice(Math.max(0, element.getFullStart()), Math.min(src.length, role.getEnd() + 200));
      const optedOut = window.includes(OPT_OUT);

      const { line } = sourceFile.getLineAndCharacterOfPosition(element.getStart());
      // Conditional modality: fullscreen phone = modal, desktop dock =
      // non-modal, declared in one expression. Both branches must be
      // explicit literals; the scrim rule still applies to the false arm.
      const isConditional = modality != null && /\btrue\b/.test(modality) && /\bfalse\b/.test(modality);
      if (isConditional) conditional++;
      if (modality === "true") modals++;
      else if (modality === "false" || isConditional || optedOut) {
        panels++;
        // Second rule, learned from a real defect: a dialog that declares
        // `aria-modal="false"` is telling assistive tech the page behind is
        // still reachable, so it must not also catch pointer events over that
        // page. The Quick Guide did exactly that - a full-screen dim layer with
        // pointer-events-auto inside a non-modal dialog swallowed every click on
        // the app behind it. A dim layer is a picture, not a wall.
        // Walk the dialog's whole subtree: the dim layer is a child of the
        // dialog, not the dialog itself. Starting from the opening element
        // would visit attributes only and never reach it.
        const inspect = (node) => {
          if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const cls = classNames(node, src);
            if (cls.includes("osler-scrim") && cls.includes("pointer-events-auto")) {
              const at = sourceFile.getLineAndCharacterOfPosition(node.getStart());
              failures.push(
                `${rel}:${at.line + 1} a non-modal dialog (aria-modal="false") has a scrim that takes pointer events - it will swallow clicks meant for the page behind it. Use pointer-events-none: the dim is visual, the card is the interactive part.`,
              );
            }
          }
          ts.forEachChild(node, inspect);
        };
        inspect(element.parent ?? element);
      } else {
        failures.push(
          `${rel}:${line + 1} — role="dialog" with no modality: add aria-modal="true", aria-modal="false", or a \`${OPT_OUT}: <why>\` comment`,
        );
      }
    }
  }
}

if (failures.length) {
  console.error(`\naudit:modal-a11y — FAILED (${failures.length} of ${dialogs} dialogs)\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `ok: ${dialogs} dialog(s) declare their modality (${modals} modal, ${conditional} conditional phone-modal/desktop-dock, ${panels - conditional} deliberately non-modal)`,
);
