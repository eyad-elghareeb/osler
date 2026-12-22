/**
 * The semester-scoped home: `/c/<batch>/s/<semester>`, the common address
 * (most content is per-semester; see docs/cohort-native-schema.md §2b).
 *
 * Same dashboard, same mechanism as `/c/<batch>`: `scopePrefix()` reads both
 * segments from the address bar, so content fetches resolve to this semester
 * with the batch-wide fallback the read clause promises. No semester is
 * prerendered — semester ids are instance data — so the export carries no
 * page here and the `/c/*` rewrite in public/_redirects serves the shell;
 * in `next dev` the route answers directly.
 */
import { CohortHome } from "@/app/(app)/c/cohort-home";

export function generateStaticParams() {
  return [];
}

export default function SemesterHomePage() {
  return <CohortHome />;
}
