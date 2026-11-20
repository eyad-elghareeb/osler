"use client";

import dynamic from "next/dynamic";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { Loader2 } from "lucide-react";

/** Admin social-card studio. Kept in its own module so pages that already
 *  import the shared lazy-tools registry do not pay for this wrapper. */
export const CardStudio = dynamic(
  () => resilientImport(() => import("@/components/osler/admin/cards/card-studio").then((m) => ({ default: m.CardStudio }))),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-40 items-center justify-center text-muted-foreground">
        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
      </div>
    ),
  },
);
