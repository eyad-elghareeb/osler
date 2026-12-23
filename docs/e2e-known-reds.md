# Known reds in the UI suite

State as of 23 December 2026: the suite reached 120/120 locally
(`E2E_SERVER=prod npm run test:ui -- --strict`, prod static export) and merged
to dev in PR #454 (merge `d8be9e7a`), closing the 98 passed / 19 failed /
1 unverified of 118 this file's older entries describe. The last reds were
mostly real races, not flakes: a reopen tap during a sheet's fly-out being
swallowed (tap-through through the close hold, deferred-dismiss suppression,
focus outside a modal side sheet), gestures judged by handler time instead of
event time, and harness stubs that answered the wrong route (student
question-banks). One flow broke again the same evening for a harness reason
worth remembering: written fast grading stubbed the Gemini proxy with the fast
JSON, but decisions is the default grading mode and asks first through the
same proxy URL - the decisions parser refused the payload, the failure was not
"unavailable", and the student got the manual card. A stub on a shared URL
must branch on the endpoint in the request body. The entries below are the
21 December record, kept because their triage lessons still apply.

Older state, 21 December 2026, from run 50721673330 (92 flows: 77 ok, 13 fail,
2 unverified). The quiz admin-preview flow, red in earlier runs, passed here -
its options were on the page but outside the dialog node the flow queried, so
treat that red as a scoping flake rather than a defect unless it returns. Read this before re-triaging any of them; several have already
been triaged twice and the second reading was wrong.

The four layout items cannot be fixed by reading: they need the rendered page.
The suite serves a static export and drives real Chrome in CI, and every
failing flow now writes its screen at 1280x900 and 820x1180 plus the computed
widths of the panels on it into the `ui-report` artifact. Look there first.

## Where things stand, and what to do first

1. **The AI settings Save bar is under the assistant pill.** The placement flow
   photographs the screen and measures it: the "Ask the assistant" floating
   button covers the Save at 1280x900 and at 820x1180 (28px of the button). The
   bar covers no field at either width. Whether the bar stays is the owner's
   call; the fix is one line, either lift the bar or move the pill.
2. **The notes body does not reach the store.** Typed title persists, typed body
   does not, the note sits unfiled, and the list after a reload shows no title
   for it. Three symptoms, one flow, all measured - start with why the body
   write is lost.
3. **The editor does not load a draft body** even though the stub serves the
   real pack that contains the stem the flow looks for.
4. **The six quiz/qbank reds** (explanation panel 36px, collapsed panel, the
   proximity sidebar, the tracker pane, flagging, three gestures) are still
   real and still unmeasured. The coach-mark was tested as their cause and was
   not it.

## A bug class worth knowing before you trust a green

`world.mjs` answers `/v1/**` from one long `if` chain, so an early generic
branch silently swallows a specific route. It has happened twice:

- `/v1/health` was matched by a generic `endsWith("/health")` and the admin
  health page threw on the wrong shape.
- `endsWith("/config")` matched `/v1/admin/config` for **every method**, so the
  AI providers panel never received a config: it showed the voice catalog's
  defaults as if they were the instance's settings, and its Save PUT was
  answered and discarded by the same branch. The panel looked configured and
  the save looked saved. Every earlier green and red about that panel was
  measured against `{ok:true}`.

When a stub answer looks too clean, check which branch answered. `apiMisses`
only records routes nothing matched, so a wrongly-matched route is invisible
there.

## The coach-mark was tested and it was not the cause

The first-visit guide paints a dimming layer over the quiz screen and the
screenshot of the "36px" explanation panel shows it up at step 1 of 14. That
made "one overlay, six reds" the obvious reading. Seeding the walkthrough keys
for every flow tested it: the six flows did not move, and the two flows that
exist to test the guide went red because the guide could not open. So the
guide is a real condition the tests must account for (the harness now starts
as a returning student, and the two guide flows ask for `tours: "unseen"`),
but it is not what makes the explanation panel 36px or the tracker pane fail
to open. Those are still real and still unmeasured.

## Real app defects

| Flow | Cause |
| --- | --- |
| quiz › the explanation panel settles at the split's own width | The column renders at 36px, the folded rail width, and stays there. Needs the rendered page. |
| quiz › the collapsed panel stays mounted and inert at its own width | Same component: 36px open and 36px collapsed, so the width is never applied. |
| quiz › the proximity sidebar folds when the pointer leaves and opens when it returns | The open half of the behaviour does not happen. |
| account › a note is autosaved to the store and survives a reload | The note reaches IndexedDB, the page after a reload shows "Unfiled · 1 note" and no title. Cause not yet known: an empty stored title and a title filed one level down look identical from outside. The flow now prints the record's title, folder, body-marker and row count. **Not data loss** - the store holds the row. |
| editor › opening a draft loads its body into the editor | The stub serves the real pack (`public/osler-content/qbank/cardiology/acute-coronary/questions.json`, which contains the 52-year-old stem) and the editor renders an empty body. |
| editor › a content admin can save but never publishes | The saved item never appears in the studio list. Needs a look at which list the studio reads. |
| qbank › the studio tabs switch to the tracker and exams | Probably the first-visit coach-mark (`components/osler/walkthrough/spotlight-walkthrough.tsx`) painting a dimming layer over the Tracker tab, which the harness hits because it uses a fresh profile. Verify before calling it an app defect. |
| qbank › flagging a question writes the flag to the progress store | Blocked behind the same pane; the control is never found. |
| qbank › the three tracker-sheet gestures | Blocked behind the same pane. They have failed every run, so they are not noise, but they cannot be judged until the pane opens. |

## Flow claims that were wrong

| Flow | Cause |
| --- | --- |
| settings › a saved voice rate comes back from the endpoint | **Green.** Was reading the stub's `world.configSaves`, which the shadowed `/config` branch never filled; it now asserts on the PUT the page records itself, and the round trip (save 500000, reload, read back, warning shown, back to 200000, warning cleared) passes. |
| studio › an OSCE station opens with its task and takes an answer | Asks for a station titled exactly "Acute Chest Pain"; the shipped station is "Acute Chest Pain - Aortic Dissection" (`osce-card-001`) inside the Cardiology folder, and the hub lists folders. Fix: open the folder, then the station by id. |
| settings › the AI settings screen's Save sits at the end of the stack | **Green as a flow, red as a finding**: it fails because the assistant pill covers the Save. That is the product defect in item 1 above, measured rather than described. |
| studio › a PDF opens on the page the link names | `/pdfs` takes `?article=<file>` for a file and `?uid=<pack uid>` for a pack. The flow passes a uid as `article`. Changed to `?uid=`; still does not mount the reader, so the claim or the param needs one more look. |

## Product questions this suite surfaced

- **The first-visit guide is fourteen steps on the quiz screen** ("QUIZ GUIDE
  1 of 14") and it paints a dimming layer that intercepts the first click, so
  the Tracker tab and the flag control are unreachable until it is dismissed.
  The tests should dismiss it or deep-link the tab; whether fourteen steps is
  the right length in front of a student who came to answer a question is a
  product decision, not a test one.

## Fixture gaps that look like defects

Five times tonight a hole in the stub read as a bug in the product. Before you
believe a screen is broken, check `apiMisses` in the report - it names every
request nothing answered.

| What the screen says | The missing stub |
| --- | --- |
| "Could not load the instance keys. This list may be out of date." on the AI providers card | `GET /v1/admin/ai/instance-key` (also `/v1/admin/ai/caps` and `/v1/admin/ai/usage/daily`) |
| "the videos hub does not list the shipped ECG video" | nothing missing - the hub lists folders and the video is one level down |
| "the OSCE hub does not list the shipped station" | the station ships as "Acute Chest Pain - Aortic Dissection" inside the Cardiology folder; the flow asked for a title that never existed |
| "a content admin can save but never publishes" | the stub records the save but never adds the item to the content list it serves |

## Handoff

Start with the four items under "Where things stand". Two of them (the assistant
pill over the Save, and whether the bar stays at all) are the owner's decisions,
so ask before changing either.

Do not trust: `world.configSaves` (untrusted, see above); any green on a flow
whose screenshot shows the QUIZ GUIDE; and any claim that a route, a card or a
list is wrong without the element that renders it - four of tonight's reds were
content looked for one level up.

## Not yet tests

| Flow | Why |
| --- | --- |
| quiz › Escape dismisses a dialog stacked above the settings dock | Unverified: it needs an uploaded photo to produce a thumbnail to open, and the harness upload yields none. It reports what it could not find rather than passing. |
| motion › animations behind a modal pause and resume | Unverified: nothing animates at rest on any of the four surfaces (0 animations in the document), so the pause cannot be observed. It measures nothing and says so. |

## Fixed tonight, for the record

- `audit:form-labels` walks the admin settings surfaces and fails on any form
  control with no accessible name. It found 17 controls across six files, two
  of which (the voice panel's fields and the caps card) had been shipped
  unlabelled. Widening it past admin settings is todo-01MAAYB1WZNBK5WD6BRJQH36Q.
- The admin settings section lives in the URL: linked, reloaded, stepped back.
- One Save for the AI settings screen, at the end of the card stack, tracking
  whether the screen is dirty.
- The e2e coverage audit is part of prebuild; it refuses a route that is
  covered while still listed in `uncovered-baseline.json`, which failed a run
  before any flow started.
