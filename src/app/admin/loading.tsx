"use client";

import { LoadingState } from "@/components/osler/ui-primitives";

/**
 * Streaming fallback for admin routes that don't render their own header.
 *
 * A centered spinner — the previous HubSkeleton mimicked a student hub
 * (header + stat tiles + cards) that never matches any admin page, so it
 * read as broken layout rather than loading.
 */
export default function AdminLoading() {
  // Route/chunk level: paint immediately (delayMs 0). The 120ms flash
  // suppression is only for inner refetches — here a loading state was
  // explicitly requested, so blank would read as broken.
  return <LoadingState size="lg" delayMs={0} />;
}
