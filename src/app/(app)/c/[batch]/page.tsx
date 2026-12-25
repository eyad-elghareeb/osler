/**
 * The batch-scoped home: `/c/<batch>` (decision 1a in
 * docs/cohort-native-schema/decisions.md).
 *
 * The page itself is the dashboard; what the route adds is the scope in the
 * address bar. `scopePrefix()` (src/lib/osler/scope-path.ts) reads it from
 * `location.pathname`, so every API and content URL the dashboard fetches
 * carries `/c/<batch>` and the edge cache, the browser cache and the service
 * worker all key on the batch by construction. The URL asks for a batch; it
 * never grants one — the Worker's seam refuses a batch the reader is not in.
 *
 * Static export: batch ids are instance data, unknown at build time, so only
 * the reserved `shared` cohort is prerendered. Any other `/c/<batch>` is
 * served this shell by the placeholder rules in public/_redirects (Pages)
 * or by the Worker itself (static-assets.ts) and the client
 * router reads the real batch from the URL. Internal links do not carry the
 * prefix yet — navigating away drops the scope until the shell's routing is
 * rebuilt around it, which is the remaining app-side work, not this route.
 */
import { CohortHome } from "@/app/(app)/c/cohort-home";
import { RouteReady } from "@/components/osler/route-ready";

export function generateStaticParams() {
  return [{ batch: "shared" }];
}

export default function CohortHomePage() {
  return (
    <>
      <RouteReady />
      <CohortHome />
    </>
  );
}
