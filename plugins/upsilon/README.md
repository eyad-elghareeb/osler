# Graphing calculator (NumWorks) — `osler.upsilon`

Official, off by default: install it from Settings → Plugins. A full
page, a draggable/resizable floating widget, a context-menu entry and
a search entry. The plugin id keeps its historical `osler.upsilon`
name so existing installs survive; the simulator is NumWorks' own.

## Official embed, no file to load

This frames the official NumWorks simulator embed,
`https://www.numworks.com/simulator/embed/` (368×720), which
NumWorks publishes for embedding on webpages for free — see
https://www.numworks.com/simulator/embed/how-to/ and `PACKAGE.md`.
There is no `epsilon.js` to supply any more.

Osler deliberately does **not** load NumWorks' companion
`embed.js`: that script would run in the Osler page, on the account
origin. The simulator runs in a sandboxed cross-origin frame
instead, so it cannot reach your Osler account, cookies or storage,
and Osler sends it no account data.

## Trade-offs, plainly

- **Internet required.** The simulator loads from numworks.com every
  time; it does not work offline (the manifest says `online-only`
  and declares `www.numworks.com`).
- Your browser connects to NumWorks inside the frame; their
  cookies/privacy policy apply there.
- State lives in the frame (NumWorks' origin), not in Osler;
  closing the widget/page ends the session.
- No QBank/Notes button and not available in exams (it includes
  Python), same as before.

NumWorks is a trademark of NumWorks SAS. Osler is not affiliated
with or endorsed by NumWorks.
