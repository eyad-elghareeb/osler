"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { AlertCircle, Loader2 } from "lucide-react";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { useI18n } from "@/components/osler/i18n-provider";

/**
 * Lazy-loaded heavy on-demand surfaces. Each of these is conditionally
 * mounted (modal, sheet, dialog) or only needed by one engine, so they get
 * their own chunk and load when first opened instead of shipping with the
 * app shell. Fallbacks render nothing for overlays — the chunk arrives
 * before the open animation completes — or a small spinner for inline
 * editors where blank space would look broken.
 */

const nullFallback = () => null;

/**
 * Guards every dynamic surface against chunk-load failures (offline first
 * open, stale deploy). next/dynamic can't absorb a rejected loader — the
 * throw happens at render time and, with no error boundary above it, used to
 * unmount the whole tree (the white-screen "crash"). Render a short
 * explanation instead; resilientImport has already retried once by then.
 *
 * `open` awareness: always-mounted overlays (notes, assistant, settings
 * panels) must stay invisible while closed — a missing chunk for a surface
 * the user never opened is not an error worth painting. Pass
 * `boundaryOpen={false}` and the failure renders null; flipping it to true
 * remounts the loader for a fresh attempt (back online since, deploy
 * settled) and shows the explanation only if that also fails. Inline views
 * (readers, settings sections) omit it and always explain.
 */
class ChunkBoundary extends React.Component<{ children: React.ReactNode; open?: boolean }, { failed: boolean; nonce: number }> {
  state = { failed: false, nonce: 0 };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prevProps: { open?: boolean }) {
    if (this.state.failed && prevProps.open === false && this.props.open !== false) {
      this.setState((s) => ({ failed: false, nonce: s.nonce + 1 }));
    }
  }
  render() {
    // The nonce keys the loader subtree so an open-transition retry actually
    // re-runs the dynamic import instead of replaying the rejected promise.
    if (!this.state.failed) {
      return <React.Fragment key={this.state.nonce}>{this.props.children}</React.Fragment>;
    }
    if (this.props.open === false) return null;
    return <LazySurfaceFallback />;
  }
}

function LazySurfaceFallback() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col items-center gap-1.5 py-8 text-center">
      <AlertCircle className="size-6 text-warning" />
      <p className="text-sm font-semibold">{t("offline.surface.title")}</p>
      <p className="max-w-xs text-xs text-muted-foreground">{t("offline.surface.body")}</p>
    </div>
  );
}

function withChunkBoundary(Comp: React.ComponentType<any>): React.ComponentType<any> {
  return function LazySurface(props: any) {
    const { boundaryOpen, ...rest } = props;
    return (
      <ChunkBoundary open={boundaryOpen}>
        <Comp {...rest} />
      </ChunkBoundary>
    );
  };
}

// Exported for route/page-level dynamics (videos hub, settings sections,
// article readers) and shell surfaces (search, notifications, lightbox) so
// every code-split surface shares the same offline failure semantics —
// explanatory fallback for explicitly-opened views, never a route crash.
// `boundaryOpen` is stripped before reaching the wrapped component, so it
// never collides with a wrapped `open` prop (NotesPanel has its own).
export { ChunkBoundary, withChunkBoundary };

const spinnerFallback = () => (
  <div className="flex items-center justify-center py-8">
    <Loader2 className="size-5 animate-spin text-muted-foreground" />
  </div>
);

export const AiAssistant = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/ai-assistant").then((m) => ({ default: m.AiAssistant }))),
  { ssr: false, loading: nullFallback },
));

export const CalculatorModal = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/calculator").then((m) => ({ default: m.CalculatorModal }))),
  { ssr: false, loading: nullFallback },
));

export const LabValuesSidebar = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/lab-values").then((m) => ({ default: m.LabValuesSidebar }))),
  { ssr: false, loading: nullFallback },
));

export const NotesPanel = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/notes-panel").then((m) => ({ default: m.NotesPanel }))),
  { ssr: false, loading: nullFallback },
));

export const QuizSettingsPanel = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/quiz-settings-panel").then((m) => ({ default: m.QuizSettingsPanel }))),
  { ssr: false, loading: nullFallback },
));

export const FloatingArticleModal = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/article-modal").then((m) => ({ default: m.FloatingArticleModal }))),
  { ssr: false, loading: nullFallback },
));

export const SessionStartDialog = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/session-start-dialog").then((m) => ({ default: m.SessionStartDialog }))),
  { ssr: false, loading: nullFallback },
));

export const AutoResumeSessionDialog = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/resume-session-dialog").then((m) => ({ default: m.AutoResumeSessionDialog }))),
  { ssr: false, loading: nullFallback },
));

export const PdfExportDialog = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/pdf-export-dialog").then((m) => ({ default: m.PdfExportDialog }))),
  { ssr: false, loading: nullFallback },
));

export const MilkdownEditor = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/milkdown-editor").then((m) => ({ default: m.MilkdownEditor }))),
  { ssr: false, loading: spinnerFallback },
));

export const MarkdownPreview = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/admin/editors/markdown-preview").then((m) => ({ default: m.MarkdownPreview }))),
  { ssr: false, loading: spinnerFallback },
));

/**
 * Pin every student-facing dynamic surface's chunk into the SW static cache.
 *
 * next/dynamic chunks are discovered only at first open — the route-shell
 * warmer can't see them — so a first open while offline resolves nothing and
 * the modal silently never appears (the null loading fallback renders forever).
 * Importing the modules here fetches the same webpack chunks through the
 * SW's CacheFirst /_next/static/ handler, so one online session makes every
 * later offline open instant. Admin-only editors (Milkdown, MarkdownPreview)
 * are deliberately left out to keep the warm payload small. Fire-and-forget:
 * failures (offline gap, deploy race) just mean the next open retries.
 *
 * Runtime vendor libs follow the same rule: plyr (direct-file video
 * playback) and epubjs (book reading) are imported dynamically at open time,
 * so without warming the first offline play/open finds no chunk and the
 * player/reader never boots. Both are student offline-critical, unlike the
 * admin-only editors above.
 *
 * Sequencing: the small modal surfaces all resolve together (they own early
 * taps), but the heavyweight modules — notes-panel statically bundles the
 * Milkdown editor (941 KB) and epubjs is 511 KB — fire one at a time behind
 * idle callbacks. Fired together they turned the idle warm into a ~900 ms
 * main-thread burst just after boot: three 300 ms chunk evaluations
 * back-to-back stalled the first taps on the hub that had just handed over
 * interactivity. Sequential (lists in eval cost order) keeps each task under
 * the single worst chunk's own size.
 */
export function warmLazySurfaces(): void {
  // Interaction-aware heavy chain: chunk evaluations must never share the
  // main thread with a gesture. A pointerdown / wheel / key opens a cooldown
  // window and the chain defers its next idle tick while the window is open
  // (the chain still completes — at the first quiet slot). Measured fail:
  // the notes-panel chunk's 304 ms evaluation landed mid-flick on the QBank
  // content tab because requestIdleCallback cannot know a drag is running.
  let gestureCooldownUntil = 0;
  const markGesture = () => {
    gestureCooldownUntil = performance.now() + 1500;
  };
  if (!(window as { __oslerWarmGuard?: boolean }).__oslerWarmGuard) {
    (window as { __oslerWarmGuard?: boolean }).__oslerWarmGuard = true;
    for (const t of ["pointerdown", "wheel", "keydown"] as const) {
      window.addEventListener(t, markGesture, { capture: true, passive: true });
    }
  }
  const runWhenQuiet = (run: () => void) => {
    const tick = () => {
      if (performance.now() >= gestureCooldownUntil) run();
      else window.setTimeout(tick, 400);
    };
    tick();
  };

  void Promise.allSettled([
    import("@/components/osler/calculator"),
    import("@/components/osler/lab-values"),
    import("@/components/osler/quiz-settings-panel"),
    import("@/components/osler/session-start-dialog"),
    import("@/components/osler/article-modal"),
    import("@/components/osler/pdf-export-dialog"),
    import("@/components/osler/ai-assistant"),
    import("plyr"),
  ]);
  const heavy: Array<() => Promise<unknown>> = [
    () => import("epubjs"),
    () => import("@/components/osler/notes-panel"),
  ];
  const next = (i: number) => {
    if (i >= heavy.length) return;
    const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void };
    // Each heavy chunk evaluates synchronously (epub ~290 ms, notes+Milkdown
    // ~320 ms even locally); when one resolves, wait before the next idle
    // tick instead of chaining back-to-back — two consecutive 300 ms
    // stop-the-world pauses were as bad as the burst this chain replaced.
    // The chain also starts 2 s in, not on the very first idle tick: a user's
    // first navigation lands in seconds 1-2 and must not share the main
    // thread with a chunk evaluation (measured 280 ms collision on QBank).
    // On top of the idle gate, each step also waits out the gesture cooldown
    // before its import() fetch/eval starts.
    const schedule = (timeout: number) => {
      window.setTimeout(
        () => {
          if (typeof w.requestIdleCallback === "function") {
            w.requestIdleCallback(() => runWhenQuiet(run), { timeout: 4000 });
          } else window.setTimeout(() => runWhenQuiet(run), 200);
        },
        timeout,
      );
    };
    const run = () => void heavy[i]().catch(() => undefined).then(() => window.setTimeout(() => next(i + 1), 1500));
    schedule(i === 0 ? 2000 : 400);
  };
  next(0);
}
