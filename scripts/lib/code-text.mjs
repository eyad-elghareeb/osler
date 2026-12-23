/**
 * Source text with comments blanked out, for guards that match code.
 *
 * A guard that greps raw source cannot tell a line of code from a line of
 * prose: a rule commented out during a refactor still satisfies
 * `src.includes("theCondition")`, and the guard then reports the thing as
 * present after it has been deleted. That is the silent direction - it tells
 * you something is guarded when nothing is.
 *
 * The comment positions come from TypeScript's PARSER, not from a regex and
 * not from its scanner alone: in JSX a comment lives inside `{/* ... *}{@}` and
 * a bare lexer loses track of when it is in text and when it is in an
 * expression, so it walks straight past the very comment this is for. The
 * parser knows the syntax, so it reports the ranges exactly.
 *
 * Comment text is replaced with spaces rather than removed, so every offset and
 * line number still matches the original file and a failure can be reported at
 * the line it came from.
 */
import ts from "typescript";

const blank = (src, ranges) => {
  let out = "";
  let last = 0;
  for (const [pos, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (pos < last) continue;
    out += src.slice(last, pos) + src.slice(pos, end).replace(/[^\n]/g, " ");
    last = end;
  }
  return out + src.slice(last);
};

export function stripComments(src, fileName = "source.tsx") {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const ranges = [];
  const take = (pos, end) => {
    if (pos != null && end != null && end > pos) ranges.push([pos, end]);
  };
  const visit = (node) => {
    const full = node.getFullStart();
    ts.forEachLeadingCommentRange(src, full, (pos, end) => take(pos, end));
    ts.forEachTrailingCommentRange(src, node.getEnd(), (pos, end) => take(pos, end));
    // `{/* ... */}` is a JSX expression container with nothing in it: the
    // comment is its whole content, so no child node owns it as trivia and the
    // ranges above never see it.
    if (ts.isJsxExpression(node) && !node.expression) {
      take(node.getStart(sf) + 1, node.getEnd() - 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  // Comments after the last token are not leading trivia of anything.
  ts.forEachTrailingCommentRange(src, sf.endOfFileToken.getFullStart(), (pos, end) => take(pos, end));
  return blank(src, ranges);
}

/**
 * The same for CSS, where the only comment form is block comments. A regex is
 * safe here in a way it is not for JS: CSS has no `//` line comments, so the
 * `//` in a url() cannot be mistaken for one.
 */
export function stripCssComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}
