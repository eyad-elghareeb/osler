"use client";

import * as React from "react";
import { Suspense } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { useI18n } from "@/components/osler/i18n-provider";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { LoadingState } from "@/components/osler/ui-primitives";
import { RouteReady } from "@/components/osler/route-ready";

const ContentStudio = dynamic(
  () => import("@/components/osler/admin/content-studio/content-studio").then((m) => ({ default: m.ContentStudio })),
  { ssr: false, loading: () => <LoadingState className="h-full" /> },
);

// The editor (and its structured-editor dependency tree) only loads when an
// `?id=` edit is actually opened — landing on the hub pulls just the studio.
const ContentEditor = dynamic(
  () => import("@/components/osler/admin/content-editor").then((m) => ({ default: m.ContentEditor })),
  { ssr: false, loading: () => <LoadingState className="h-full" /> },
);

/**
 * Admin content hub + editor, driven by `?id=<content-uuid>` or
 * `?key=<r2-key>`, with an optional `?focus=<question-id>` deep link that
 * expands + scrolls to one question (support-ticket shortcut).
 *
 * A ticket-originated jump also carries `?from=tickets&ticketId=<id>` so the
 * editor's back button returns to that ticket's dialog instead of the studio
 * hub.
 *
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders
 * cleanly.
 *
 * The hub now renders the new Content Studio — a file-explorer-style
 * workspace that fills the full admin content area. When `?id=` is set,
 * the in-place content editor takes over instead.
 */
export default function AdminContentPage() {
  return (
    <Suspense fallback={null}>
      <RouteReady />
      <AdminContentView />
    </Suspense>
  );
}

function AdminContentView() {
  const identity = useAdminIdentity();
  const params = useSearchParams();
  const id = params.get("id");
  const focusId = params.get("focus") ?? params.get("qid");
  const folder = params.get("folder") ?? undefined;
  // Ticket-originated edit jump (`from=tickets&ticketId=`): the editor's
  // back button returns to that ticket's dialog.
  const ticketParam = params.get("ticketId") ?? params.get("ticket");
  const returnTicketId = params.get("from") === "tickets" && ticketParam ? ticketParam : null;

  if (id) {
    return (
      <div className="h-full">
        <ContentEditor id={id} focusId={focusId} returnTicketId={returnTicketId} capabilities={identity.capabilities} />
      </div>
    );
  }

  // The studio has its own header + three-column layout — bypass the
  // AdminPageFrame so it can use the full window area. `?folder=` restores
  // the folder an editor back-navigation came from.
  return (
    <div className="h-full min-h-0">
      <ContentStudio capabilities={identity.capabilities} initialFolder={folder} />
    </div>
  );
}
