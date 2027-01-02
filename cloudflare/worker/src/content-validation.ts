/**
 * Content validators — pure JSON-shape checks shared by the `validate_content`
 * MCP tool and the publish path (both call `validateContent`). Kept in its own
 * module (no worker imports) so unit tests exercise the real implementation
 * instead of a local copy.
 */
export function validateEmqSets(emqs: any, path: string, errors: string[], vid: (v: any) => boolean): void {
  if (!Array.isArray(emqs)) {
    errors.push(`${path}: \`emqs\` must be an array when present`);
    return;
  }
  emqs.forEach((s: any, i: number) => {
    const p = `${path}[${i}]`;
    if (!vid(s?.id)) errors.push(`${p}: id required`);
    if (typeof s?.theme !== "string" || !s.theme.trim()) errors.push(`${p}: theme required`);
    if (!Array.isArray(s?.options) || s.options.length < 4) {
      errors.push(`${p}: at least 4 options required`);
    } else {
      const seen = new Set<string>();
      s.options.forEach((o: any, oi: number) => {
        if (typeof o !== "string" || !o.trim()) {
          errors.push(`${p}.options[${oi}]: option text required`);
        } else {
          const key = o.trim().toLowerCase();
          if (seen.has(key)) errors.push(`${p}.options[${oi}]: duplicate option`);
          seen.add(key);
        }
      });
    }
    if (!Array.isArray(s?.stems) || s.stems.length < 2) {
      errors.push(`${p}: at least 2 stems required`);
    } else {
      const stemIds = new Set<string>();
      s.stems.forEach((st: any, j: number) => {
        const q = `${p}.stems[${j}]`;
        if (!vid(st?.id)) errors.push(`${q}: id required`);
        else {
          if (stemIds.has(st.id)) errors.push(`${q}: duplicate stem id`);
          stemIds.add(st.id);
        }
        if (typeof st?.question !== "string" || !st.question.trim()) errors.push(`${q}: question text required`);
        if (typeof st?.correct !== "number" || st.correct < 0 || st.correct >= (s.options?.length ?? 0)) errors.push(`${q}: correct index out of bounds`);
      });
    }
  });
}

/** Written rubric rows: legacy strings score 1 point; structured rows carry points. */
function validateRubricRows(rubric: any[], path: string, errors: string[]): void {
  rubric.forEach((row, i) => {
    const p = `${path}[${i}]`;
    if (typeof row === "string") {
      if (!row.trim()) errors.push(`${p}: criterion text required`);
      return;
    }
    if (!row || typeof row !== "object") {
      errors.push(`${p}: criterion must be a string or { criterion, points } object`);
      return;
    }
    if (typeof row.criterion !== "string" || !row.criterion.trim()) {
      errors.push(`${p}: criterion text required`);
    }
    const points = row.points ?? row.maxPoints;
    if (typeof points !== "number" || !Number.isFinite(points) || points <= 0) {
      errors.push(`${p}: points must be a positive number`);
    }
  });
}

/** An exhibit src a student surface may navigate or load: http(s), a
 *  protocol-relative or pack-relative path, or a raster/media data URI.
 *  Everything else — javascript:, data:text/html, vbscript:, file: — is a
 *  stored script waiting for a click (document exhibits render as an
 *  <a href>, iframe exhibits as a frame src). Judged on the compact form,
 *  because the URL parser strips tabs/newlines anywhere in the string, so
 *  "\tjavascript:…" is the same scheme wearing a control character. The
 *  client mirrors this rule (src/lib/osler/safe-url.ts) for packs stored
 *  before it existed. */
function safeExhibitSrc(src: string): boolean {
  const compact = src.replace(/[\u0000-\u0020\u007f]/g, "");
  if (!compact) return false;
  if (/^https?:\/\//i.test(compact) || compact.startsWith("//")) return compact.length <= 4096;
  if (/^data:(image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+);/i.test(compact)) return true;
  // Pack-relative asset path: no scheme at all, and no backslash spelling
  // of a protocol-relative host ("/\evil.example" resolves off-origin).
  if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) return false;
  if (compact.startsWith("/\\") || compact.startsWith("\\\\")) return false;
  return compact.length <= 4096;
}

/** Exam-style exhibits attached to a question: id + type + one payload. */
function validateExhibits(exhibits: any, path: string, errors: string[]): void {
  if (exhibits === undefined) return;
  if (!Array.isArray(exhibits)) {
    errors.push(`${path}: exhibits must be an array`);
    return;
  }
  const types = ["image", "html", "table", "document", "audio", "video", "iframe"];
  exhibits.forEach((ex, i) => {
    const p = `${path}[${i}]`;
    if (!ex || typeof ex !== "object") {
      errors.push(`${p}: exhibit must be an object`);
      return;
    }
    if (typeof ex.id !== "string" || !ex.id.trim()) errors.push(`${p}: exhibit id required`);
    if (!types.includes(ex.type)) errors.push(`${p}: exhibit type must be one of ${types.join(", ")}`);
    const hasContent = typeof ex.content === "string" && ex.content.trim().length > 0;
    const hasSrc = typeof ex.src === "string" && ex.src.trim().length > 0;
    const hasImages = ex.images != null;
    if (!hasContent && !hasSrc && !hasImages) errors.push(`${p}: exhibit needs content, src or images`);
    if (hasSrc && !safeExhibitSrc(ex.src)) {
      errors.push(`${p}: exhibit src must be an http(s) URL, a pack-relative path, or an image/audio/video data URI`);
    }
  });
}

/** Validate one flat MCQ list (quiz `questions`, bank flat `questions`). */
export function validateMcqList(
  qs: any,
  path: string,
  errors: string[],
  vid: (v: any) => boolean,
  options: { allowNonMcq?: boolean } = {},
): void {
  qs.forEach((q: any, i: number) => {
    const p = `${path}[${i}]`;
    if (!vid(q.id)) errors.push(`${p}: id required`);
    const stem = q.question ?? q.stem ?? q.prompt;
    if (typeof stem !== "string" || !stem.trim()) errors.push(`${p}: question text required`);
    validateExhibits(q.exhibits, `${p}.exhibits`, errors);
    if (!Array.isArray(q.options) || q.options.length < 2) errors.push(`${p}: at least 2 options required`);
    const opts = Array.isArray(q.options) ? q.options.length : 0;
    const isMulti = q.multiple === true || Array.isArray(q.correct);
    if (Array.isArray(q.correct)) {
      if (!isMulti) errors.push(`${p}: multiple must be true when correct is an array`);
      const seen = new Set<number>();
      q.correct.forEach((v: unknown, i: number) => {
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v >= opts) {
          errors.push(`${p}.correct[${i}]: index out of bounds`);
        } else if (seen.has(v)) {
          errors.push(`${p}.correct[${i}]: duplicate correct index`);
        }
        if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < opts) seen.add(v);
      });
      if (q.correct.length < 2) errors.push(`${p}: multi-select needs at least two correct indices`);
    } else if ((!options.allowNonMcq || q.correct !== -1) && (typeof q.correct !== "number" || q.correct < 0 || q.correct >= opts)) {
      errors.push(`${p}: correct index out of bounds`);
    }
    if (isMulti) {
      const min = q.minSelect;
      const max = q.maxSelect;
      if (min !== undefined && (typeof min !== "number" || !Number.isInteger(min) || min < 1)) errors.push(`${p}: minSelect must be a positive integer`);
      if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > opts)) errors.push(`${p}: maxSelect out of bounds`);
      if (typeof min === "number" && typeof max === "number" && min > max) errors.push(`${p}: minSelect exceeds maxSelect`);
      if (q.scoring !== undefined && q.scoring !== "all-or-nothing" && q.scoring !== "partial") errors.push(`${p}: invalid scoring rule`);
    }
  });
}

export function validateContent(contentType: string, parsed: any): string[] {
  const errors: string[] = [];
  if (!parsed || typeof parsed !== "object") return ["Content must be a JSON object"];
  const vid = (v: any) => typeof v === "string" && v.trim().length > 0;
  if (contentType === "quiz") {
    const qs = Array.isArray(parsed.questions) ? parsed.questions : [];
    const emqs = Array.isArray(parsed.emqs) ? parsed.emqs : [];
    if (qs.length === 0 && emqs.length === 0) return ["quiz: at least one of `questions` or `emqs` is required"];
    validateMcqList(qs, "questions", errors, vid);
    if (parsed.emqs !== undefined) validateEmqSets(parsed.emqs, "emqs", errors, vid);
  } else if (contentType === "exam") {
    // Exam packs are mixed-shape: MCQ `questions`, passage-backed `passages`,
    // `emqs` sets, and written `prompts` may all appear. Every auto-graded
    // item (MCQ / EMQ stem / passage question) MUST carry a valid answer
    // index because grading is server-side; written prompts are graded
    // manually by an admin after submit.
    const qs = Array.isArray(parsed.questions) ? parsed.questions : [];
    const ps = Array.isArray(parsed.passages) ? parsed.passages : [];
    const es = Array.isArray(parsed.emqs) ? parsed.emqs : [];
    const ws = Array.isArray(parsed.prompts) ? parsed.prompts : [];
    if (qs.length === 0 && ps.length === 0 && es.length === 0 && ws.length === 0) {
      return ["exam: at least one of `questions`, `passages`, `emqs`, or `prompts` is required"];
    }
    validateMcqList(qs, "questions", errors, vid);
    qs.forEach((q: any, i: number) => {
      if (typeof q.correct !== "number" || q.correct < 0) errors.push(`questions[${i}]: correct answer index required (server-side grading)`);
    });
    ps.forEach((p: any, i: number) => {
      const prefix = `passages[${i}]`;
      if (!vid(p.id)) errors.push(`${prefix}: id required`);
      if (typeof p.content !== "string" || !p.content.trim()) errors.push(`${prefix}: content required`);
      if (!Array.isArray(p.questions)) errors.push(`${prefix}: questions array required`);
      else validateMcqList(p.questions, `${prefix}.questions`, errors, vid);
    });
    if (parsed.emqs !== undefined) validateEmqSets(parsed.emqs, "emqs", errors, vid);
    ws.forEach((p: any, i: number) => {
      const prefix = `prompts[${i}]`;
      if (!vid(p.id)) errors.push(`${prefix}: id required`);
      if (typeof p.prompt !== "string" || !p.prompt.trim()) errors.push(`${prefix}: prompt required`);
    });
  } else if (contentType === "bank") {
    const ps = Array.isArray(parsed.passages) ? parsed.passages : [];
    const qs = Array.isArray(parsed.questions) ? parsed.questions : [];
    const emqs = Array.isArray(parsed.emqs) ? parsed.emqs : [];
    if (ps.length === 0 && qs.length === 0 && emqs.length === 0) {
      return ["bank: at least one of `passages`, `questions`, or `emqs` is required"];
    }
    ps.forEach((p: any, i: number) => {
      const prefix = `passages[${i}]`;
      if (!vid(p.id)) errors.push(`${prefix}: id required`);
      if (typeof p.content !== "string" || !p.content.trim()) errors.push(`${prefix}: content required`);
      if (!Array.isArray(p.questions)) errors.push(`${prefix}: questions array required`);
    });
    validateMcqList(qs, "questions", errors, vid);
    if (parsed.emqs !== undefined) validateEmqSets(parsed.emqs, "emqs", errors, vid);
  } else if (contentType === "written") {
    const ps = parsed.prompts;
    if (!Array.isArray(ps)) return ["written: `prompts` array required"];
    ps.forEach((p: any, i: number) => {
      const prefix = `prompts[${i}]`;
      if (!vid(p.id)) errors.push(`${prefix}: id required`);
      if (typeof p.prompt !== "string" || !p.prompt.trim()) errors.push(`${prefix}: prompt required`);
      if (!Array.isArray(p.rubric)) errors.push(`${prefix}: rubric array required`);
      else {
        validateRubricRows(p.rubric, `${prefix}.rubric`, errors);
        if (typeof p.maxScore === "number" && Number.isFinite(p.maxScore)) {
          const sum = p.rubric.reduce((n: number, r: any) =>
            n + (typeof r === "string" ? 1 : Number(r?.points ?? r?.maxPoints ?? 1)), 0);
          if (p.maxScore !== sum) errors.push(`${prefix}: maxScore must equal the sum of rubric points`);
        }
      }
      if (p.maxScore !== undefined && (typeof p.maxScore !== "number" || !Number.isFinite(p.maxScore) || p.maxScore <= 0)) {
        errors.push(`${prefix}: maxScore must be a positive number when present`);
      }
    });
  } else if (contentType === "mixed") {
    const qs = Array.isArray(parsed.questions) ? parsed.questions : [];
    const ps = Array.isArray(parsed.passages) ? parsed.passages : [];
    const es = Array.isArray(parsed.emqs) ? parsed.emqs : [];
    const ws = Array.isArray(parsed.prompts) ? parsed.prompts : [];
    if (qs.length === 0 && ps.length === 0 && es.length === 0 && ws.length === 0) {
      return ["mixed: at least one of `questions`, `passages`, `emqs`, or `prompts` is required"];
    }
    const hasMcq = qs.length > 0 || ps.length > 0 || es.length > 0;
    if (!hasMcq || ws.length === 0) {
      errors.push("mixed: needs both MCQ content (`questions`, `passages`, and/or `emqs`) and written `prompts`");
    }
    // Legacy mixed drafts may omit `correct`; validate only declared keys
    // while keeping original indices in diagnostics.
    const declared = qs.map((q: any, i: number) => ({ q, i })).filter(({ q }: any) => q.correct !== undefined);
    const before = errors.length;
    validateMcqList(declared.map(({ q }: any) => q), "questions", errors, vid, { allowNonMcq: true });
    // Rebase paths from the compacted list back to the original indices.
    for (let e = before; e < errors.length; e++) {
      errors[e] = errors[e].replace(/^questions\[(\d+)\]/, (m: string, n: string) => `questions[${declared[+n].i}]`);
    }
    if (parsed.emqs !== undefined) validateEmqSets(parsed.emqs, "emqs", errors, vid);
    ws.forEach((p: any, i: number) => {
      const prefix = `prompts[${i}]`;
      if (!vid(p.id)) errors.push(`${prefix}: id required`);
      if (typeof p.prompt !== "string" || !p.prompt.trim()) errors.push(`${prefix}: prompt required`);
      if (p.rubric !== undefined) {
        if (!Array.isArray(p.rubric)) errors.push(`${prefix}: rubric must be an array when present`);
        else validateRubricRows(p.rubric, `${prefix}.rubric`, errors);
      }
      if (p.maxScore !== undefined && (typeof p.maxScore !== "number" || !Number.isFinite(p.maxScore) || p.maxScore <= 0)) {
        errors.push(`${prefix}: maxScore must be a positive number when present`);
      }
    });
    if (parsed.chapters !== undefined && !Array.isArray(parsed.chapters)) {
      errors.push("mixed: `chapters` must be an array when present");
    }
  } else if (contentType === "flashcard") {
    const cs = parsed.cards;
    if (!Array.isArray(cs)) return ["flashcard: `cards` array required"];
    cs.forEach((c: any, i: number) => {
      const prefix = `cards[${i}]`;
      if (!vid(c.id)) errors.push(`${prefix}: id required`);
      const t = c.type || "basic";
      if (t === "cloze") {
        if (typeof c.text !== "string" || !c.text.trim()) errors.push(`${prefix}: cloze card requires text`);
      } else {
        if (typeof c.front !== "string" || !c.front.trim()) errors.push(`${prefix}: front required`);
        if (typeof c.back !== "string" || !c.back.trim()) errors.push(`${prefix}: back required`);
      }
    });
  } else if (contentType === "osce") {
    const ss = parsed.stations;
    if (!Array.isArray(ss)) return ["osce: `stations` array required"];
    ss.forEach((s: any, i: number) => {
      const p = `stations[${i}]`;
      if (!vid(s.id)) errors.push(`${p}: id required`);
      if (typeof s.title !== "string" || !s.title.trim()) errors.push(`${p}: title required`);
      if (typeof s.task !== "string" || !s.task.trim()) errors.push(`${p}: task required`);
      if (typeof s.time !== "number" || s.time <= 0) errors.push(`${p}: time (minutes) required`);
      if (!s.patient || typeof s.patient !== "object") errors.push(`${p}: patient object required`);
      if (!s.hiddenProfile || typeof s.hiddenProfile !== "object") errors.push(`${p}: hiddenProfile object required`);
      if (!s.rubric || typeof s.rubric !== "object") errors.push(`${p}: rubric object required`);
      if (s.type && s.type !== "history" && s.type !== "data-interp") errors.push(`${p}: type must be "history" or "data-interp"`);
      if (s.type === "data-interp" && (!s.dataPresented || typeof s.dataPresented !== "object")) errors.push(`${p}: data-interp stations require a dataPresented object`);
    });
  } else if (contentType === "video") {
    const vs = parsed.videos;
    if (!Array.isArray(vs)) return ["video: `videos` array required"];
    vs.forEach((v: any, i: number) => {
      const p = `videos[${i}]`;
      if (!vid(v.id)) errors.push(`${p}: id required`);
      if (typeof v.title !== "string" || !v.title.trim()) errors.push(`${p}: title required`);
      if (!v.source || typeof v.source !== "object") errors.push(`${p}: source object required`);
      if (v.source.type === "youtube") {
        // The id alphabet only: the id is interpolated into thumbnail and
        // embed URLs, so a slash/question/hash in it would reshape a
        // third-party URL instead of naming a video.
        if (typeof v.source.id !== "string" || !/^[A-Za-z0-9_-]{8,32}$/.test(v.source.id)) errors.push(`${p}: youtube source.id (8-32 chars) required`);
      } else if (v.source.type === "mp4" || v.source.type === "hls") {
        // Parse, do not prefix-match: `startsWith("http")` admits
        // `http:…` / `httpx://…`, which are not stream addresses.
        let streamOk = false;
        if (typeof v.source.url === "string" && /^https?:\/\//i.test(v.source.url) && v.source.url === v.source.url.trim()) {
          try {
            const parsed = new URL(v.source.url);
            streamOk = (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname;
          } catch { streamOk = false; }
        }
        if (!streamOk) errors.push(`${p}: ${v.source.type}.url required`);
      } else if (v.source.type === "r2") {
        // R2-hosted pack media: a path relative to the video's own pack
        // folder (e.g. `media/lecture.mp4`), resolved at runtime against
        // the instance's content base URL so packs stay portable.
        const key = v.source.key;
        if (typeof key !== "string" || !key.trim() || key.includes("..") || key.startsWith("/") || key.includes("\\")) {
          errors.push(`${p}: r2.key must be a relative media path (e.g. media/lecture.mp4)`);
        } else if (!/\.(mp4|webm|m4v|mov|m3u8)$/i.test(key.trim())) {
          errors.push(`${p}: r2.key must end in .mp4/.webm/.m4v/.mov/.m3u8`);
        }
      } else {
        errors.push(`${p}: source.type must be youtube|mp4|hls|r2`);
      }
    });
  } else if (contentType === "library") {}
  return errors;
}
