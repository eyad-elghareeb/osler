"use client";

import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Streaming fallback for admin routes that don't render their own header.
 *
 * `bare` because `AdminShell` already provides the scroll container and the
 * routes that wrap this in `AdminPageFrame` paint their own header — nesting
 * another `.osler-page` here would create a second scroll region.
 */
export default function AdminLoading() {
  // Route/chunk level: paint immediately (delayMs 0). The 120ms flash
  // suppression is only for inner refetches — here a skeleton was
  // explicitly requested, so blank would read as broken.
  return <HubSkeleton statCount={0} cardCount={3} header={false} bare delayMs={0} />;
}
