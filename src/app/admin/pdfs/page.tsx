"use client";

import dynamic from "next/dynamic";
import { LoadingState } from "@/components/osler/ui-primitives";
import { RouteReady } from "@/components/osler/route-ready";

const PdfsAdmin = dynamic(
  () => import("@/components/osler/admin/pdfs-admin").then((m) => ({ default: m.PdfsAdmin })),
  { ssr: false, loading: () => <LoadingState className="h-full" /> },
);

/**
 * Admin PDF shelf. Lists the real library PDFs and edits their sidecar titles,
 * which is what /pdfs reads — see `PdfsAdmin`.
 */
export default function AdminPdfsPage() {
  return (
    <>
      <RouteReady />
      <PdfsAdmin />
    </>
  );
}
