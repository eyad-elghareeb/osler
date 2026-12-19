"use client";

import * as React from "react";
import { loadContentByUid, loadNodeByUid } from "@/lib/osler/content";
import type { AnyContent, ContentTreeNode, EngineType } from "@/lib/osler/types";
import { routeFor } from "@/lib/osler/navigation";
import { nodeFromPack } from "../qbank/shared";

/** The slice of the Next router this hook uses — a full AppRouterInstance
 *  would drag the app-router types into every consumer for one call. */
type ReplaceRouter = { replace: (href: string) => void };

/**
 * Self-load a pack by uid so the studio never unmounts when the URL gains
 * ?uid=X. The page used to swap to a separate pack view (component-type
 * swap = React unmounts the hub + boots a fresh studio, reloading its tree
 * and session state). Keeping the studio mounted with a uid prop preserves
 * the hub, then feeds the loaded pack through the same activeItem /
 * activeContent path the caller already uses.
 */
export function useSelfLoadedPack({
  uid,
  activeItem,
  activeContent,
  router,
}: {
  uid: string | null | undefined;
  activeItem: ContentTreeNode | null | undefined;
  activeContent: AnyContent | null | undefined;
  router: ReplaceRouter;
}): {
  selfPack: { item: ContentTreeNode; content: AnyContent } | null;
  selfPackError: boolean;
} {
  const [selfPack, setSelfPack] = React.useState<{ item: ContentTreeNode; content: AnyContent } | null>(null);
  const [selfPackError, setSelfPackError] = React.useState(false);

  React.useEffect(() => {
    if (!uid || activeItem || activeContent) {
      setSelfPack(null);
      setSelfPackError(false);
      return;
    }
    let cancelled = false;
    setSelfPack(null);
    setSelfPackError(false);
    loadContentByUid(uid)
      .then(async (loaded) => {
        if (cancelled) return;
        if (loaded.type === "flashcard") {
          router.replace(routeFor("flashcards", { uid }));
          return;
        }
        if (loaded.type === "osce") {
          router.replace(routeFor("osce", { uid }));
          return;
        }
        // Resolve the real manifest node so the pack folder path is
        // available — question/choice/explanation images resolve against
        // `item.path`, and the synthetic nodeFromPack node carries an empty
        // path, which 404s every image in an active session (review mode
        // re-resolves the node, which is why images worked there).
        // loadNodeByUid hits the node cache, so this is usually free.
        let node: ContentTreeNode;
        try {
          node = await loadNodeByUid(uid, loaded.type as EngineType);
        } catch {
          node = nodeFromPack(uid, loaded);
        }
        if (cancelled) return;
        setSelfPack({ item: node, content: loaded });
      })
      .catch((e) => {
        if (cancelled) return;
        console.error("Failed to load QBank pack:", e);
        setSelfPackError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [uid, activeItem, activeContent, router]);
  return { selfPack, selfPackError };
}
