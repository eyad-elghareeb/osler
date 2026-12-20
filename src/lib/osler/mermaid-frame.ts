/**
 * Mermaid, rendered behind a sandbox boundary.
 *
 * Mermaid's bundle carries `Function("return this")`, the globalThis fallback
 * that several dependencies share. In a browser it short-circuits on `self` and
 * the constructor is never called — measured, not assumed: the e2e renders with
 * the frame's 'unsafe-eval' removed. So this sandbox is defence in depth rather
 * than a requirement, and it is worth keeping for the other reasons below (an
 * opaque origin, no network, a sanitised string coming back) plus one: the app
 * itself then needs no eval even if a library's code path changes.
 * The frame's allowance is kept deliberately: the negative control passed for a
 * flowchart, one diagram type out of the several the editor offers, and an eval
 * allowance inside an opaque-origin frame with no network is cheap. A run across
 * every diagram type the editor offers is what would let it be dropped.
 * The engine moved into `public/mermaid-frame.html`, loaded in an iframe with
 * `sandbox="allow-scripts"` and no `allow-same-origin`:
 *
 *   - the frame's origin is opaque, so it cannot read this document, its
 *     storage or its cookies;
 *   - its CSP block (public/_headers) sets `connect-src 'none'`, so it has no
 *     network at all;
 *   - the only way in or out is a postMessage of `{osler, id, code}` in and
 *     `{osler, id, svg|error}` back.
 *
 * The app itself therefore runs with no `'unsafe-eval'`, and the eval lives in
 * a document that holds nothing worth stealing and can reach nothing.
 *
 * Two properties are load-bearing and are pinned by tests:
 *   - `parseMermaidMessage` only accepts an answer whose id matches the request
 *     that is outstanding, so one preview can never receive another's diagram;
 *   - `sanitizeMermaidSvg` strips script elements, event handlers and
 *     `javascript:` URLs before the string reaches `dangerouslySetInnerHTML`,
 *     because the SVG now crosses a trust boundary.
 */

export const MERMAID_FRAME_PATH = "/mermaid-frame.html";
export const MERMAID_FRAME_TIMEOUT_MS = 20_000;

export interface MermaidRenderOptions {
  theme?: "default" | "dark";
  fontFamily?: string;
  timeoutMs?: number;
}

interface Pending {
  resolve: (svg: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One frame per document, created on first use. */
interface FrameState {
  iframe: HTMLIFrameElement;
  ready: boolean;
  seq: number;
  pending: Map<string, Pending>;
  /** Requests made before the frame finished loading. The frame is created on
   *  first use, so the very first render always races its own iframe: a
   *  postMessage sent to a window whose document is still about:blank is
   *  delivered to a page with no listener and is lost. Queue instead. */
  queued: Array<() => void>;
}

let state: FrameState | null = null;

/** The answer a frame message carries, or null when it is not an answer to the
 *  request `id`. Pure, so the protocol is testable without a DOM. */
export function parseMermaidMessage(
  data: unknown,
  id: string,
): { svg: string } | { error: string } | null {
  if (!data || typeof data !== "object") return null;
  const message = data as { osler?: unknown; id?: unknown; svg?: unknown; error?: unknown };
  if (message.id !== id) return null;
  if (message.osler === "mermaid-rendered" && typeof message.svg === "string") {
    return { svg: message.svg };
  }
  if (message.osler === "mermaid-error") {
    return { error: typeof message.error === "string" && message.error ? message.error : "render failed" };
  }
  return null;
}

/**
 * Strip everything in a rendered diagram that could execute. Mermaid runs with
 * `securityLevel: "strict"`, which already drops scripts from labels — this is
 * the second lock, applied on the app side, because the string arrives from a
 * different (opaque) origin and is about to be injected as HTML.
 */
export function sanitizeMermaidSvg(svg: string): string {
  return svg
    // <script>…</script> and self-closing <script/>
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    // Inline event handlers: onclick=, onload=, ONERROR=…
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    // javascript:/vbscript: anywhere in an href/xlink:href/src attribute
    .replace(/\b(href|xlink:href|src)\s*=\s*("|')?\s*(javascript|vbscript|data:text\/html)[^"'>\s]*("|')?/gi, "")
    // <foreignObject> embeds arbitrary HTML inside SVG; the app has no diagram
    // that needs it, and it is the classic way to smuggle markup past an SVG
    // filter.
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject\s*>/gi, "");
}

function ensureFrame(): FrameState {
  if (state) return state;
  const iframe = document.createElement("iframe");
  iframe.src = MERMAID_FRAME_PATH;
  // No allow-same-origin on purpose: the frame must not be able to reach this
  // document. allow-scripts is the whole point (it is where eval is allowed).
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("aria-hidden", "true");
  iframe.setAttribute("tabindex", "-1");
  iframe.title = "Diagram renderer";
  iframe.style.cssText = "position:fixed;width:0;height:0;border:0;left:-9999px;top:-9999px;visibility:hidden";
  const created: FrameState = { iframe, ready: false, seq: 0, pending: new Map(), queued: [] };
  window.addEventListener("message", (event) => {
    // The frame's origin is "null" (opaque), so origin is not the check that
    // matters — the source identity is.
    if (event.source !== created.iframe.contentWindow) return;
    const data = event.data as { osler?: unknown } | null;
    if (data && data.osler === "mermaid-ready") {
      created.ready = true;
      const queued = created.queued.splice(0);
      for (const send of queued) send();
      return;
    }
    for (const [id, entry] of created.pending) {
      const answer = parseMermaidMessage(data, id);
      if (!answer) continue;
      clearTimeout(entry.timer);
      created.pending.delete(id);
      if ("svg" in answer) entry.resolve(sanitizeMermaidSvg(answer.svg));
      else entry.reject(new Error(answer.error));
      return;
    }
  });
  document.body.appendChild(iframe);
  state = created;
  return created;
}

/**
 * Render mermaid source to a sanitised SVG string.
 *
 * Rejects with a message the caller can show ("the diagram could not be
 * rendered") rather than hanging or resolving empty: the two preview surfaces
 * both need to say something, and a blank diagram reads as a broken editor.
 */
export function renderMermaidInFrame(code: string, options: MermaidRenderOptions = {}): Promise<string> {
  if (typeof document === "undefined") {
    return Promise.reject(new Error("diagrams can only be rendered in the browser"));
  }
  const frame = ensureFrame();
  const id = `m${(frame.seq += 1)}-${Date.now().toString(36)}`;
  const timeoutMs = options.timeoutMs ?? MERMAID_FRAME_TIMEOUT_MS;
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      frame.pending.delete(id);
      reject(new Error("the diagram renderer did not answer in time"));
    }, timeoutMs);
    frame.pending.set(id, { resolve, reject, timer });
    const send = () => {
      try {
        frame.iframe.contentWindow?.postMessage(
          {
            osler: "mermaid-render",
            id,
            code: code.trim() || "graph TD\n  A --> B",
            theme: options.theme ?? (document.documentElement.classList.contains("dark") ? "dark" : "default"),
            fontFamily: options.fontFamily ?? "",
          },
          "*",
        );
      } catch (error) {
        clearTimeout(timer);
        frame.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    if (frame.ready) send();
    else frame.queued.push(send);
  });
}

/** Test seam: drop the frame so a fresh document starts clean. */
export function resetMermaidFrame(): void {
  if (!state) return;
  try {
    state.iframe.remove();
  } catch {
    /* already detached */
  }
  for (const [, entry] of state.pending) clearTimeout(entry.timer);
  state = null;
}
