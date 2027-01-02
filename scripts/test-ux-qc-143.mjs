#!/usr/bin/env node
/**
 * QC hardening round (2027-01-02) guard.
 *
 * Measured in source against the session surfaces, because both defects are
 * state-machine wiring that a screenshot cannot show:
 *
 * 1. Flashcard session dialog: picking a subdeck/tag group whose cards are
 *    all scheduled into the future (scope "due" picks zero) bounced the
 *    selection straight back to the whole deck. The group fallback keyed on
 *    the picked count, so it fired in the same commit as the scope fallback
 *    that would have moved "due" -> "all" and made the group startable.
 *    The group may only fall back when the group itself has no cards.
 *
 * 2. Anki export dialog keyboard leak: both study surfaces enumerate the
 *    overlays that own the keyboard, and the Anki export dialog - added
 *    later, openable from inside a flashcard session and from a submitted
 *    QBank question - was in neither list. Digits/Space/arrows rated,
 *    flipped and navigated the session hidden behind the modal. The
 *    contextual plugin-actions menu (#1183) had the same shape: its open
 *    state was internal, so no host could gate on it at all.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: the flashcard/qbank session component text named below, read from the working tree";
void CLAIM;

const failures = [];
const read = (f) => readFileSync(f, "utf8");
const check = (name, ok) => { if (!ok) failures.push(name); };

// 1. Group fallback keys on the group's own emptiness, not the picked count,
//    and never fires while the deck is still loading (counts read as zero).
const dialog = read("src/components/osler/flashcard-session-dialog.tsx");
check(
  "flashcard dialog does not reset the group on a zero pick",
  !dialog.includes("group !== UNFILED && count === 0"),
);
check(
  "flashcard dialog resets the group only when the group has no cards",
  dialog.includes("group !== UNFILED && !loading && counts.all === 0"),
);

// 2. The Anki export dialog owns the keyboard on both study surfaces.
const flash = read("src/components/osler/flashcard-studio/index.tsx");
check(
  "flashcard keyboard guard includes the Anki export dialog",
  flash.includes("resetConfirmOpen || pluginExportOpen || pluginActionsOpen) return;"),
);
check(
  "flashcard keyboard effect depends on the Anki dialog state",
  flash.includes("resetConfirmOpen, pluginExportOpen, pluginActionsOpen]"),
);
check(
  "flashcard menu reports its open state to the host",
  flash.includes("onOpenChange={setPluginActionsOpen}"),
);

const quiz = read("src/components/osler/qbank/quiz-view.tsx");
check(
  "qbank keyboard guard includes the Anki export dialog",
  quiz.includes("walkthroughOpen || exportDialogOpen || pluginActionsOpen)) return;"),
);
check(
  "qbank keyboard effect depends on the Anki dialog state",
  quiz.includes("walkthroughOpen, exportDialogOpen, pluginActionsOpen, parentDialogOpen]"),
);
check(
  "both qbank menus report their open state to the host",
  (quiz.match(/onOpenChange=\{setPluginActionsOpen\}/g) ?? []).length === 2,
);

const menu = read("plugins/_host/action-menu.tsx");
check(
  "plugin action menu exposes onOpenChange",
  menu.includes("onOpenChange?: (open: boolean) => void"),
);
check(
  "plugin action menu clears the host gate on unmount",
  menu.includes("useEffect(() => () => onOpenChangeRef.current?.(false), [])"),
);

if (failures.length) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log("ok: flashcard group survives an empty scope; Anki export dialog owns the keyboard in flashcard and qbank sessions");
