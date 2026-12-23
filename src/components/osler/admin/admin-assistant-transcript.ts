/**
 * Find-in-conversation and export for the admin assistant's transcript.
 *
 * Pure functions over the messages the window already holds: searching and
 * exporting happen entirely in the admin's browser, so a conversation that
 * carries tool output (ticket bodies, user rows) never leaves the session it
 * was already in - no endpoint, no upload, nothing new for the Worker to
 * guard. This is find-in-page for one transcript, not content search: the
 * global search bar stays the only surface that searches the platform.
 */

export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  tools?: Array<{ name: string; kind: "read" | "write"; ok: boolean }>;
}

export interface TranscriptMatch {
  /** Position in the whole transcript's match list, 0-based. */
  index: number;
  messageId: string;
  /** Offsets into that message's content. */
  start: number;
  end: number;
}

/**
 * Every non-overlapping occurrence of `query` in the transcript, in reading
 * order. Case-insensitive where lowercasing preserves length (it does for
 * English and Arabic); a script whose lowercase form changes length (İ)
 * would shift every later offset, so those messages fall back to an exact
 * match rather than highlight the wrong characters.
 */
export function findTranscriptMatches(messages: TranscriptMessage[], query: string): TranscriptMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const matches: TranscriptMatch[] = [];
  for (const message of messages) {
    if (!message.content) continue;
    const haystack = message.content.toLowerCase();
    const folded = needle.toLowerCase();
    const exact = haystack.length !== message.content.length || folded.length !== needle.length;
    const text = exact ? message.content : haystack;
    const term = exact ? needle : folded;
    let from = 0;
    for (;;) {
      const start = text.indexOf(term, from);
      if (start === -1) break;
      matches.push({ index: matches.length, messageId: message.id, start, end: start + term.length });
      from = start + term.length;
    }
  }
  return matches;
}

/** The next match to jump to, wrapping at both ends; -1 when there are none. */
export function stepMatchIndex(current: number, total: number, direction: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0) return direction === 1 ? 0 : total - 1;
  return (current + direction + total) % total;
}

export interface HighlightSegment {
  text: string;
  /** Global match index when this segment is a match, else null. */
  matchIndex: number | null;
}

/** Split one message's content around its matches, for <mark> rendering. */
export function highlightSegments(content: string, matches: TranscriptMatch[]): HighlightSegment[] {
  if (!matches.length) return [{ text: content, matchIndex: null }];
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) segments.push({ text: content.slice(cursor, match.start), matchIndex: null });
    segments.push({ text: content.slice(match.start, match.end), matchIndex: match.index });
    cursor = match.end;
  }
  if (cursor < content.length) segments.push({ text: content.slice(cursor), matchIndex: null });
  return segments;
}

export type TranscriptExportFormat = "markdown" | "text";

export interface TranscriptExportLabels {
  title: string;
  you: string;
  assistant: string;
  tools: string;
  toolRead: string;
  toolWrite: string;
  toolFailed: string;
  /** Already-localised export timestamp, or empty to omit it. */
  exportedAt: string;
}

function toolLine(message: TranscriptMessage, labels: TranscriptExportLabels): string {
  return (message.tools ?? [])
    .map((tool) => `${tool.kind === "read" ? labels.toolRead : labels.toolWrite}: ${tool.name}${tool.ok ? "" : ` ${labels.toolFailed}`}`)
    .join("; ");
}

/**
 * The conversation as a file the admin keeps. Message content is copied
 * verbatim - it is the admin's own transcript - and a pending proposal is
 * deliberately not part of it: it has not happened yet, and its confirmation
 * token must never land in a downloaded file.
 */
export function buildTranscriptExport(
  messages: TranscriptMessage[],
  format: TranscriptExportFormat,
  labels: TranscriptExportLabels,
): string {
  const turns = messages.filter((message) => message.content.trim() || message.tools?.length);
  const lines: string[] = [];
  if (format === "markdown") {
    lines.push(`# ${labels.title}`, "");
    if (labels.exportedAt) lines.push(`_${labels.exportedAt}_`, "");
    for (const message of turns) {
      lines.push(`## ${message.role === "user" ? labels.you : labels.assistant}`, "");
      if (message.content.trim()) lines.push(message.content.trim(), "");
      if (message.tools?.length) lines.push(`> ${labels.tools}: ${toolLine(message, labels)}`, "");
    }
  } else {
    lines.push(labels.title);
    if (labels.exportedAt) lines.push(labels.exportedAt);
    lines.push("");
    for (const message of turns) {
      lines.push(`${message.role === "user" ? labels.you : labels.assistant}:`);
      if (message.content.trim()) lines.push(message.content.trim());
      if (message.tools?.length) lines.push(`[${labels.tools}: ${toolLine(message, labels)}]`);
      lines.push("");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** `osler-admin-assistant-20261222-2318.md` - sortable, no locale digits. */
export function transcriptExportFilename(format: TranscriptExportFormat, date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `osler-admin-assistant-${stamp}.${format === "markdown" ? "md" : "txt"}`;
}
