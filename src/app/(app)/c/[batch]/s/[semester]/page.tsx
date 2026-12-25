/**
 * The semester-scoped home: `/c/<batch>/s/<semester>`, the common address
 * (most content is per-semester; see docs/cohort-native-schema.md §2b).
 *
 * Same dashboard, same mechanism as `/c/<batch>`: `scopePrefix()` reads both
 * segments from the address bar, so content fetches resolve to this semester
 * with the batch-wide fallback the read clause promises. Semester ids are
 * instance data, so only the reserved `shared` semester of the `shared`
 * cohort is prerendered — `output: "export"` refuses a dynamic route that
 * generates nothing — and the placeholder rules in public/_redirects
 * (Pages) or the Worker itself (static-assets.ts) serve the shell for any
 * real batch/semester; in `next dev` the route answers
 * directly. The prerendered shell grants nothing: the URL asks, the seam
 * decides.
 */
import { CohortHome } from "@/app/(app)/c/cohort-home";
import { RouteReady } from "@/components/osler/route-ready";

export function generateStaticParams() {
  return [{ batch: "shared", semester: "shared" }];
}

export default function SemesterHomePage() {
  return (
    <>
      <RouteReady />
      <CohortHome />
    </>
  );
}
