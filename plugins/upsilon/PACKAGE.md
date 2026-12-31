# Obtaining the Upsilon simulator package

This plugin loads a **web simulator package** that you supply. Osler
does not ship it: Upsilon / Omega / Epsilon are released under
CC BY-NC-SA 4.0 (non-commercial, share-alike), so redistributing the
compiled simulator inside Osler — an AGPL project with paid plans —
is not something that licence allows. Your own copy, loaded into
your own browser, is.

## What the file must be

A ZIP (the upstream build calls it `simulator.zip`) containing, at
its root or inside one top-level folder:

- `epsilon.js` — the compiled simulator (several MB), required.
- `background.jpg` — the calculator body artwork, required.
- `simulator.html` — the upstream standalone page, optional; Osler
  ignores it and renders its own frame around the body.

Nothing else is accepted: extra files, nested archives, symlinks,
encrypted entries and oversized packages are refused, and the two
required files are checked by size and content markers before
anything is stored. The package is kept only in this browser
(IndexedDB), bound to your account on this device, and deleted on
uninstall or local reset. It is never uploaded.

## Legitimate ways to get one

1. **Build it from source — the documented route.** Upsilon is
   open source at https://github.com/UpsilonNumworks/Upsilon
   (default branch `upsilon-dev`; checked 2026-12-31 at commit
   `22ef5feec305f7a386dd1910423fc5cfd1cacbb9`). The repository
   publishes no GitHub releases, so there is no official
   `simulator.zip` download to link to. Its README documents the
   web-simulator build: install Emscripten (`emsdk` 4.0.22), clone
   with `--recursive`, check out `upsilon-dev`, then run
   `make PLATFORM=simulator TARGET=web OMEGA_USERNAME="" -j$(nproc)`.
   That produces `output/release/simulator/web/simulator.zip` —
   load that file here.
2. **Use a build the project itself publishes** for the web
   simulator, if one appears and you obtained it from the project's
   own site for your own non-commercial use. The Upsilon website's
   installer flashes a physical calculator; it is not a simulator
   package download.

"Open source" does not override the NC term: anyone may read, build
and share Upsilon non-commercially with attribution, but bundling or
hosting it inside Osler — a platform with paid plans — would be a
commercial use the licence does not grant, and an adaptation would
also have to be shared under CC BY-NC-SA 4.0, not AGPL. If Osler
ever wants to ship it built-in, that needs separate written
permission from the rights holders first.

Do not load a package from a random re-upload site: the file is
code. Osler runs it in an opaque-origin sandboxed frame with no
network access and no access to your account, but a tampered
calculator can still show you wrong answers.

## Licence notes

- Epsilon (NumWorks), Omega and Upsilon: CC BY-NC-SA 4.0
  (https://creativecommons.org/licenses/by-nc-sa/4.0/). Keep the
  attribution and licence with your copy, use it non-commercially,
  and share adaptations under the same licence.
- This plugin's own code (the Osler host surface in `src/`) is
  AGPL-3.0 like the rest of Osler; it contains no Upsilon code or
  artwork.
- Shipping NumWorks' own Epsilon instead would not help: current
  Epsilon (https://github.com/numworks/epsilon, checked 2026-12-31)
  states "All rights reserved" — NumWorks removed redistribution
  permission from version 16 — and pre-v16 Epsilon was CC BY-NC-SA
  4.0, which still bars commercial bundling/hosting. Either way it
  needs NumWorks' separate written permission.
- NumWorks is a registered trademark of NumWorks SAS, which is not
  associated with Upsilon or with Osler.
