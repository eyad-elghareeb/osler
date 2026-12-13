# Shell harness

Renders the composed app - the real `AppShell`, the real PDFs page, the real reader - as one static page, outside Next. Open `shell.html?view=pdfs` or `?view=qbank`.

```bash
bash scripts/shell-harness/build.sh --serve   # build, then serve on :8799
```

## Why it exists

Layout and feel problems live in the composition, not in one component. Two examples it found in an hour, both invisible in a diff: the PDFs page put its title 52px under the app bar where Q-Bank puts it 16px, because it used a 32px container pad and a stacked eyebrow row; and the reader's bar reported a collapsed state while staying 61px tall, because it tweened `height: auto` through Motion and a keyword has nothing to interpolate. Neither shows up in unit tests, and neither shows up when you render the component alone.

## What it is not

It is not the app. There is no server, no session, no network, no database, and no Next router. The aliases in `build.sh` stub the three modules the shell imports that cannot run outside Next. Anything that depends on real data, real auth or real routing is absent.

## Fixtures, and why they are not product behaviour

The harness needs two things that are not in the repo. Both are build-time only, both are excluded from git, and neither should ever be read as how the product behaves:

1. **A seeded content directory.** `build.sh` copies `public/osler-content` and writes a `pdf/manifest.json` with two entries pointing at two PDFs, because the shelf has nothing to open otherwise. `fixtures/sample.pdf` is a one-page document, committed because it is small. The 40-page document used for scroll and stroke measurements is generated locally and deliberately not committed; put it at `fixtures/long.pdf` and the build copies it in. Without it, the shelf still works and long-document measurements do not.
2. **A forced transition.** `NavigationStack` slides the reader subpage in from `translateX(100%)`. In the harness that transition never completes, so the reader sits offscreen and a screenshot of it is blank. Frames are taken after injecting `[style*="translateX(100%)"]{transform:none !important}`. That is a harness override. If the reader looks correctly placed in a harness frame, it proves nothing about the real slide-in.

## Measurement recipes

Scroll: set the viewport, open the long document, then step `.osler-pdf-scroll` by 500px thirty times, taking `performance.now()` deltas around one `requestAnimationFrame` per step. Report median, p95, and how many frames exceed 100ms - the tail is the thing users feel, not the median.

Stroke: select the pen, then dispatch `pointerType: "pen"` `pointerdown`/`pointermove`/`pointerup` on `.osler-pdf-ink-slot`, measuring from each `pointermove` to two completed rAFs, discarding the first sample of each stroke. Two frames at 60Hz is 33.3ms, so a median at 33.3 means the ink path adds nothing measurable to the frame cadence on that machine - it is not a latency to a visible pixel. Check the Marks counter in the frame before claiming the strokes committed.

Absolute numbers from this harness are pessimistic: it is a single-vCPU box with no GPU. Use them to compare before and after on the same machine, not as a prediction for a tablet.
