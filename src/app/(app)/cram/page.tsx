"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Cram used to be its own tab. It is now the Review tab inside Q-Bank, ordered
 * rather than merely gathered, so this route survives as a redirect stub: an
 * old bookmark, an installed app's history entry and the iPad's back stack all
 * still resolve instead of 404ing on a page that no longer exists.
 *
 * It is a stub rather than a `_redirects` rule because the static export has no
 * server redirect and `public/_redirects` only carries RSC-prefetch rewrites —
 * this way it works on Cloudflare Pages, Caddy and any self-host alike.
 */
export default function CramPage() {
  const router = useRouter();
  React.useEffect(() => {
    router.replace("/qbank/?tab=review");
  }, [router]);
  return <RouteReady />;
}
