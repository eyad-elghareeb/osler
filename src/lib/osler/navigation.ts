"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import type { OslerView } from "@/components/osler/app-shell";
import {
  pushWithViewTransition,
  haptic,
  type ViewTransitionDirection,
} from "@/lib/osler/native";
import { warmViewData } from "@/lib/osler/precache";
import { isConstrainedDevice } from "@/lib/osler/performance";
import { readSession, removeSession, writeSession } from "@/lib/osler/local";
import { isPdfPath } from "@/lib/osler/pdf-file";
import { safeReturnPath } from "@/lib/osler/safe-local-path";

export { safeReturnPath };

/**
 * Stable order for top-level Osler views. Used to calculate slide directions.
 */
export const VIEW_ORDER: OslerView[] = [
  "dashboard",
  "plan",
  "qbank",
  "learn",
  "library",
  "pdfs",
  "flashcards",
  "osce",
  "videos",
  "study-tracker",
  "notes",
  "profile",
  "settings",
];

function viewIndex(v: OslerView): number {
  const i = VIEW_ORDER.indexOf(v);
  return i === -1 ? 99 : i;
}

export function directionFor(from: OslerView, to: OslerView): ViewTransitionDirection {
  if (from === to) return "none";
  const fromIdx = viewIndex(from);
  const toIdx = viewIndex(to);
  if (toIdx < fromIdx) return "backward";
  return "forward";
}

/**
 * Derive the active OslerView from the current pathname.
 */
export function useCurrentView(): OslerView {
  const pathname = usePathname();
  if (!pathname || pathname === "/") return "dashboard";
  const segment = pathname.split("/")[1];

  switch (segment) {
    case "plan":
      return "plan";
    case "qbank":
      return "qbank";
    case "learn":
      return "learn";
    case "library":
      return "library";
    case "pdfs":
      return "pdfs";
    case "flashcards":
      return "flashcards";
    case "osce":
      return "osce";
    case "videos":
      return "videos";
    case "study-tracker":
      return "study-tracker";
    case "notes":
      return "notes";
    case "profile":
      return "profile";
    case "settings":
      return "settings";
    case "plugins":
      return "plugin-page";
    default:
      return "dashboard";
  }
}

/**
 * Build a path for a view and optional params (pack uid, article id, video id, settings section).
 *
 * Dynamic content (pack uid, article, video, settings section) is carried in
 * QUERY PARAMS, not path segments. This keeps every route a real static file
 * (`/qbank`, `/library`, `/admin/content`, …) so the static export needs NO
 * dynamic-route placeholder pages and NO `_redirects` SPA-fallback rules.
 * The page reads its param via `useSearchParams()` and renders the content.
 */
export interface OslerRouteParams {
  uid?: string;
  /** QBank folder node uid / Notes page folder id — deep-links into a subfolder view. */
  folder?: string;
  /** Notes page deep-link: open this note in the editor. */
  note?: string;
  /** QBank hub tab to land on ("content" | "create" | "tracker" | "exams"). */
  tab?: string;
  /** Open a pack ON one question (a search hit): the pack's own question id. */
  question?: string;
  article?: string;
  /** A PDF opened at a page, so a note made from a mark lands where it was made. */
  page?: number;
  /** Where a PDF was opened FROM (a same-origin path), so leaving the
   *  reader returns there — the Library folder, the course, the tracker
   *  — instead of dropping the student on the PDFs list. Set
   *  automatically by navigate() when a PDF opens from another view. */
  from?: string;
  video?: string;
  section?: string;
  thread?: string;
  ticket?: string;
  /** Exam deep link (lands on the QBank hub's Exams tab): exam id + attempt id. */
  exam?: string;
  attempt?: string;
  /** Force-resume the active Q-Bank session on arrival (adds ?resume=1). */
  resume?: boolean;
  /** Launch the locally persisted exam attempt on arrival (adds ?examLaunch=1). */
  examLaunch?: boolean;
  /** Open a saved session read-only (?review=<sessionId>). */
  review?: string;
  /** Rebuild a new attempt from a saved session (?retake=<sessionId>). */
  retake?: string;
  /** Plugin page deep link: plugin id + declared page id. */
  plugin?: string;
  pluginPage?: string;
  /** My Content plugin page deep link: one local item id to open. */
  pluginItem?: string;
  /** My Content session launch spec for the QBank player
   *  ("all" | "due" | "wrong" | "flagged" | "folder:<id>" |
   *  "tag:<tag>" | "item:<id>"), consumed once by the studio. */
  myContent?: string;
}

export function routeFor(
  view: OslerView,
  params?: OslerRouteParams
): string {
  switch (view) {
    case "dashboard":
      return "/";
    case "plan":
      return "/plan/";
    case "learn":
      return "/learn/";
    case "library": {
      // `uid` = a library PACK (opens its first article); `article` = the
      // article's file path (opens that exact article).
      const q = new URLSearchParams();
      if (params?.uid) q.set("uid", params.uid);
      if (params?.article) q.set("article", params.article);
      return q.size > 0 ? `/library/?${q.toString()}` : "/library/";
    }
    case "qbank": {
      const q = new URLSearchParams();
      if (params?.uid) q.set("uid", params.uid);
      if (params?.folder) q.set("folder", params.folder);
      if (params?.tab) q.set("tab", params.tab);
      if (params?.resume) q.set("resume", "1");
      if (params?.examLaunch) q.set("examLaunch", "1");
      if (params?.review) q.set("review", params.review);
      if (params?.retake) q.set("retake", params.retake);
      // A question search hit opens the pack at that question, not at its top.
      if (params?.question) q.set("question", params.question);
      if (params?.myContent) q.set("myContent", params.myContent);
      // Exam focus params are only meaningful with the Exams tab; emit them
      // whenever present so blank-focus navigations still surface the tab.
      if (params?.exam || params?.attempt) {
        if (params?.exam) q.set("exam", params.exam);
        if (params?.attempt) q.set("attempt", params.attempt);
        if (!params?.tab) q.set("tab", "exams");
      }
      return q.size > 0 ? `/qbank/?${q.toString()}` : "/qbank/";
    }
    case "flashcards":
      return params?.uid ? `/flashcards/?uid=${encodeURIComponent(params.uid)}` : "/flashcards/";
    case "pdfs": {
      // `uid` = a library PACK (opens the PDF filed in it); `article` = the
      // PDF's file path (opens that exact file).
      const q = new URLSearchParams();
      if (params?.uid) q.set("uid", params.uid);
      if (params?.article) q.set("article", params.article);
      // `page` = the page to open on. A note made from a mark links back here.
      if (params?.page) q.set("page", String(params.page));
      const from = safeReturnPath(params?.from);
      if (from) q.set("from", from);
      return q.size > 0 ? `/pdfs/?${q.toString()}` : "/pdfs/";
    }
    case "osce":
      return params?.uid ? `/osce/?uid=${encodeURIComponent(params.uid)}` : "/osce/";
    case "videos": {
      // `uid` = a video PACK (opens its first video); `video` = the video's
      // stable id (opens that exact video).
      const q = new URLSearchParams();
      if (params?.uid) q.set("uid", params.uid);
      if (params?.video) q.set("video", params.video);
      return q.size > 0 ? `/videos/?${q.toString()}` : "/videos/";
    }
    case "study-tracker":
      return "/study-tracker/";
    case "notes": {
      const q = new URLSearchParams();
      if (params?.note) q.set("note", params.note);
      if (params?.folder) q.set("folder", params.folder);
      return q.size > 0 ? `/notes/?${q.toString()}` : "/notes/";
    }
    case "profile":
      return "/profile/";
    case "plugin-page": {
      const q = new URLSearchParams();
      if (params?.plugin) q.set("plugin", params.plugin);
      if (params?.pluginPage) q.set("page", params.pluginPage);
      if (params?.pluginItem) q.set("item", params.pluginItem);
      const qs = q.toString();
      return qs ? `/plugins/?${qs}` : "/plugins/";
    }
    case "settings": {
      const sp = new URLSearchParams();
      if (params?.section) sp.set("section", params.section);
      if (params?.thread) sp.set("thread", params.thread);
      else if (params?.ticket) sp.set("ticket", params.ticket);
      const qs = sp.toString();
      return qs ? `/settings/?${qs}` : "/settings/";
    }
    default:
      return "/";
  }
}

const PDF_RETURN_KEY = "osler:pdf-return";

/** Remember that this tab pushed the reader on top of `from`, so the
 *  reader's back can pop history (restoring that view and its scroll
 *  memory) instead of pushing a fresh copy of it. */
export function rememberPdfReturn(from: string): void {
  // Private mode refuses the write: the from param alone still returns,
  // via replace.
  writeSession(PDF_RETURN_KEY, from);
}

/** Whether this tab's history really has `from` under the reader. */
export function consumePdfReturn(from: string): boolean {
  const stored = readSession(PDF_RETURN_KEY);
  removeSession(PDF_RETURN_KEY);
  return stored === from;
}

/**
 * Hook returning navigation function with haptics and View Transitions support.
 *
 * NOTE: We deliberately do NOT push/pop a custom nav history stack here.
 * The previous implementation called `pushNavHistory(view)` / `popNavHistory()`
 * alongside `router.push()`, but nothing synced that stack with the browser's
 * real history (no popstate listener). Browser back/forward would change the
 * URL via Next's router but leave the custom stack stale, causing the slide
 * direction heuristic to drift. The `directionFor(currentView, view)` call
 * below computes the direction from the static VIEW_ORDER, which is correct
 * for push navigation and a reasonable approximation for back/forward. The
 * custom stack is still available for components that explicitly manage it
 * (e.g. NavigationStack), but the router hook no longer touches it.
 */
export function useOslerRouter() {
  const router = useRouter();
  const currentView = useCurrentView();

  const prefetch = React.useCallback(
    (view: OslerView, params?: OslerRouteParams) => {
      // On constrained tablets, speculative code/data work competes with the
      // tap that triggered this intent. The route still loads normally after
      // navigation; capable devices retain eager hover/focus prefetching.
      if (isConstrainedDevice()) return;
      // Static export ships no RSC flight endpoint, so router.prefetch()
      // only produces a 404 console error per call (caught but still logged
      // by the browser) — skip the code fetch entirely. Data warming below
      // is the half that actually shortens hub paint and hits real URLs.
      try {
        warmViewData(view);
      } catch {
        // Ignore prefetch error
      }
    },
    []
  );

  const prefetchAll = React.useCallback(() => {
    for (const view of VIEW_ORDER) prefetch(view);
  }, [prefetch]);

  const navigate = React.useCallback(
    (view: OslerView, params?: OslerRouteParams, opts?: { viaTab?: boolean }) => {
      // Opening a PDF from another view remembers where it was opened
      // from. Without this the reader's back closed onto the PDFs list
      // no matter where the student actually was — Library folder,
      // course, tracker — which is the bug Eyad reported.
      let effective = params;
      if (
        view === "pdfs" && (params?.article || params?.uid) && !params?.from &&
        currentView !== "pdfs" && typeof window !== "undefined"
      ) {
        // The Library forwards its own ?article=<file>.pdf links here;
        // remembering that URL verbatim would send back to a page whose
        // only job is forwarding again. The place the student was is the
        // Library itself, so the pdf article param comes off the return.
        const here = new URL(window.location.href);
        if (isPdfPath(here.searchParams.get("article"))) here.searchParams.delete("article");
        const from = `${here.pathname}${here.search}`;
        effective = { ...params, from };
        rememberPdfReturn(from);
      }
      const targetPath = routeFor(view, effective);
      const ordered = directionFor(currentView, view);

      haptic("selection");

      // Same-view navigation (e.g. qbank → qbank?uid=X) is NOT a view change,
      // so it must not run a full-page View Transition. Running one here
      // cross-fades the entire page — including any dialog/overlay that opens
      // or closes in the same tick — and double-fades against that surface's
      // own enter/exit animation (visible as a flicker when a modal closes
      // during pack navigation). The studio stays mounted and re-renders the
      // new param in place, so no global crossfade is needed.
      if (ordered === "none") {
        router.push(targetPath);
        return;
      }

      // Hub switches from the bottom tab bar / desktop top nav are lateral
      // moves, not stack pushes — a full slide implies depth that isn't there
      // and reads as sluggish on every tap. They run the subtle "tab"
      // crossfade (quick fade + whisper of lift, no horizontal travel) with
      // a tight commit budget so the animation starts immediately instead of
      // holding the old page, while drill navigation (search results, pack
      // opens, back) keeps the directional slide and the full budget.
      const direction: ViewTransitionDirection =
        opts?.viaTab ? "tab" : ordered;

      // Cross-view: transition old→new (not old→old). pushWithViewTransition
      // awaits the actual route commit + paint before letting the browser
      // capture the "new" snapshot, so the crossfade never blanks the page.
      pushWithViewTransition((p) => router.push(p), targetPath, direction);
    },
    [currentView, router]
  );

  return { navigate, prefetch, prefetchAll, routeFor, currentView };
}
