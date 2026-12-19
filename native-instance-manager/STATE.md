# State of the transition gate

> **Historical.** This describes the in-place transition that 0.6.0 removed with the Tauri app. It is kept as the record of the audit that justified that gate, not as a guide to the code that exists now; for that, see [`docs/desktop-app.md`](../docs/desktop-app.md).

Updated 18 Dec 2026. Every claim here is tied to a CI run id, a commit, or a test
name. Anything without one is reasoning, not evidence, and is marked as such.

The gate is the owner's own condition: his current install becomes the native app
in place, settings and data intact, no reinstall, no duplicate instance, no
orphaned files, and a failed transition leaves him with what he had.

## Proven

| Claim | Evidence |
| --- | --- |
| The transition refuses a machine with nothing installed, and creates no install folder, registry entry or settings. | Run 50271120029, PASS "with nothing installed the transition refused (exit 1) and created no install, no registry entry and no settings". |
| The transition refuses an Osler version it was not built for and leaves the installed bytes alone. | Run 50271120029, PASS "a 0.6.0 registration was refused (exit 1) and the installed v0.5.0 bytes were unchanged". |
| The legacy preferences are read from the copied Local Storage database, offline, with no browser. | Run 50207755933: the transition read the profile and refused the invalid settings fixture. Reader: `crates/osler-core/src/local_storage.rs`, ten tests including a crafted wrong-origin entry; 249 core tests pass. |
| Only the legacy origin can supply a setting. | `local_storage` test `another_origin_cannot_supply_a_setting`: a foreign origin and a lookalike origin with the same key names are ignored. |
| Ambiguous or unreadable preferences refuse rather than default. | `local_storage` tests for disagreeing encodings, unknown encoding marker, undecodable UTF-16, whitespace-only values. |
| A refused transition leaves the old app usable. | Runs 50207755933, 50215693183, 50220062726, 50226873744: PASS "rejected transition reopened the actual v0.5.0 GUI and preserved the original settings and registry", with the Arabic assertion. |
| A transition that fails after starting rolls back and leaves the installed app intact. | Run 50220062726: "The transition was undone. The existing app is intact." Same again in 50226873744. |
| The old app is closed the way the owner closes it, and only stopped when it has finished with the screen and has nothing running. | Probe runs 50148472193 (0.2s close after automation, 32.9s cold), 50207755933 (leftover shell), guard in `osler-windows-transition.rs`. |
| Local Apply parity: compare, review, confirm, rollback of a project patch. | Commit `e451001a` plus the Windows filesystem step in CI ("Native local patch apply and rollback preserve files on Windows"). |
| The updater verifies a real published release asset and refuses a tampered digest. | CI step "The updater downloads and verifies a real release asset" on windows-latest. |
| Both CLIs answer a shell. | CI step "Command line binary answers a shell" in both the admin and native Windows jobs. |
| The settings file survives a save: the other keys stay, and their order stays. | `settings` tests `saving_one_choice_keeps_the_others_and_their_order`, `saving_into_a_file_that_makes_no_sense_still_writes_the_choice`, `a_missing_file_is_a_first_start_not_an_error`, `a_document_that_is_not_an_object_is_refused`, `the_two_choices_and_the_root_are_read_and_unknown_keys_ignored`. |
| The instance registry is read and written in the shape the app uses, refuses a folder that is not an instance, and cannot list the same folder twice. | `instances` tests in osler-core, including `a_registry_file_is_read_and_written_in_the_shape_the_app_uses`, `adding_something_that_is_not_an_instance_is_refused_with_the_apps_sentence`, `the_same_folder_cannot_be_added_twice`. |
| The update check offers only an exact native installer on stable tags and refuses a missing digest, wrong size or corrupt bytes. | `desktop_update` tests `only_exact_native_installer_on_stable_tags_is_offered` and `refuses_missing_digest_wrong_size_and_corrupt_bytes`, plus the CI step against a real published asset. |

## Unproven

| Gap | Why it is still open |
| --- | --- |
| The in-place swap itself. | The transition has never completed. It stops at the candidate's own launch probe, which cannot run on the hosted runner. |
| The native window on any real graphics stack. | The app draws with OpenGL. The hosted runner has none ("egui_glow requires opengl 2.0+"), and the Linux fixture renders under a virtual display only. The owner decided the renderer stays as it is. |
| Uninstall entry, install location and shortcuts after a migration. | Those assertions sit after the swap in the rehearsal and have never been reached. |
| Legacy project root transfer. | The reader carries the key and the fixture can now set a root through the real picker, but no run has seeded a populated root and migrated it. |
| In-app update discovery by the shipped v0.5.0. | Needs an explicitly approved stable release; drafts and prereleases are invisible to it. |
| Anything on macOS. | The macOS jobs are cancelled or queued on every run; no macOS evidence exists. |

## Visual audit, screen by screen

Rendered on the Linux fixture at 1440x900, the Tauri app's own window size, and compared
against `reference/reference-<lang>-<theme>.png`. The renders are in `/downloads/audit/`, one file per
screen, language and theme.

| Screen | Result |
| --- | --- |
| Instances, English dark | One difference found and fixed: the sidebar footer was missing the GitHub row the page has above the version, and the version was a hardcoded string instead of the crate's own. Both rows now land on the reference's own lines (836-849 and 866-873), measured on the pixels. Remaining difference: the language toggle's "A" is a slightly different glyph at this size. |
| Instances, Arabic light | The same footer fix, mirrored: the label sits right and the icon to its right, as the page does in Arabic. |
| Configure, English dark | The three gaps are fixed and compared again: the editor's own "Configuration Editor" heading and subtitle above its tabs, the setup strip ("The setup wizard has not been finished...", "Settings file version 1", "Finish setup"), and the fields inside their card. The strip's Finish setup asks the window for the wizard. Row spacing was closed too, from the page's own numbers (`.field { margin-bottom: 0.875rem }` is 14px, `.hint { margin-top: 0.375rem }` is 6px), and both now end the fold on the same field. Remaining difference: the strip's dot, which is the one deliberate difference (below). |
| Sidebar, every screen | The reference sidebar has eleven rows, including "Upgrade" between Instance Updater and Configure. The native sidebar had ten. Being built now: the planner is in `crates/osler-core/src/upgrade.rs` (moved out of the Tauri backend, seven tests, the same order and the same refusals), the screen itself is next. |
| Upgrade, English dark | Unfinished, not done: it cannot run an upgrade yet. Drawn and compared. The heading, subtitle, the form card with the version field and its hint, the content-backup checkbox with its hint, and both buttons inside the card all match the reference's layout. Check the plan runs the shared planner: on the fixture it produces the plan card with "From no recorded version to v1.1.0", the four honest refusals, and the steps in order. Differences: the checkbox is the window's own, not the browser's, so its box is drawn slightly heavier. Run the upgrade is drawn unavailable, in the page's disabled colours, because its commands are still in the Tauri backend; NOT-WIRED.md carries that row and the two inputs the plan cannot see. Until both are wired this screen is not 1:1, whatever it looks like. |
| Content, English dark | All four differences closed. The two term paragraphs (`uid`, `manifest`) are in place of the one sentence the window used to say there; the "Check a file before importing anything from it" card is built, with its "Import check (reads only)" line, its description, its Choose a file button and its answer; the "Nothing is broken" line now comes after the card, as the reference has it; and the summary no longer reads "0 packs packs". The card's answer is the page's own validator, moved into `osler_core::content_check` with seven tests: on a deliberately bad file it reported the one pack it would create and the four problems with it (a uid with capitals and a space, a missing title, an unknown type, empty items), then said nothing was written. |
| Content, remaining | None: the term paragraphs stop at the page's own 46rem now, and wrap where the reference wraps. |
| Dashboard, English dark | Two differences fixed: the stat tiles' labels are uppercase with the page's letter spacing, their values are 28px, and each carries the page's own icon at the bottom corner in the primary colour at 18% opacity; the GitHub card is next. The reference's "Content packs" tile shows "•••" only because its capture was taken while the count was still loading, which is a timing artefact and not a difference. |
| Dashboard, English dark (second pass) | The GitHub card is the page's one row now: the mark, the title and its line, and the repository as a chip on the far end that opens it. |
| First-Time Setup Wizard, English dark | Two differences fixed. The fields carry the page's own starting values ("Osler", "Medical Study Platform", "Osler Team", the repository URL) because a key the config file does not carry now leaves the default alone instead of blanking the field. The footer is the page's row: Previous at the start, drawn unavailable on the first step rather than missing, and Next at the far end above the hairline. |
| First-Time Setup Wizard, English dark (spacing closed) | The card's header and the field rhythm now use the page's own computed numbers, measured off the reference rather than read off the stylesheet: the `h2` at its 1.5rem of a 14px base with the browser's `margin-block-start` above it, the description at 0.875rem, `.label { margin-bottom: 0.4rem }`, `.input { padding: 6px 12px }`, and a field pitch of 101px. The five boxes now land within 4px of the reference's, and the last one on the same row. |
| Instance Generator, English dark | One difference fixed: Next sits on the far end of the step's row, away from Check again and Install everything, which is where the reference puts it. The reference's red "TypeError" line on that card is the stub not answering the probe, not a difference in the window. |
| Admin Console, English dark | One difference fixed: the page's header on this screen carries no icon, so the window no longer draws one. Everything else matches: the address card with its field, its help line and Open admin console, the line under it, and the Go straight to card with its seven buttons. The cards run a few pixels taller than the reference's, which is the same few pixels the rest of the pass has been closing. |
| Instance Updater, English dark | Layout and copy now follow the page: the target card holds the folder, its Browse and Check for Updates; the safety copies sit under it with the page's own title and empty line; the Update from GitHub card holds the repository, its own Check for updates and Apply update and the "Never changed" note; and the local-source card follows. Browse is a folder chooser drawn in egui, since the window takes no dialog crate: a path, the folders under it, and Open. Still different: the page's red TypeError strip is its stub failing and is not reproduced, and the page's apply runs straight from the card where the window still asks once before it writes. || Cloud services, English dark | One difference fixed: the Worker URL box carries the page's placeholder (`https://your-worker.workers.dev`) and the line under it that says where the URL comes from. Everything else matches, the section labels, the three cards, their buttons and their descriptions. |
| Instance Updater, the acting half | Proven against throwaway instances built for the purpose, never a real one, with the token in a throwaway config dir. The check is read-only (the tree hash is identical before and after). The apply lands: on a fixture holding main's core files with one file missing, the plan reported that one addition, the first click wrote nothing, the second wrote the file, wrote the commit marker (.osler-core.json with main's commit, the date and the file count) and left a safety copy at .osler-backup/core-<stamp>; content, settings and local-only files were untouched. The half-way path is proven too: with one file modified inside a read-only folder and one file added, the run reported success=false, failed=2, named both failures ("Could not stage src/app/globals.css: Permission denied (os error 13)", "src/app/layout.tsx (not attempted after the update stopped)"), wrote no commit marker, left the modified file's old bytes in place and still made the safety copy. A directory sitting where a core file must go is caught earlier, by the plan itself: "src/app/layout.tsx: not a regular path inside the selected instance.", with nothing offered to apply. Proof scripts: /tmp/osler-apply-five.sh (apply), /tmp/osler-apply-half.sh (half-way), /tmp/osler-apply-fail.sh (the plan's path guard). || Prerequisites, English dark | Matches once the reference can render at all. Its capture used to show only a TypeError, because the harness stub returned null to `check_prerequisites` and the page printed the exception; the stub now answers with the same fixture the window sees, so the comparison is real. The header icon the window drew is gone, since the page draws none here. The strip, the four rows, their badges, their details and the Install / Fix button all match; the version strings differ only because the reference reads the stub's fixture and the window runs the real probes on this machine. Two wording deltas closed after that pass: the version column prints the number alone, as the page does (no leading `v`, and no `git version ` preamble - the probe hands back `git version 2.34.1`, the page prints `2.34.1`), and the Cloudflare row no longer carries an `Unauthenticated` pill, since the page's row is bare and its state lives in the detail line. Renders: `audit/pair5-prereq.png`. |
| Run & Publish, English dark | The Build tab is the page's one column now: its own "Build & Run" heading and subtitle, one action row with Run build, Run start, Stop in the page's red, the address at the far end and Clear logs, the "Build uses bun if available, otherwise npm." line, then Logs and Preview as underlined tabs over a single panel. The page's words replace the window's own ("Run build", "Run start", "Clear logs", "Logs", the empty state and the note). The Preview panel says what it is, in the page's own words plus one sentence: this window has no browser inside it, and the address opens in the user's browser. The embedded preview is a capability the replacement does not have, by the owner's decision; see the deliberate differences below. || Migrations, English dark | Restructured to the page after a reference render made the gap visible: the page's subtitle and reassurance strip word for word, a Check again button in the header, "Go back to an earlier point" first with the restore-proof line folded into it, then "Copies in the cloud" with its Bucket field and Save, then the database cards. The window's own "Recorded instance version" card is gone: the page has no such card and no `migrations.version` keys, and the value it read comes from `upgrade_probe::read_recorded_version`, the same call the Upgrade screen makes for its plan's from-version (`screens/upgrade.rs:216`, `:245`), so nothing is lost. What still differs is deliberate and recorded: the go-back card says putting a database back is not offered here and why, the proof line says running a new rehearsal needs a scratch database this window may not create, and the bucket field records where copies would go while Copy to the bucket and Delete older copies stay unavailable. || Dashboard, Cloud services, Prerequisites | Compared structurally, reference above window, English dark at 1440x900: the same sections, cards and order on all three. What differs is wording inside the cards (the window prints `v22.24.0` where the page prints `22.24.0`, and adds an `Unauthenticated` label beside the Cloudflare row the page leaves bare), not structure. |
| Instance Generator, English dark | Compared and fixed. The reference render first had to be made usable: the stub answered `null` to its prerequisite call and the page drew a red TypeError, and then the stub's Cloudflare item was named `cloudflare` where the page looks for `cloudflare_auth`, so the page hid its own warning strip. With the stub answering what the window's fixture answers, the page shows the amber strip (the window had it), two buttons on the Cloudflare row, and a footer of Check again / Install everything / Next at left, middle and right. The window had neither the two buttons nor the centred footer. Fixed: Log in (the same `install_prerequisite` call the page makes, off the UI thread) and Create free account (the page's sign-up address in the browser), the version column dropped from that row so the buttons fit, and the footer drawn as three measured cells so the forward button cannot be pushed off the card. Renders: `audit/pair2-instance.png`, `audit/nat-inst-bottom.png`. Later wording fix on the prerequisite card's own rows: versions print as the page prints them (no `v`, no `git version ` preamble) via `prereq::plain_version`, the one function both screens use. Renders: `audit/pair5-instance.png`. |
| Instance Updater, English dark | Compared and fixed. The page has three cards: the target, the safety copies, the GitHub update. The window had a fourth, "Compare with local Osler source", which the page's own comment says only works in a developer checkout and fails on a shipped installer; it is removed from the view (the comparison code still backs the check, so nothing that reads it changed). The page's green protected-data strip was missing from the card that reports what a check found; it is there now, with the page's own lines. Render: `audit/instance-updater-en-dark.png`. |
| Admin, English dark | Compared: matched. The same two cards, the same address field and the same shortcut chips, in the same order. |
| Wizard, Instance, English dark | Compared: matched. The stepper, the card, the fields and the footer navigation are the page's own, in the same order; the window's field spacing is a few pixels looser. Run & Publish was compared and rebuilt (`f8109246`); Migrations was compared and rebuilt (`23782050`, `3dc4d353`, `b2d89a26`). |

## Not built, so not verifiable

| Gap | Note |
| --- | --- |
| A first-install native installer. | The only Windows installer in the repository is the transition, `osler-native-<v>-windows-x64-setup.exe`, which upgrades an exact v0.5.0 install. Nothing packages the native app for a machine with no Osler on it. |
| The controls in `NOT-WIRED.md`. | 189 lines of drawn controls whose commands still live in the Tauri backend. |
| The full visual audit. | Screen-by-screen comparison against the Tauri reference renders, on the Linux fixture. |
| A first-install native installer. | Only the transition installer exists, so there is nothing that puts the native app on a machine with no Osler. |

## Prerequisite installs, per platform

The installers are not the same on every desktop, and the page offers the same
button everywhere. The window now decides before it draws: `osler_core::prereq::install_plan`
returns an `InstallPlan` per tool (automatic, or the manual command and download
page), and a row only carries a button where `automatic` is true. A row the app
cannot serve shows the reason and the exact command instead, and the automatic
pass and "Install everything" install what they can and name what they skipped.

| Tool | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Node.js | automatic: `winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements` | manual: `brew install node@22`, nodejs.org/en/download | manual: `sudo apt install nodejs npm`, nodejs.org/en/download |
| Git | automatic: `winget install -e --id Git.Git ...` | manual: `xcode-select --install`, git-scm.com/download/mac | manual: `sudo apt install git`, git-scm.com/download/linux |
| Wrangler | automatic through npm when the global npm folder is writable; otherwise `npm install -g wrangler` by hand | same rule: `npm install -g wrangler`, or `sudo npm install -g wrangler` when npm's prefix belongs to root | same rule as macOS |
| Cloudflare login | automatic (`wrangler login`) when Wrangler is found the way the probe finds it | same | same |

Nothing anywhere pipes a remote script into a shell: the only network steps are
winget's own package install and npm's install of the wrangler package. The
login is a detached spawn of `wrangler login` (or `npx --yes wrangler login`
when only a project-local Wrangler exists); on Windows it goes through
`cmd /C start`.

Evidence: Linux is proven from this box - `npm install -g wrangler` fails with
`EACCES` here because npm's prefix is `/usr` and `/usr/lib/node_modules` is
root's, which is exactly the halfway failure the plan now prevents, and the
plan's own answer for this machine is printed by the core test
`this_machine_gets_a_plan_for_every_tool`. The Windows winget path and the
macOS paths are reasoned from the package ids in microsoft/winget-pkgs and the
platforms' own installers, not run. Renders: `audit/prereq-nobin-en.png`,
`audit/prereq-nobin-ar.png`, `audit/instance-manual-en.png`,
`audit/instance-installall2-en.png` (Install everything listing three skipped
tools), `audit/prereq-final-en.png` (Wrangler found, so the page's own Install /
Fix is back), `audit/instance-final-ar.png`.

## Deliberate differences from the reference

Places where the window does not match the Tauri app's rendering on purpose. Each one needs a
reason that survives the next person who notices the mismatch and reaches for "fix".

| Where | Difference | Why |
| --- | --- | --- |
| Migrations, Save a point | The page puts a bookmark button between Check and Back up, and the card had none, while the undo card below carried a dead one of its own. It is now on the card where the page has it: it asks D1 for the current Time Travel point, writes it into the project's own record (`d1_bookmarks::capture`, reading the live database and changing nothing), and the list above refreshes from the file it just wrote. The undo card keeps only what it is for - reading the last five points - and says plainly that putting a database back is not offered here and why. Proven here: pressing it on a fixture with no token produced the refusal in the card, and the module's tests cover both bookmark output shapes and that the same point is not recorded twice (`audit/migrations-en-dark-point.png`). Not proven: a real point taken from a live database. |
| Migrations, Back up now | The card's backup button was dead. It now takes the same backup the shipped app takes, through the same code path (new `osler_core::d1_export`: table by table, data only, one joined file, sha256), and shows the file name, its size and the digest where the button is. It reads the live database and writes a local file, so it changes nothing and needs no confirmation. Proven here: pressing it on a fixture with no Cloudflare token produced the refusal sentence in the card with wrangler's own reason under it (`audit/migrations-en-dark-backup.png`), and the new module's tests cover the table-list parsing, the virtual-table sentence and that a refusal leaves no backup file and no staging folder behind (the shipped app's version does leave one; the native path removes it). Not proven: a real backup of a real database, which needs a token and a live D1 database I do not have. |
| Migrations, Apply | The card's Apply was a dead button. It is now the second half of the Check it belongs to: Check reads the pending files, Apply stays unavailable until a finished review found something to apply, pressing it opens the confirmation with the count, the database, the rehearsal status and both warnings, and confirming takes that same review, rechecks it in the core, saves a Time Travel bookmark and only then dispatches. The outcome is kept in three states, never merged: verified, unconfirmed (some migrations may have run) and refused (nothing was dispatched). Proven here: a review that refuses keeps Apply unavailable and shows the reason in the card (`audit/migrations-en-dark-check.png`); the confirmation itself, drawn from a review built for the render only (`OSLER_MIGRATIONS_DRAW_FIXTURE`, inert: confirming it runs the same gated path, which then refuses for want of a real target) in both directions (`audit/migrations-en-dark-confirm.png`, `audit/migrations-ar-dark-confirm.png`); and the dispatch itself, covered by the core's `apply_with` tests against a fake runner. Not proven: a real dispatch to Cloudflare, which needs a live D1 database I do not have and will not create. |
| Run & Publish, the embedded preview | The page draws the running site inside its own panel; this window has no browser inside it and opens the address in the user's browser instead. | The old app is a webview, so an iframe costs it nothing. This window is drawn by egui through eframe, and a webview inside it would mean adding wry and placing a child OS window over the panel every frame, hiding it whenever another screen or dialog is in front, and shipping the WebView2 loader on Windows. The owner was shown that trade and chose the browser, so this is a decision rather than a gap to close. If it is ever revisited: wry's `build_as_child` takes the window handle eframe already exposes (`impl HasWindowHandle for Frame`), so it is a day's work plus the two dependencies, provable only on a machine with a real graphics stack. |
| Instance Generator, the prerequisite card's error line | The reference shows a red "Error: TypeError: Cannot read properties of null (reading 'items')"; this window shows "Loading…" until the probe answers. | That line is the reference harness's stub failing to answer the probe, not a state the app can be in. The page prints whatever exception it catches, so the stub's own bug is rendered as if it were the app's. Reproducing it would mean drawing a fake failure on a working screen. |
| Configure, the setup strip's dot | The reference draws no dot; this window draws one in the palette's accent. | The page writes `background: var(--warning)` and its stylesheet never defines `--warning`, so its dot has never rendered. An amber dot is what tells an admin at a glance that the settings still hold their starting values, so it stays. Matching the reference here would mean reproducing a bug. |

## The version the app reports

One number, `DESKTOP_VERSION` in `main.rs`: the release version, overridable at build time with
`OSLER_DESKTOP_VERSION` (which `build-transition.ps1` sets). The footer, About, the diagnostics file
and the update comparison all read it. The crate version is that release version, and two tests hold
the rule: it must be a plain X.Y.Z, and it must be newer than the 0.5.0 the transition replaces,
because the installer refuses anything at or below it.

## What would change the answer

One run, on a local session of his PC, of the transition installer against his
own v0.5.0 install. That is the only thing that can prove the swap, the native
window, the uninstall entry and his settings together. It needs a build to send
him, which needs his approval first.
