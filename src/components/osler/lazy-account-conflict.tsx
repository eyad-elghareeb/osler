"use client";

import dynamic from "next/dynamic";
import { resilientImport } from "@/lib/osler/dynamic-import";

/**
 * The account-conflict prompt is mounted from the ROOT layout on every route,
 * including /login and /404. Keeping its wrapper in this tiny module (rather
 * than in lazy-tools.tsx) prevents the whole lazy-surface registry — and the
 * offline surface strings it carries — from entering every page's first load.
 */
export const AccountConflictDialog = dynamic(
  () => resilientImport(() => import("@/components/osler/account-conflict-dialog").then((m) => ({ default: m.AccountConflictDialog }))),
  { ssr: false, loading: () => null },
);
