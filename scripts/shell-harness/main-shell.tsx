import * as React from "react";
import { createRoot } from "react-dom/client";
import { AppShell } from "@/components/osler/app-shell";
import { OslerSessionProvider } from "@/lib/osler/session-context";
import { PdfsStudio } from "@/components/osler/pdfs-studio";
import { QBankStudio } from "@/components/osler/qbank-studio";

const view = new URLSearchParams(window.location.search).get("view") ?? "pdfs";

createRoot(document.getElementById("root")!).render(
  <OslerSessionProvider>
    <AppShell>{view === "qbank" ? <QBankStudio /> : <PdfsStudio />}</AppShell>
  </OslerSessionProvider>
);
