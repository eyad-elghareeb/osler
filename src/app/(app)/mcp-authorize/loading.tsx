import { SkeletonCard, SkeletonText } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for the MCP authorize screen.
 *
 * A single centred card with a title, an explanation and two actions. It is a
 * one-screen flow, so a hub skeleton would be a lie; the card is the page.
 */
export default function McpAuthorizeLoading() {
  return (
    <div className="flex flex-1 min-h-0 items-center justify-center p-6" aria-busy="true">
      <div className="w-full max-w-md space-y-4">
        <SkeletonCard lines={3} />
        <SkeletonText lines={1} className="mx-auto max-w-[60%]" />
      </div>
    </div>
  );
}
