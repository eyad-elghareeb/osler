import { HubSkeleton } from "@/components/osler/ui-primitives";

/** Route-level loading boundary for the PDFs shelf: cover tiles in a grid. */
export default function PdfsLoading() {
  return <HubSkeleton statCount={0} cardCount={8} className="flex flex-col flex-1 min-h-0" />;
}
