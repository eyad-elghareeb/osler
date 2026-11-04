import type { Metadata } from "next";
import { buildSectionMetadata } from "@/lib/osler/section-metadata";

export const metadata: Metadata = buildSectionMetadata({
  path: "/exams",
  titleSuffix: "Exams",
  description: "Scheduled, proctored exams with released results and per-question review.",
  ogType: "quiz",
});

export default function ExamsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
