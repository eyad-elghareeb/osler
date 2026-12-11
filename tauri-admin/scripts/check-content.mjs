// Guards the Content view.
//
// The decision behind it: the app reports what an instance holds and what is
// broken, and changes nothing. A content edit that goes wrong is the most
// expensive mistake this window could make, so the read-only half ships first
// and the guard keeps it read-only. It also keeps the report honest in the two
// languages: every problem the backend can emit needs a label in both, and the
// backend must not send English prose into the Arabic UI.

const PROBLEM_KINDS = ["bad-manifest", "missing-pack", "missing-file", "empty-pack", "duplicate-uid"];

const TYPES = ["qbank", "flashcard", "library", "osce", "videos"];

/** Every `"kind": "..."` literal the backend emits, as JSON problems. */
export function problemKinds(contentRs) {
  const found = new Set();
  for (const m of contentRs.matchAll(/"kind":\s*"([a-z-]+)"/g)) found.add(m[1]);
  return [...found].sort();
}

export function checkContent({ contentRs, contentJs, i18n, mainJs, libRs, commandsRs, mainRs }) {
  const problems = [];

  // 1. The report walks all five types the site serves.
  for (const kind of TYPES) {
    if (!new RegExp(`"${kind}"`).test(contentRs)) {
      problems.push(`content.rs no longer mentions the "${kind}" content type`);
    }
  }

  // 2. Nothing in the module writes. Reading is the whole point of this step.
  const writers = [
    [/fs::write/, "writes files"],
    [/fs::remove_(file|dir)/, "deletes files"],
    [/fs::rename/, "moves files"],
    [/fs::create_dir/, "creates folders"],
    [/File::create/, "creates files"],
    [/OpenOptions/, "opens files for writing"],
  ];
  for (const [pattern, what] of writers) {
    if (pattern.test(contentRs)) problems.push(`content.rs ${what}: this view must stay read-only`);
  }

  // 3. Every problem kind the backend can emit has a label in the view and in
  //    both languages. A kind with no label shows a raw id like
  //    "duplicate-uid" to him.
  const emitted = problemKinds(contentRs);
  if (!emitted.length) problems.push("content.rs emits no problem kinds at all");
  for (const kind of emitted) {
    if (!PROBLEM_KINDS.includes(kind)) problems.push(`unexpected problem kind "${kind}"`);
    if (!new RegExp(`"${kind}":\\s*"content\\.problem\\.`).test(contentJs)) {
      problems.push(`the view has no label for the "${kind}" problem`);
    }
  }
  const labelKeys = [...contentJs.matchAll(/"(content\.problem\.[A-Za-z]+)"/g)].map((m) => m[1]);
  for (const key of new Set(labelKeys)) {
    const escaped = key.replace(/\./g, "\\.");
    const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  // 4. No English sentence is built in Rust for a user-facing line. The
  //    duplicate-uid problem carries a count and the view says it in the
  //    reader's language.
  if (/"detail":\s*format!/.test(contentRs)) {
    problems.push("content.rs builds a user-facing sentence with format!: send the values and translate them in the view");
  }
  if (!/"count":\s*times/.test(contentRs)) {
    problems.push("the duplicate-uid problem no longer carries its count");
  }
  if (!/content\.problem\.duplicateDetail/.test(contentJs)) {
    problems.push("the view no longer translates the duplicate-uid count");
  }

  // 5. The view is reachable: registered, in the sidebar, and loaded.
  if (!/register\("content"/.test(mainJs)) problems.push("the content view is not registered in the router");
  if (!/route:\s*"content"/.test(mainJs)) problems.push("the content view has no sidebar entry");
  if (!/nav\.content/.test(mainJs)) problems.push("the sidebar entry has no label key");
  const navLabels = [...i18n.matchAll(/"nav\.content":\s*"([^"]*)"/g)].map((m) => m[1]);
  if (navLabels.length < 2 || navLabels.some((v) => !v.trim()) || navLabels[0] === navLabels[1]) {
    problems.push("nav.content needs a distinct label in both languages");
  }

  // 6. Wired end to end: the module, the command, and its registration.
  if (!/pub mod content;/.test(libRs)) problems.push("the content module is gone from the library");
  if (!/pub async fn content_report/.test(commandsRs)) problems.push("the content_report command is gone");
  if (!/commands::content_report/.test(mainRs)) problems.push("content_report is not registered with the runtime");

  return problems;
}
