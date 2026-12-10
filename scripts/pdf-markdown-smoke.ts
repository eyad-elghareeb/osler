/**
 * Smoke test for markdown in the written-answer PDF — `npm run test:pdf-markdown`.
 *
 * The model answer is authored in markdown and used to be flattened by
 * `stripMd()` before drawing, so a written answer printed as one italic
 * paragraph with its headings, lists and tables deleted. `markdown.ts` parses
 * it into blocks and `markdownBox` draws them.
 *
 * Two things are checked here:
 *   1. the parser, block by block, including the inline runs and the Arabic
 *      emphasis that is written without spaces (`و*حمى* منذ`);
 *   2. that a written question carrying that answer still generates a PDF
 *      through the real results generator (the box has to fit its column, and
 *      the height estimate has to agree with the draw or the page overflows).
 *
 * Runs in node with the core-font fallback, like `smoke:pdf`: the webfonts are
 * fetched in the browser only.
 */
import { generateResultsPdf } from "../src/lib/osler/pdf/index";
import { hasMarkdownBlocks, parseInline, parseMarkdownBlocks } from "../src/lib/osler/pdf/markdown";
import { joinArabicLine, wrapRuns } from "../src/lib/osler/pdf/markdown-render";

let failures = 0;
const assert = (cond: unknown, msg: string): void => {
  if (cond) {
    console.log("ok:", msg);
    return;
  }
  failures++;
  console.error("FAIL:", msg);
};

const ANSWER = `## التشخيص الأكثر احتمالاً
**الالتهاب الرئوي** هو الأكثر شيوعاً.

- ارتفاع الـ **CRP**
- كحة منتجة و*حمى* منذ ثلاثة أيام

1. تحقق من العلامات الحيوية
2. ابدأ المضاد الحيوي

| العلامة | الدلالة |
| --- | --- |
| الحمى | عدوى |

\`\`\`
PaO2/FiO2 < 300
\`\`\`

---

خلاصة نهائية.`;

async function main(): Promise<void> {
  const blocks = parseMarkdownBlocks(ANSWER);
  const kinds = blocks.map((block) => block.kind);
  assert(kinds[0] === "heading", "a leading `##` parses as a heading block");
  assert(blocks[0].kind === "heading" && blocks[0].level === 2, "the heading keeps its level");
  assert(kinds.includes("list"), "bullet and numbered lines parse as lists");
  assert(kinds.includes("table"), "a pipe table with a separator row parses as a table");
  assert(kinds.includes("code"), "a fenced block parses as code");
  assert(kinds.includes("hr"), "a `---` line parses as a rule");

  const lists = blocks.filter((block) => block.kind === "list");
  assert(lists.length === 2, "bullets and numbers stay two separate lists");
  assert(lists[0]?.kind === "list" && lists[0].ordered === false, "the bullet list is unordered");
  assert(lists[1]?.kind === "list" && lists[1].ordered === true, "the numbered list is ordered");
  assert(lists[0]?.kind === "list" && lists[0].items.length === 2, "both bullet items are kept");

  const table = blocks.find((block) => block.kind === "table");
  assert(table?.kind === "table" && table.header.length === 2, "the table header has two cells");
  assert(table?.kind === "table" && table.rows.length === 1 && table.rows[0][0] === "الحمى", "the table row keeps its cells");

  const bold = parseInline("**الالتهاب الرئوي** هو الأكثر");
  assert(bold[0]?.bold === true && bold[0].text === "الالتهاب الرئوي", "bold runs are marked");
  const tight = parseInline("كحة منتجة و*حمى* منذ");
  assert(tight.some((run) => run.italic && run.text === "حمى"), "Arabic emphasis without spaces parses as italic");
  const arithmetic = parseInline("2*3 = 6");
  assert(!arithmetic.some((run) => run.italic), "a lone `*` between digits stays literal");
  const code = parseInline("use `CRP` here");
  assert(code.some((run) => run.code && run.text === "CRP"), "inline code is marked");

  assert(hasMarkdownBlocks(ANSWER), "a structured answer reports as markdown");
  assert(!hasMarkdownBlocks("A plain paragraph with no structure."), "a plain paragraph reports as no markdown");

  // The real generator, so the box is measured and drawn for an actual page.
  const doc = await generateResultsPdf({
    packTitle: "Written Sample",
    mode: "tutor",
    score: { pct: 0, correct: 0, total: 1, answered: 1, incorrect: 0, flagged: 0, percentile: 0, totalTime: "10:00", avgTime: "10:00" },
    questions: [
      {
        stem: "مريض 58 سنة بضيق نفس وحمى، ما هو التشخيص الأكثر احتمالاً؟",
        choices: [],
        correct: -1,
        modelAnswer: ANSWER,
        explanation: "",
        rubric: [],
        isWritten: true,
      },
    ],
    userAnswers: { 0: -1 },
    revealed: { 0: true },
    flagged: {},
    opts: {
      title: "Written PDF sample",
      subtitle: "markdown answer",
      author: "Osler",
      includeCover: false,
      page: { pageSize: "a4", orientation: "portrait" },
      styleMode: "standard",
      answersMode: "inline",
      showExplanations: false,
      twoCol: true,
      fontSize: "medium",
      fontType: "serif",
      lang: "ar",
    },
  });
  const bytes = doc.output("arraybuffer").byteLength;
  assert(doc.getNumberOfPages() >= 1, "the written answer still produces a PDF");
  assert(bytes > 5000, "the PDF has real content");

  // A long answer has to break across columns instead of overflowing the footer.
  const longAnswer = Array.from({ length: 24 }, (_, i) => `## قسم ${i + 1}\n- بند **مهم** رقم ${i + 1}\n- بند آخر`).join("\n\n");
  const longDoc = await generateResultsPdf({
    packTitle: "Long Sample",
    mode: "tutor",
    score: { pct: 0, correct: 0, total: 1, answered: 1, incorrect: 0, flagged: 0, percentile: 0, totalTime: "10:00", avgTime: "10:00" },
    questions: [
      { stem: "سؤال", choices: [], correct: -1, modelAnswer: longAnswer, explanation: "", rubric: [], isWritten: true },
    ],
    userAnswers: { 0: -1 },
    revealed: { 0: true },
    flagged: {},
    opts: {
      title: "Long written answer",
      subtitle: "chunking",
      author: "Osler",
      includeCover: false,
      page: { pageSize: "a4", orientation: "portrait" },
      styleMode: "standard",
      answersMode: "inline",
      showExplanations: false,
      twoCol: true,
      fontSize: "medium",
      fontType: "serif",
      lang: "ar",
    },
  });
  assert(longDoc.getNumberOfPages() >= 2, "a long markdown answer spans more than one page");

  // Spacing across a style boundary. jsPDF measures a lone space as zero, so a
  // run boundary used to print "RaisedCRPandWBC": the pen has to advance by the
  // font's real space width wherever the style changes.
  {
    const stub = {
      doc: { setFont: () => {}, setFontSize: () => {}, getTextWidth: (t: string) => t.length * 1.8 },
    } as unknown as Parameters<typeof wrapRuns>[0];
    const inline = parseInline("Raised **CRP** and **WBC**");
    const runs = inline.map((part) => ({
      text: part.text,
      style: { bold: Boolean(part.bold), italic: Boolean(part.italic), code: Boolean(part.code), strike: Boolean(part.strike) },
    }));
    const lines = wrapRuns(stub, runs, 500, 9);
    const joined = lines.map((line) => line.runs.map((run) => run.text).join("")).join(" ");
    assert(joined === "Raised CRP and WBC", "a space survives a style boundary");
    assert(Math.abs(lines[0].width - 18 * 1.8) < 0.001, "the space at a style boundary is part of the measured line width");
    const bold = lines[0].runs.find((run) => run.style.bold);
    assert(Boolean(bold) && bold?.text === "CRP", "the bold run keeps its own style");
  }

  // An Arabic conjunction written straight against a Latin acronym. Drawn as
  // one string the waw sits flush on the acronym and reads as a stray Latin
  // letter ("WBCg CRP" in a printed sample), so the two get a space.
  {
    const tight = parseInline("**CRP** و**WBC**").map((part) => ({ text: part.text }));
    assert(joinArabicLine(tight) === "CRP و WBC", "an Arabic conjunction is separated from the Latin run after it");
    const spaced = parseInline("**CRP** و **WBC**").map((part) => ({ text: part.text }));
    assert(joinArabicLine(spaced) === "CRP و WBC", "an authored space is not doubled");
    const already = parseInline("ارتفاع الـ **CRP**").map((part) => ({ text: part.text }));
    assert(joinArabicLine(already) === "ارتفاع الـ CRP", "a space that is already there is left alone");
  }

  if (failures) {
    console.error(`${failures} failure(s)`);
    process.exitCode = 1;
  } else {
    console.log("all markdown checks passed");
  }
}

void main();
