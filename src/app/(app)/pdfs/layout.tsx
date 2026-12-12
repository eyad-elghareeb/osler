import type { Metadata } from "next";
import { buildSectionMetadata } from "@/lib/osler/section-metadata";

export const metadata: Metadata = buildSectionMetadata({
  path: "/pdfs",
  titleSuffix: "PDFs",
  description: "Books, guidelines and lecture handouts, filed by folder.",
  ogType: "library",
});

export default function PdfsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
