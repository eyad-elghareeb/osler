# Osler Anki Setup add-on

Setup/verification companion for exporting Osler questions and flashcards
to Anki. It is **not** a delivery channel: no queue, no polling, no task
pulling, no AnkiWeb password. Export happens from the Osler website talking
to AnkiConnect on your own device (`127.0.0.1:8765`), or via a `.apkg`
download you import yourself. After exporting, sync in Anki if you want the
cards on other devices — Osler does not claim they reached your phone.

## What it does

- Checks whether AnkiConnect is installed and responding.
- If AnkiConnect is missing, asks explicitly before installing it from its
  official AnkiWeb Add-ons source (code `2055492159`,
  https://ankiweb.net/shared/info/2055492159), warns Anki may need a
  restart, and falls back to short manual steps if automatic install is not
  available in your Anki version. Never a silent install, never an
  unofficial source. The `.apkg` path stays available either way.
- Lets you add/remove the exact Osler instance origin(s) you use (any fork),
  and writes only those exact origins into AnkiConnect's
  `webCorsOriginList`. Never `*`; warns if a wildcard is already there and
  if an origin is not HTTPS (localhost development excepted).
- Creates/verifies the Osler note types (Osler MCQ, Osler Written,
  Osler Basic, Osler Cloze) with frozen field order. A same-named note type
  with different fields is left untouched and reported.
- Tests the local AnkiConnect connection. Arabic/English dialog
  (`language` in the add-on config).

## Install (until AnkiWeb publication)

The AnkiWeb add-on name/publisher account is decided at publishing stage;
this package is not published yet. Build and install from file:

```bash
python3 plugins/anki/anki-addon/build.py   # writes plugins/anki/anki-addon/dist/osler-anki.ankiaddon
```

In Anki: Tools → Add-ons → Install from file… → pick the `.ankiaddon`,
restart Anki, then Tools → Osler Anki Setup.

## Tests

```bash
python3 -m unittest discover -s plugins/anki/anki-addon/tests -v
```

Real Anki Desktop/AnkiDroid/AnkiMobile import and update behaviour still
needs verification in those clients; the unit tests cover origin
validation, AnkiConnect config merging, and note-type definitions only.
