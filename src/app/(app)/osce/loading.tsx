import { HubSkeleton } from "@/components/osler/ui-primitives";

/** Route-level loading boundary for the OSCE hub: station cards under a stat
 *  row. */
export default function OsceLoading() {
  return <HubSkeleton statCount={2} cardCount={6} className="flex flex-col flex-1 min-h-0" />;
}
