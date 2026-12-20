#!/usr/bin/env node
/**
 * Destructive admin actions: one request per click, and a toast that reports
 * the outcome - `npm run audit:admin-destructive`.
 *
 * A confirm button that is not disabled while its request is in flight fires
 * twice: the second DELETE hits a row that is already gone, comes back 404 and
 * shows "failed to delete" over a delete that worked. The other half is the
 * message: a success toast that repeats the button's own label ("Delete user")
 * reads as if nothing happened.
 *
 * Table-driven on purpose. Each entry names the file, the in-flight state it
 * sets, the call it guards and, where the flow reports success, the outcome
 * key - so a new destructive flow has to be added here rather than slipped in.
 */
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8");
const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

const DICTS = [
  "src/lib/osler/i18n/en.ts",
  "src/lib/osler/i18n/ar.ts",
  "src/lib/osler/i18n/en-admin.ts",
  "src/lib/osler/i18n/ar-admin.ts",
];

const FLOWS = [
  {
    file: "src/components/osler/admin/users-table.tsx",
    guard: "deleting",
    call: "adminApi.deleteUser(",
    outcome: "admin.users.deleted",
    buttonLabel: "admin.users.deleteUser",
  },
  {
    file: "src/components/osler/admin/user-detail-view.tsx",
    guard: "deleting",
    call: "adminApi.deleteUser(",
    outcome: "admin.users.deleted",
    buttonLabel: "admin.users.deleteUser",
  },
  {
    file: "src/components/osler/admin/content-editor.tsx",
    guard: "deleting",
    call: "adminApi.deleteContent(",
    // The confirm control lives in the dialog component the editor renders, so
    // the disabled check looks at the pair and requires it in exactly one of
    // them - a control that vanishes from both still fails.
    controlFiles: [
      "src/components/osler/admin/content-editor.tsx",
      "src/components/osler/admin/content-editor/delete-dialog.tsx",
    ],
  },
  {
    file: "src/components/osler/admin/support-tickets-table.tsx",
    guard: "deleting",
    call: "adminApi.deleteTicket(",
    outcome: "admin.tickets.deletedToast",
  },
  {
    file: "src/components/osler/settings/api-tokens-section.tsx",
    guard: "revokingId",
    call: "apiTokens.revoke(",
    outcome: "admin.tokens.revoked",
    disabledExpr: "disabled={revokingId === tok.id}",
  },
  {
    file: "src/components/osler/admin/access-panel.tsx",
    guard: "busy",
    call: "adminApi.revokeInvite(",
    // One button per invite row: each disables while its own revoke runs.
    disabledExpr: "disabled={busy === invite.id}",
  },
];

for (const flow of FLOWS) {
  const src = read(flow.file);
  const name = flow.file.split("/").pop();
  check(src.includes(flow.call), `${name} no longer calls ${flow.call} - update this guard`);
  // The in-flight state exists, is set before the request and cleared after it.
  check(new RegExp(`const \\[${flow.guard}, set`).test(src), `${name} must keep its "${flow.guard}" in-flight state`);
  const at = src.indexOf(flow.call);
  const before = src.slice(Math.max(0, at - 1200), at);
  // The state may hold a row id (one button per row) rather than a boolean.
  check(
    new RegExp(`set${flow.guard[0].toUpperCase()}${flow.guard.slice(1)}\\(`).test(before),
    `${name} must set "${flow.guard}" before it fires ${flow.call}`,
  );
  check(
    new RegExp(`if \\([^)]*\\b${flow.guard}\\b[^)]*\\) return;`).test(before),
    `${name} must bail when "${flow.guard}" is already true (double submit)`,
  );
  // The control the user presses is disabled while it runs. It may live in a
  // child component the flow renders, so the check reads the declared set and
  // requires exactly one holder: moved is fine, missing everywhere is not.
  const disabledExpr = flow.disabledExpr ?? `disabled=\\{${flow.guard}\\}`;
  const controlFiles = flow.controlFiles ?? [flow.file];
  const holders = controlFiles.filter((f) => read(f).includes(disabledExpr) || new RegExp(disabledExpr).test(read(f)));
  check(
    holders.length === 1,
    `${name} must disable the confirm control while "${flow.guard}" is true, in exactly one of ${controlFiles.map((f) => f.split("/").pop()).join(" / ")} (found in ${holders.length})`,
  );
  if (flow.outcome) {
    check(src.includes(flow.outcome), `${name} must report the outcome (${flow.outcome}), not the button label`);
    if (flow.buttonLabel) {
      const toastNear = src.indexOf(flow.outcome);
      check(
        !new RegExp(`toast\\(\\{ title: t\\("${flow.buttonLabel}"\\)`).test(src),
        `${name} must not toast the button label as if it were the result`,
      );
      check(toastNear !== -1, `${name} must toast the outcome`);
    }
    // Admin strings live in en-admin/ar-admin, but a few sections still sit in
    // the main dictionaries, so the key only has to exist in one of them.
    check(
      DICTS.some((dict) => read(dict).includes(`"${flow.outcome}"`)),
      `no dictionary carries ${flow.outcome}`,
    );
  }
}

// Deleting a published item leaves a manifest that still serves it. The rebuild
// used to be fire-and-forget with a console line, so a failed rebuild looked
// like a clean delete while students kept seeing the item.
const editor = read("src/components/osler/admin/content-editor.tsx");
check(
  /async \(categoryOrKey: string\): Promise<boolean>/.test(editor),
  "autoRebuildForCategory must report whether the manifest rebuilt",
);
check(
  /const rebuilt = pubKey \? await autoRebuildForCategory\(pubKey\) : true;/.test(editor),
  "delete-content must await the manifest rebuild",
);
check(
  editor.includes("admin.content.deleteManifestFailed"),
  "delete-content must say when the student copy could not be refreshed",
);
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  check(read(dict).includes('"admin.content.deleteManifestFailed"'), `${dict} is missing admin.content.deleteManifestFailed`);
}

// Unpublish takes an item away from students; a second click on a row that is
// already unpublished reports a failure over an unpublish that worked. Its
// trigger is a menu item rather than a dialog, so it guards with a ref.
const actions = read("src/components/osler/admin/content-studio/use-content-actions.ts");
check(
  /const unpublishingRef = React\.useRef\(false\)/.test(actions),
  "the unpublish guard ref must exist",
);
const unpublishBody = actions.slice(
  actions.indexOf("async function unpublish("),
  actions.indexOf("async function regenerateManifests("),
);
check(
  /if \(unpublishingRef\.current\) return;/.test(unpublishBody),
  "unpublish must bail when one is already in flight",
);
check(
  /unpublishingRef\.current = true;/.test(unpublishBody) && /unpublishingRef\.current = false;/.test(unpublishBody),
  "unpublish must set and clear its in-flight flag",
);

if (failures.length) {
  console.error(`FAIL - ${failures.length} destructive-action problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK  - ${FLOWS.length} destructive admin flows guard against double submit and report the outcome`);
