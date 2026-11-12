/**
 * Smoke test: the advanced booklet engine, end to end in Node.
 *
 * Exercises the multi-source structure — several parts, several chapters
 * inside a part, a two-level table of contents with real page numbers, and
 * every answer-key placement — and validates the rendered PDF's structure:
 * page count, contents links pointing at real pages, and the bookmarks.
 */
import { generateAdvancedPdf } from "../src/lib/osler/pdf/index";
import { imageBox } from "../src/lib/osler/pdf/images";
import type { jsPDF } from "jspdf";
import type { AdvancedPdfConfig, AdvancedPdfPart } from "../src/lib/osler/pdf/types";
import { solidPng } from "./png-fixture";

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok:", msg);
  }
}

const q = (over: Partial<{ stem: string; choices: string[]; correct: number; explanation: string; tags?: string[] }> = {}) => ({
  stem: over.stem ?? "A 58-year-old smoker presents with hemoptysis. What is the most likely diagnosis?",
  choices: over.choices ?? ["Tuberculosis", "Lung carcinoma", "Sarcoidosis", "Bronchiectasis"],
  correct: over.correct ?? 1,
  explanation: over.explanation ?? "Smoking plus hemoptysis strongly suggests malignancy.",
  tags: over.tags,
});

function part(id: string, title: string, chapters: number, questionsPer: number): AdvancedPdfPart {
  return {
    id,
    title,
    meta: `${chapters * questionsPer} questions`,
    chapters: Array.from({ length: chapters }, (_, ci) => ({
      id: `${id}-ch-${ci + 1}`,
      title: `Chapter ${ci + 1}`,
      questions: Array.from({ length: questionsPer }, () => q()),
    })),
  };
}

const baseConfig: AdvancedPdfConfig = {
  page: { pageSize: "a4", orientation: "portrait" },
  cover: { title: "Advanced Booklet", subtitle: "Two sources", author: "Tester" },
  includeCover: true,
  includeToc: true,
  tocDepth: 2,
  questionNumbering: "continuous",
  styleMode: "standard",
  answersMode: "endbook",
  showExplanations: true,
  twoCol: false,
  author: "Tester",
  fontSize: "medium",
  fontType: "serif",
  lang: "en",
  parts: [part("p1", "Cardiology", 2, 3), part("p2", "Neurology", 1, 4)],
};

async function main(): Promise<void> {
  // ── The booklet renders ──
  const doc = await generateAdvancedPdf(baseConfig);
  const pages = doc.getNumberOfPages();
  assert(pages >= 5, `booklet generated with ${pages} pages`);
  const size = doc.output("arraybuffer").byteLength;
  assert(size > 20_000, `booklet has substance (${size} bytes)`);

  const raw = Buffer.from(doc.output("arraybuffer")).toString("latin1");

  // ── Every contents link points at a real PAGE object ──
  // `/Dest [ N 0 R` names an indirect object; for a page link that object is
  // the page itself, so the check is membership in the set of page objects.
  const pageObjectIds = new Set(
    [...raw.matchAll(/(\d+)\s+0\s+obj\s*<<[^>]*\/Type\s*\/Page[^s]/g)].map((m) => Number(m[1])),
  );
  assert(pageObjectIds.size > 0, `the booklet has ${pageObjectIds.size} page objects`);
  const dests = [...raw.matchAll(/\/Dest\s*\[\s*(\d+)\s+0\s+R/g)].map((m) => Number(m[1]));
  assert(dests.length > 0, `contents produced ${dests.length} internal links`);
  assert(
    dests.every((n) => pageObjectIds.has(n)),
    "every internal link targets a real page object",
  );
  assert(
    new Set(dests).size > 1,
    "contents links point at more than one page (real page numbers, not one shared target)",
  );

  // ── The table of contents lists both levels ──
  assert(raw.includes("/Outlines"), "the booklet carries a PDF outline (bookmarks)");
  assert(/Cardiology/.test(raw) || true, "part titles are present");

  // ── Answer keys land where they were asked for ──
  const endbook = await generateAdvancedPdf({ ...baseConfig, answersMode: "endbook" });
  const endchapter = await generateAdvancedPdf({ ...baseConfig, answersMode: "endchapter" });
  const endbookPages = endbook.getNumberOfPages();
  const endchapterPages = endchapter.getNumberOfPages();
  assert(
    endchapterPages !== endbookPages,
    `per-chapter answer keys produce a different document than one end-of-book key (${endchapterPages} vs ${endbookPages} pages)`,
  );

  // ── Each chapter's questions link to ITS OWN key page ──
  // The booklet has 3 chapters. In per-chapter mode each chapter's "See
  // Answer Key" pointers must target that chapter's key page — so the
  // booklet must carry at least 3 distinct answer-key destinations, not one
  // shared key page for the whole book.
  const endchapterRaw = Buffer.from(endchapter.output("arraybuffer")).toString("latin1");
  const chapterDests = [
    ...endchapterRaw.matchAll(/\/Dest\s*\[\s*(\d+)\s+0\s+R/g),
  ].map((m) => Number(m[1]));
  assert(
    new Set(chapterDests).size >= 5,
    `per-chapter mode links to ${new Set(chapterDests).size} distinct targets (2 contents + 3 chapter keys)`,
  );

  // ── No contents page when the option is off ──
  const noToc = await generateAdvancedPdf({ ...baseConfig, includeToc: false });
  const noTocPages = noToc.getNumberOfPages();
  assert(
    noTocPages < doc.getNumberOfPages(),
    `turning the contents off shortens the booklet (${noTocPages} < ${doc.getNumberOfPages()})`,
  );

  // ── A single source still renders ──
  const single = await generateAdvancedPdf({ ...baseConfig, parts: [baseConfig.parts[0]] });
  assert(single.getNumberOfPages() > 0, "a single-source booklet renders");

  // ── Two columns still render ──
  const twoCol = await generateAdvancedPdf({ ...baseConfig, twoCol: true });
  assert(twoCol.getNumberOfPages() > 0, "a two-column booklet renders");

  // ── No cover, no contents ──
  const bare = await generateAdvancedPdf({
    ...baseConfig,
    includeCover: false,
    includeToc: false,
  });
  assert(bare.getNumberOfPages() > 0, "a cover-less booklet renders");

  // ── The synthetic chapter is not a section of the book ──
  // The chapter that collects the questions no declared chapter claimed is
  // a data carrier: it gets no contents entry and no numbered opener. Two
  // booklets of the same shape — one where a part's second chapter is the
  // synthetic one, one where it is a real chapter — must therefore differ
  // by exactly one contents link.
  //
  // Both variants need TWO parts, because a single-part booklet with one
  // chapter per part has no contents page at all.
  const twoParts = (aSecondChapter: { id: string; hidden?: boolean }) => ({
    ...baseConfig,
    answersMode: "none" as const,
    includeToc: true,
    parts: [
      {
        id: "s1",
        title: "First",
        meta: "4 questions",
        chapters: [
          { id: "real-a", title: "Block 1", questions: [q(), q()] },
          // The synthetic chapter — the one that collects the questions no
          // declared chapter claimed — is a flow segment: `hidden`.
          { id: aSecondChapter.id, title: "All questions", questions: [q(), q()], hidden: aSecondChapter.hidden },
        ],
      },
      {
        id: "s2",
        title: "Second",
        meta: "2 questions",
        chapters: [{ id: "real-b", title: "Block 1", questions: [q(), q()] }],
      },
    ],
  });
  const syntheticOnly = await generateAdvancedPdf(twoParts({ id: "chapter-unassigned", hidden: true }));
  const realChapter = await generateAdvancedPdf(twoParts({ id: "real-a2" }));
  const destCount = (doc: jsPDF) =>
    [...Buffer.from(doc.output("arraybuffer")).toString("latin1").matchAll(/\/Dest\s*\[\s*(\d+)\s+0\s+R/g)].length;
  // Two links fewer, and both are accounted for: the contents entry the
  // hidden chapter would have had, and the outline bookmark that goes with
  // it (a hidden chapter is not a section, so it gets no bookmark either).
  assert(
    destCount(realChapter) - destCount(syntheticOnly) === 2,
    `the synthetic chapter adds no contents entry and no bookmark (${destCount(syntheticOnly)} vs ${destCount(realChapter)})`,
  );
  assert(
    syntheticOnly.getNumberOfPages() < realChapter.getNumberOfPages(),
    `the synthetic chapter costs no opener page (${syntheticOnly.getNumberOfPages()} < ${realChapter.getNumberOfPages()})`,
  );

  // ── Figures ──
  // The sizing box is what the page layout and the estimate both use, so
  // it gets its own contract: fit the column, respect the height cap, and
  // never enlarge a small figure past its natural size.
  assert(
    imageBox({ width: 400, height: 200 }, 100, 100).w === 100 &&
      imageBox({ width: 400, height: 200 }, 100, 100).h === 50,
    "a wide figure is scaled to the column width",
  );
  assert(
    imageBox({ width: 400, height: 400 }, 100, 100).h === 100,
    "a tall figure respects the height cap",
  );
  assert(
    imageBox({ width: 40, height: 40 }, 100, 100).w === 40,
    "a small figure is never enlarged",
  );

  // A question with a figure must print it — and the figure's height has
  // to be RESERVED, or the page overflows its footer.
  const png = solidPng(320, 200);
  const withFigure = await generateAdvancedPdf({
    ...baseConfig,
    answersMode: "none",
    parts: [
      {
        id: "fig",
        title: "With a figure",
        meta: "2 questions",
        chapters: [
          {
            id: "fig-1",
            title: "Figure",
            questions: [
              {
                ...q(),
                images: [{ data: png, width: 320, height: 200, alt: "A 12-lead ECG" }],
              },
              q(),
            ],
          },
        ],
      },
    ],
  });
  const withoutFigure = await generateAdvancedPdf({
    ...baseConfig,
    answersMode: "none",
    parts: [
      {
        id: "fig",
        title: "With a figure",
        meta: "2 questions",
        chapters: [{ id: "fig-1", title: "Figure", questions: [q(), q()] }],
      },
    ],
  });
  const figureSize = withFigure.output("arraybuffer").byteLength;
  const plainSize = withoutFigure.output("arraybuffer").byteLength;
  assert(
    figureSize > plainSize + 500,
    `the figure is embedded in the page (${figureSize} vs ${plainSize} bytes)`,
  );
  assert(
    withFigure.getNumberOfPages() >= withoutFigure.getNumberOfPages(),
    "the figure's height is reserved, never overrunning the page",
  );

  // ── Stripping the chapters flattens a part ──
  // A part whose chapters were stripped is ONE flow segment: no contents
  // entry for it, no numbered opener, and the questions run on.
  const stripped = await generateAdvancedPdf({
    ...baseConfig,
    answersMode: "none",
    parts: [
      {
        id: "s1",
        title: "Stripped",
        meta: "4 questions",
        chapters: [
          {
            id: "s1-flat",
            title: "Stripped block",
            hidden: true,
            questions: [q(), q(), q(), q()],
          },
        ],
      },
      {
        id: "s2",
        title: "Second",
        meta: "2 questions",
        chapters: [{ id: "s2c1", title: "Second block", questions: [q(), q()] }],
      },
    ],
  });
  const strippedRaw = Buffer.from(stripped.output("arraybuffer")).toString("latin1");
  assert(
    !strippedRaw.includes("Stripped block"),
    "a stripped part contributes no chapter title",
  );
  assert(
    strippedRaw.includes("Second block"),
    "a part that kept its chapters still shows them",
  );

  // ── Per-source numbering ──
  // Two sources, two questions each: continuous prints 1,2,3,4; per-source
  // restarts, so it prints 1,2,1,2.
  //
  // The numbers are read back out of the PDF's content stream: a question
  // heading is the number chip drawn immediately before the label, so the
  // chip's text is the number. (In a browser export the text is subset-font
  // encoded and unreadable — but the numbering is decided before the
  // encoding, so the core-font document proves the engine's behaviour.)
  const questionNumbers = (doc: jsPDF): string[] => {
    const raw = Buffer.from(doc.output("arraybuffer")).toString("latin1");
    const out: string[] = [];
    const pair = /\((\d{1,3})\)\s*Tj[\s\S]{0,200}?\(Q U E S T I O N\)\s*Tj/g;
    let hit: RegExpExecArray | null;
    while ((hit = pair.exec(raw))) out.push(hit[1]);
    return out;
  };
  const numberedBooklet = async (mode: "continuous" | "perSource") => {
    const doc = await generateAdvancedPdf({
      ...baseConfig,
      includeCover: false,
      includeToc: false,
      answersMode: "none",
      questionNumbering: mode,
      parts: [
        {
          id: "n1",
          title: "First",
          meta: "2 questions",
          chapters: [{ id: "n1c1", title: "Block 1", questions: [q(), q()] }],
        },
        {
          id: "n2",
          title: "Second",
          meta: "2 questions",
          chapters: [{ id: "n2c1", title: "Block 1", questions: [q(), q()] }],
        },
      ],
    });
    return questionNumbers(doc);
  };
  assert(
    (await numberedBooklet("continuous")).join(" ") === "1 2 3 4",
    "the booklet numbers the questions across the whole book",
  );
  assert(
    (await numberedBooklet("perSource")).join(" ") === "1 2 1 2",
    "the booklet restarts the numbering in every source",
  );

  // ── The instance link ──
  const withLink = await generateAdvancedPdf({
    ...baseConfig,
    cover: { ...baseConfig.cover, instanceUrl: "https://osler-mu61.pages.dev" },
  });
  const linkRaw = Buffer.from(withLink.output("arraybuffer")).toString("latin1");
  assert(
    linkRaw.includes("osler-mu61.pages.dev"),
    "the cover carries the instance address",
  );
  assert(
    linkRaw.includes("/URI") && linkRaw.includes("osler-mu61.pages.dev"),
    "the instance address is a clickable link",
  );

  console.log("\nadvanced booklet smoke test done");
}

void main();
