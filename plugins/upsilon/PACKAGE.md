# Obtaining the Upsilon simulator package

This plugin loads a **web simulator package** that you supply. Osler
does not ship it: Upsilon / Omega / Epsilon are released under
CC BY-NC-SA (non-commercial, share-alike), so redistributing the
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

1. **Build it from source.** Upsilon is open source
   (github.com/UpsilonNumworks/Upsilon). With Emscripten (`emsdk`)
   installed, the upstream README's web-simulator build produces
   `output/release/simulator/web/simulator.zip`.
2. **Use a build the project itself publishes** for the web
   simulator, if you obtained it from the project's own releases or
   site for your own non-commercial use.

Do not load a package from a random re-upload site: the file is
code. Osler runs it in an opaque-origin sandboxed frame with no
network access and no access to your account, but a tampered
calculator can still show you wrong answers.

## Licence notes

- Epsilon (NumWorks), Omega and Upsilon: CC BY-NC-SA. Keep the
  attribution and licence with your copy, use it non-commercially,
  and share adaptations under the same licence.
- This plugin's own code (the Osler host surface in `src/`) is
  AGPL-3.0 like the rest of Osler; it contains no Upsilon code or
  artwork.
- NumWorks is a registered trademark of NumWorks SAS, which is not
  associated with Upsilon or with Osler.
