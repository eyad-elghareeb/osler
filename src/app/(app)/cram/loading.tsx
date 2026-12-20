import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for Cram.
 *
 * Same contract as videos/loading.tsx: the App Router commits the navigation
 * (shell and URL) before the route segment's chunk resolves, and without this
 * file that interim paints nothing - a dark blank under the shell that reads as
 * a broken page. Cram is a hub of stat tiles over a card grid, so the skeleton
 * keeps that shape rather than a generic block.
 */
export default function CramLoading() {
  // Mounts inside `overflow: visible` `.osler-vt-content` - `flex-1 min-h-0`
  // is the app-shell contract (see app-shell.tsx) or `h-full` collapses on
  // older WebKit to an empty page.
  return <HubSkeleton statCount={3} cardCount={6} className="flex flex-col flex-1 min-h-0" />;
}
