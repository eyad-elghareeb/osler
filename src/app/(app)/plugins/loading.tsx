import { HubSkeleton } from "@/components/osler/ui-primitives";

/** Route-level loading boundary for host-rendered plugin pages. */
export default function PluginsLoading() {
  return <HubSkeleton statCount={2} cardCount={3} className="flex flex-col flex-1 min-h-0" />;
}
