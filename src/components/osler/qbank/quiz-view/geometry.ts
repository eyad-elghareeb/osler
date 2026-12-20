/**
 * The measurements and pure lookups behind the quiz view's layout.
 *
 * Lifted out of quiz-view.tsx unchanged: two thresholds and three functions
 * that read content and a tree, with no React, no state and no DOM. They live
 * here because the layout code that uses them is the part of that file most
 * likely to be split next, and these are the pieces a split can move without
 * changing when anything measures.
 */

import type { ContentTreeNode } from "@/lib/osler/types";
import type { SessionQuestion } from "../shared";
import { dirForContent } from "@/lib/osler/i18n";
import { hasArabic } from "@/lib/osler/text-script";

/** Two-column choice layout is considered from this many options on. */
export const TWO_COL_MIN_OPTIONS = 6;

/** Below this viewport width the answer grid stays single column whatever the
 *  measurement says. A canvas can report that two columns fit on a 360px phone
 *  - roughly 150px per option is enough for "Norwegian" and not for "Left
 *  circumflex artery" - and the measurement font stack is not always the stack
 *  that renders. The floor is the device, not the text. */
export const TWO_COL_MIN_VIEWPORT = 380;

/** True when the active question's CONTENT is right-to-left, independent of
 *  the site's UI direction. Declared lang is authoritative; undeclared packs
 *  fall back to detecting Arabic glyphs in the question text. */
export function contentIsRtl(
  q: SessionQuestion | undefined,
  declaredLang: string | null | undefined,
  uiFallback: boolean,
): boolean {
  const declared = dirForContent(declaredLang);
  if (declared === "rtl") return true;
  if (declared === "ltr") return false;
  if (!q) return uiFallback;
  const texts = [
    q.stem,
    ...(q.choices ?? []),
    q.modelAnswer,
    ...(q.rubric ?? []),
    ...(q.redFlags ?? []),
    ...(q.differential ?? []),
    q.explanation,
  ];
  return texts.some((s) => typeof s === "string" && hasArabic(s));
}

export function findArticleFolder(nodes: ContentTreeNode[], uid: string | null): ContentTreeNode | null {
  if (!uid) return nodes[0] ?? null;
  for (const node of nodes) {
    if (node.uid === uid) return node;
    const found = findArticleFolder(node.items ?? [], uid);
    if (found) return found;
  }
  return nodes[0] ?? null;
}

export function articleLeaves(node: ContentTreeNode | null): ContentTreeNode[] {
  if (!node) return [];
  if (!node.items?.length) return [node];
  return node.items.flatMap(articleLeaves);
}
