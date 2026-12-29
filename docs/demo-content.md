# Demo content packs

The packs under `public/osler-content/` are Osler's bundled demo corpus:
what a fresh instance, a reviewer, or a fork sees before any real
content is published. They are sample data, not a curriculum — replace
or remove them for a real instance (see [`forking.md`](./forking.md)).

Beyond covering each engine, the corpus deliberately exercises the
richer corners of the content schema (`src/lib/osler/types.ts`) so a
regression in those paths is visible in the demo instead of first
appearing in an operator's real packs:

| Pack | Engine | What it demonstrates |
| --- | --- | --- |
| `qbank/emergency-medicine/advanced-acute-care` | mixed (EN) | Exhibit tables/documents, multi-select with `partial` and `all-or-nothing` scoring, an EMQ set with a shared option list, chapters, weighted written rubrics with sub-question `children`, `reviewWeight` |
| `qbank/arabic-advanced-acute-care` | mixed (AR) | The same shapes authored in Arabic, with Arabic chapters and rubric criteria |
| `flashcard/acute-care/bedside-reasoning` | flashcard (EN) | Declared `subdecks`, basic and multi-cloze cards, an image card |
| `flashcard/medical-board-review-ar/acute-care` | flashcard (AR) | Arabic subdecks and multi-cloze cards |
| `osce/advanced-acute-care` | OSCE (EN) | A delirium history station and a two-table data-interpretation station |
| `osce/arabic-clinical` | OSCE (AR) | Arabic history and data-interpretation stations, including Arabic result tables |
| `library/endocrine/diabetes`, `library/infectious-disease/sepsis` | library (EN) | Callouts (`exam-alert`, `warning`, `clinical-pearl`, `mnemonic`), tables and a Mermaid flow |
| `library/arabic/endocrine` | library (AR) | The Arabic counterpart, with `lang: ar` frontmatter |

The older packs (cardiology/neurology quizzes, passage banks, board
review decks, clinical-skills OSCE, and the rest) remain as the
simpler per-engine examples.

## Rules for changing the demo corpus

- **Question numbers are never reused.** New addressable items take
  the next numbers from `public/osler-content/qid-ledger.json` and
  the ledger's `next` moves past them in the same change. Deleting an
  item retires its number; it is never reissued.
- **Regenerate the manifests** after adding or removing a pack folder:
  `npm run generate-manifests`. The category manifests, the qid index
  and the content version are generated files; do not hand-edit them.
- **Validate before committing:** `npm run test:demo-content` checks
  every bundled pack and article — answer keys inside their options,
  multi-select bounds against their keys, rubric points summing to
  `maxScore`, chapter and subdeck references resolving, pack images
  present, OSCE station shape, Arabic packs actually containing
  Arabic, every leaf pack listed in its manifest, and the qid ledger
  staying ahead of every issued number. It also runs in the
  `prebuild` chain.
- **Arabic and English ship together** for new demo themes where the
  engine supports both, mirroring the i18n rule for UI strings.
- Video entries are placeholders (`EXAMPLE####` ids, "Osler demo
  placeholder" instructor): no third-party video is bundled or embedded.
  An operator replaces them with their own.
- Sample patients are fictional. Keep clinical content guideline-
  accurate — the demo is also documentation of what good packs look
  like (see [`skills/osler-content-authoring.md`](./skills/osler-content-authoring.md)).
