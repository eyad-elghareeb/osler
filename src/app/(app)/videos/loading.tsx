import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for the Videos hub.
 *
 * The Videos studio is the only student surface whose component AND its
 * stylesheet (plyr) arrive as on-demand chunks: on the first open of the
 * route — or whenever its chunks are re-fetched after a deploy — the App
 * Router commits the navigation immediately (the shell and URL switch right
 * away) while the route segment itself is still loading. Without this file
 * that interim state renders NOTHING: a dark blank area under the app shell
 * that reads as "the page is broken", most memorably on Safari where a
 * chunk/CSS load that cannot complete (see the 2026-10 service-worker
 * wire-encoding fix in src/sw.ts) used to hang exactly here forever.
 *
 * A structural skeleton keeps the same shape the hub paints with, so the
 * transition reads as loading instead of missing. The route's own
 * VideosStudio skeleton (dynamic() fallback) covers the studio chunk alone;
 * this file covers everything between route commit and that fallback.
 */
export default function VideosLoading() {
  // WEBKIT-FLEX-HEIGHT FIX: mounts directly in the `overflow: visible`
  // `.osler-vt-content` — needs `flex-1 min-h-0` (contract in app-shell.tsx)
  // or its `h-full` collapses to 0 on older WebKit: an empty page.
  return <HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" />;
}
