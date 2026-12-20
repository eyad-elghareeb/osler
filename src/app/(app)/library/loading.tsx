import { HubSkeleton } from "@/components/osler/ui-primitives";

/** Route-level loading boundary for the Library hub: a dense card grid of
 *  sources, no stat row. */
export default function LibraryLoading() {
  return <HubSkeleton statCount={0} cardCount={9} className="flex flex-col flex-1 min-h-0" />;
}
