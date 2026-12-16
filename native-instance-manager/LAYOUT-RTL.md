# Laying out a right-to-left window in egui

What this window does about Arabic, and why each piece is written the way it is.
Everything here was measured in this repository: a frame rendered under Xvfb,
captured with `xwd`, and looked at. None of it comes from reading egui's docs.

## What the window needs

The same window in two directions, with the same widgets:

- the sidebar moves to the right edge, the content takes the rest;
- the title bar keeps the brand and the project at the start of the line and the
  window controls at the end of it, which is the left edge in Arabic;
- every row reads from the right: a page title before its subtitle, a button
  before the sentence that describes it;
- text that is not Arabic (a file path, a repository name) stays left to right
  inside itself and still sits at the start of the line.

## Three egui behaviours that decide the shape of the code

**1. A label whose text reads right to left spans the width it is given.** It has
to: that is how its text gets to the right edge. The consequence is that in a
row, a widget placed after such a label is left with the remainder, which is
nothing, and it collapses to a one-character column. Every collapsed column in
this window's history was that. So: in a row, the wrapping label goes last, and a
short label that should hug its text is drawn with `align(Align::Min)`.

**2. A row laid out right to left takes the whole remaining height.** `with_layout`
hands the child every pixel left in the page, and the child centers its widgets in
it. Inside a page that pushes every following widget out of the window. So rows go
through `screens::row_ui`, which fixes the height.

**3. `sizing_pass` still paints.** Measuring a label by drawing it in a sizing
pass draws it on the screen, at the wrong place. So nothing here measures text to
decide a width. The brand and the tagline beside it are one label
(`Label::secondary`) rather than a block of two that would have to be measured to
hug.

Two more, found the hard way: `egui::Grid` inside a right-to-left row panics with
`frame_rect is nan in allocate_space`, and egui's panels nested inside a `Ui`
handed the content region the wrong width once the sidebar moved to the right
edge. The three regions of the window are therefore explicit rectangles
(`Rect`), not panels, and the title bar's two groups get a rectangle each so that
neither can be squeezed by the other's text.

## The shape that follows

- `App::ui` computes three rectangles: title bar, sidebar, content. The sidebar
  goes to the right edge in Arabic. Nothing else about the layout depends on
  direction.
- `screens::row(lang)` is the only place that knows which way a row reads, and
  `screens::row_ui(ui, lang, height, …)` is the only way a row is built.
- `screens::column(lang)` aligns a column to the start of the line, used for the
  sidebar's buttons and the toasts' corner.
- `screens::data_label(text, lang)` draws a path or a repository name: its own
  text stays left to right, and it sits at the start of the line either way.
- The title bar's controls are written in the order the language reads them, so
  close sits at the outer edge of the window in both directions.

## Checking it

```
Xvfb :99 -screen 0 1440x900x24 &
LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe OSLER_LANG=ar \
  DISPLAY=:99 ./target/debug/osler-instance-manager &
sleep 9
DISPLAY=:99 xwd -root -silent > /tmp/shot.xwd
ffmpeg -i /tmp/shot.xwd /tmp/shot.png
```

`docs/instances-en.png` and `docs/instances-ar.png` are that loop's output for
the Instances screen, kept as the reference pair: the same screen, both
directions, one real instance and one whose folder is gone.
