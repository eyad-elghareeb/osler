# Third-party notices

This file records what in the repository is not covered by the GNU Affero General Public License v3.0 only (AGPL-3.0-only) in
[`LICENSE`](../LICENSE), and where the terms for each item live.

## Bundled fonts

The font binaries under `src/fonts/` (web UI) and `public/fonts/` (PDF export)
were obtained from their upstream projects. All are published under the SIL
Open Font License 1.1, which requires the licence text
and copyright notice to travel with the font files. Those files are not in the
repository yet; add them before publishing a fork.

| File | Family | Upstream licence | Action |
| --- | --- | --- | --- |
| `src/fonts/cairo-arabic.woff2`, `cairo-latin.woff2` | Cairo | SIL OFL 1.1 | add OFL text and copyright line |
| `src/fonts/geist-latin.woff2`, `geist-mono-latin.woff2` | Geist, Geist Mono | SIL OFL 1.1 | add OFL text and copyright line |
| `src/fonts/oswald-latin.woff2` | Oswald | SIL OFL 1.1 | add OFL text and copyright line |
| `src/fonts/newsreader-latin.woff2`, `newsreader-latin-italic.woff2` | Newsreader | SIL OFL 1.1 | add OFL text and copyright line |
| `src/fonts/playfair-latin.woff2`, `playfair-latin-italic.woff2` | Playfair Display | SIL OFL 1.1 | add OFL text and copyright line |
| `src/fonts/jetbrains-mono-latin.woff2` | JetBrains Mono | SIL OFL 1.1 | add OFL text and copyright line |
| `public/fonts/cairo/*`, `public/fonts/lora/*`, `public/fonts/poppins/*` | Cairo, Lora, Poppins | SIL OFL 1.1 | add OFL text and copyright line |
| `src/fonts/google-sans-latin.woff2` | Google Sans | SIL OFL 1.1 | retain under the [SIL Open Font License 1.1](https://openfontlicense.org/open-font-license-official-text/) |

The OFL text is available at the [official SIL Open Font License 1.1 text](https://openfontlicense.org/open-font-license-official-text/).
The canonical practice is to ship it as `LICENSES/OFL-1.1.txt` and to list each
family's copyright line below this table.

## Content packs

`public/osler-content/**` holds question, flashcard, OSCE, article and video
data. It is **not** covered by the project licence and carries no licence header of
its own yet.

Before publishing an instance:

1. Pick a content licence (CC BY-SA 4.0 is the usual choice for medical
   education material) and state it here.
2. Add `author`, `reviewedBy`, `source` and `license` fields to each pack so
   credit travels with the content.
3. Treat the packs currently in the repository as sample data written for
   demonstration. They are not clinical reference material and have not been
   medically reviewed.

## UrWorld interface mode

`src/components/osler/qbank/urworld/` implements UrWorld, Osler's own
classic exam-style QBank runner (setting
`qbank.settings.interfaceMode.urworld`, stored value `"urworld"`). UrWorld
is an Osler name for an Osler skin: it is not affiliated with, endorsed by,
or connected to any commercial question-bank provider, and no third-party
screenshots, questions, articles or other content are bundled with it. The
questions it renders are whatever packs the instance operator published —
in this repository, the demo packs above. The same runner carries an NBME
theme (stored value `"nbme"`), named at the product owner's explicit request
to describe the exam-style chrome it imitates; it likewise bundles no
third-party questions or content and implies no affiliation or endorsement.

Third-party names that remain in the repository (for example Anki,
Cloudflare, GitHub, Google, Gemini, Telegram and Excalidraw) are used
nominatively, to name the integration or service being talked about; they
belong to their owners and no affiliation is implied.

## Drawing editor (Excalidraw)

The official `osler.excalidraw` plugin renders
[`@excalidraw/excalidraw`](https://github.com/excalidraw/excalidraw)
0.18.1 (exact pin in `package.json`), MIT-licensed, as a lazy chunk
behind the plugin surface. Its canvas fonts are copied at build time
from the package into `public/excalidraw-assets/` (gitignored; the CJK
Xiaolai fallback is not copied) and served same-origin — no CDN. The
MIT licence text ships in `node_modules/@excalidraw/excalidraw/LICENSE`;
retain it when redistributing a build. Excalidraw is a trademark of its
owners; the name is used nominatively for the integration.

## Scientific calculator emulator core

The official `osler.calculator` plugin ships
`/assets/calculator/fx991es-core-01f6b4adda1c.wasm` (source artifact
`plugins/calculator/assets/fx991es-core-01f6b4adda1c.wasm`), compiled from
`plugins/calculator/crates/fx991es-core/` in this repository. That source is adapted from
devilAPI/casio-emu-rs (GPL-3.0-or-later; full text in
`plugins/calculator/crates/fx991es-core/LICENSE`, provenance in its README), which ports
Fraserbc/u8_emu CPU semantics. No calculator firmware is included: the
emulator runs only a ROM image the student supplies, stored in their
browser only. CASIO and fx-991ES are trademarks of CASIO COMPUTER
CO., LTD., used nominatively; no affiliation or endorsement is implied.

## Dependencies

JavaScript dependencies are listed in `package.json` and
`cloudflare/worker/package.json`; each carries its own licence in
`node_modules/<pkg>/LICENSE`. Most direct dependencies are MIT, ISC or
Apache-2.0, but this has not been audited package by package. Run
`npx license-checker --summary` before a release if you need a real inventory,
and check anything copyleft before you redistribute a build.


## Project licence change

Future Osler code is offered under the standard GNU Affero General Public
License version 3 only (AGPL-3.0-only) in [`LICENSE`](../LICENSE). Commercial use
and profit are allowed. Preserve copyright, licence, and attribution notices;
modified versions must remain under AGPL-3.0-only, and users of a modified
network service must be offered its Corresponding Source under AGPL-3.0
section 13.

Copies and snapshots already obtained under the previous MIT licence retain
their MIT rights; this change does not revoke them. Copies obtained under any
earlier project terms likewise retain the rights granted when they were
obtained. Third-party components, fonts, content, names, and trademarks remain
under their own terms. This notice is a project summary, not legal advice.
