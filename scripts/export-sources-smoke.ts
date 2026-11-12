/**
 * Smoke test: the advanced export's content logic — chapter building, tag
 * filtering and part assembly — against the real shapes a content pack
 * carries.
 *
 * This is where the booklet's STRUCTURE is decided, and the decisions are
 * easy to get subtly wrong: a chapter that loses a question, a filter that
 * keeps the wrong half of a pack, a part that silently drops its untagged
 * questions. Each case below is one of those mistakes.
 */
import {
  buildChapters,
  buildPart,
  chaptersOf,
  countTagsAcross,
  filterPoolByTags,
  regroupIntoFixedSize,
  totalQuestions,
  type PartSource,
} from "../src/lib/osler/pdf/advanced-sources";
import { contentToQuestions } from "../src/lib/osler/qbank-pool";
import type { AnyContent } from "../src/lib/osler/types";

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok:", msg);
  }
}

const source = (id: string, title: string): PartSource => ({
  id,
  title,
});

function main(): void {
  // ── A pack with declared chapters, addressed by index range ──
  const packWithChapters = {
    meta: { uid: "p1", title: "Cardiology" },
    type: "quiz",
    chapters: [
      { id: "block-1", title: "Block 1", start: 1, end: 3 },
      { id: "block-2", title: "Block 2", start: 4, end: 6 },
    ],
    questions: Array.from({ length: 6 }, (_, i) => ({
      id: `q${i + 1}`,
      question: `Question ${i + 1}`,
      options: ["A", "B", "C", "D", "E"],
      correct: 0,
      explanation: `Why ${i + 1}`,
      tags: i % 2 === 0 ? ["Cardiology"] : ["Pharmacology"],
    })),
  } as unknown as AnyContent;

  const pool = contentToQuestions(packWithChapters, "p1", "Cardiology");
  assert(pool.length === 6, `the pool holds all 6 questions (${pool.length})`);
  assert(
    pool.every((q) => !!q.chapterId),
    "every question carries a resolved chapter id",
  );

  const chapters = buildChapters(pool, chaptersOf(packWithChapters), "All questions");
  assert(chapters.length === 2, `the pack split into 2 chapters (${chapters.length})`);
  assert(
    chapters[0].questions.length === 3 && chapters[1].questions.length === 3,
    "each chapter holds 3 questions",
  );
  assert(
    chapters[0].questions[0].stem.includes("Question 1") && chapters[1].questions[0].stem.includes("Question 4"),
    "the chapters hold the right questions in the right order",
  );
  assert(totalQuestions([{ id: "x", title: "x", chapters }]) === 6, "no question was lost");

  // ── A pack with NO chapters keeps all of its questions ──
  const packWithoutChapters = {
    meta: { uid: "p2", title: "Mixed" },
    type: "quiz",
    questions: (packWithChapters as unknown as { questions: unknown[] }).questions.slice(0, 4),
  } as unknown as AnyContent;
  const flatPool = contentToQuestions(packWithoutChapters, "p2", "Mixed");
  const flatChapters = buildChapters(flatPool, chaptersOf(packWithoutChapters), "All questions");
  assert(flatChapters.length === 1, "a chapter-less pack becomes one chapter");
  assert(flatChapters[0].questions.length === 4, "the single chapter holds every question");

  // ── Tag filtering narrows the pool, and the chapters follow ──
  const cardio = filterPoolByTags(pool, ["Cardiology"]);
  assert(cardio.length === 3, `the tag filter kept 3 of 6 questions (${cardio.length})`);
  const filteredChapters = buildChapters(cardio, chaptersOf(packWithChapters), "All questions");
  assert(
    filteredChapters.reduce((n, c) => n + c.questions.length, 0) === 3,
    "the filtered questions keep their chapters (no chapter collapse)",
  );
  assert(
    filteredChapters.every((c) => c.questions.length > 0),
    "an emptied chapter is dropped rather than left pointing at nothing",
  );
  assert(
    filterPoolByTags(pool, []).length === 6,
    "an empty tag selection keeps everything",
  );

  // ── A pack where the filter removes EVERY question of a chapter ──
  const partial = buildChapters(
    filterPoolByTags(pool, ["Pharmacology"]),
    chaptersOf(packWithChapters),
    "All questions",
  );
  assert(
    partial.every((c) => c.questions.length > 0),
    "a chapter emptied by the filter is not rendered as an empty section",
  );
  assert(
    partial.reduce((n, c) => n + c.questions.length, 0) === 3,
    "the other half of the pack survives the filter",
  );

  // ── A part carries its own title, meta and questions ──
  const part = buildPart(source("p1", "Cardiology"), contentToQuestions(packWithChapters, "p1", "Cardiology"), {
    fallbackChapterTitle: "All questions",
    chapters: chaptersOf(packWithChapters),
  });
  assert(part.title === "Cardiology", "the part carries the pack's title");
  assert(part.chapters.length === 2, "the part carries the pack's chapters");
  assert(/\d+ questions/.test(part.meta ?? ""), "the part carries a question count");

  // ── Regrouping into fixed-size chapters ──
  const regrouped = regroupIntoFixedSize(part, 4);
  assert(regrouped.chapters.length === 2, `6 questions regrouped into 2 chunks of 4 (${regrouped.chapters.length})`);
  assert(
    regrouped.chapters[0].questions.length === 4 && regrouped.chapters[1].questions.length === 2,
    "the fixed-size chunks hold the right number of questions (the last one takes the remainder)",
  );
  assert(
    regrouped.chapters.reduce((n, c) => n + c.questions.length, 0) === 6,
    "regrouping loses no question",
  );

  // ── Tag facets count across several pools ──
  const facets = countTagsAcross([pool, flatPool]);
  const cardiology = facets.find((f) => f.tag === "Cardiology");
  assert(!!cardiology, "the facet list names a tag that exists");
  assert(
    facets.every((f) => f.count > 0),
    "every facet carries a positive count",
  );
  assert(
    facets.reduce((n, f) => n + f.count, 0) === 10,
    "the facet counts add up to every tagged question across both pools",
  );

  // ── A written prompt (correct: -1) is a written question, not a choice ──
  const writtenPack = {
    meta: { uid: "p3", title: "Written" },
    type: "written",
    prompts: [
      {
        id: "w1",
        prompt: "Outline the management of DKA.",
        modelAnswer: "Fluids, insulin, potassium.",
        rubric: ["Fluids", "Insulin"],
        tags: ["Endocrinology"],
      },
    ],
  } as unknown as AnyContent;
  const writtenPart = buildPart(source("p3", "Written"), contentToQuestions(writtenPack, "p3", "Written"), {
    fallbackChapterTitle: "All questions",
    chapters: chaptersOf(writtenPack),
  });
  assert(writtenPart.chapters.length === 1, "the written pack becomes one chapter");
  assert(writtenPart.chapters[0].questions.length === 1, "the written prompt is kept");
  assert(
    writtenPart.chapters[0].questions[0].isWritten === true,
    "the written prompt is flagged as written (no answer letter is drawn)",
  );
  assert(
    writtenPart.chapters[0].questions[0].correct === -1,
    "the written prompt keeps its -1 answer index",
  );

  // ── An EMQ set expands into its stems ──
  const emqPack = {
    meta: { uid: "p4", title: "EMQ" },
    type: "quiz",
    emqs: [
      {
        id: "emq1",
        theme: "Causes of chest pain",
        options: ["MI", "PE", "Pneumothorax", "Aortic dissection"],
        stems: [
          { id: "s1", question: "Stem one", correct: 0, explanation: "e1" },
          { id: "s2", question: "Stem two", correct: 1, explanation: "e2" },
        ],
      },
    ],
  } as unknown as AnyContent;
  const emqPart = buildPart(source("p4", "EMQ"), contentToQuestions(emqPack, "p4", "EMQ"), {
    fallbackChapterTitle: "All questions",
    chapters: chaptersOf(emqPack),
  });
  assert(emqPart.chapters[0].questions.length === 2, "the EMQ set expanded into its 2 stems");
  assert(
    emqPart.chapters[0].questions[0].choices.length === 4,
    "an EMQ stem carries the set's shared option list",
  );

  console.log("\nexport sources smoke test done");
}

main();
