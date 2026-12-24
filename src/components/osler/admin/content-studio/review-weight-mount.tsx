"use client";

/**
 * The folder's review weight, wired to the two places a weight actually lives.
 *
 * A folder's own number goes into a `folder.json` beside its packs; an exam's
 * own number goes into that pack's draft body, the same field the editor's
 * per-file control writes. Both writes live here rather than in the panel, so
 * the panel stays a pure view and this is the only file that touches the API.
 *
 * The pack weights are not on the admin tree, so they are read when the folder
 * is opened - one draft read per file, which is why there is a loading line
 * instead of pretending every exam is unweighted until someone clicks.
 */

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { adminApi } from "@/components/osler/admin/admin-api";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { ReviewWeightControl } from "./review-weight-control";
import { clampReviewWeight, withReviewWeight, type WeightablePack } from "@/lib/osler/review-weights";

const WEIGHTED_TYPES = new Set(["quiz", "bank", "mixed"]);

export function ReviewWeightMount({ node, canManage }: { node: ContentTreeNode; canManage: boolean }) {
  const { t } = useI18n();
  const [packs, setPacks] = React.useState<WeightablePack[] | null>(null);

  const files = React.useMemo(
    () => (node.items ?? []).filter((child) => child.kind === "file" && child.cloudObject && WEIGHTED_TYPES.has(child.cloudObject.content_type)),
    [node],
  );

  React.useEffect(() => {
    let cancelled = false;
    if (!files.length) {
      setPacks([]);
      return;
    }
    void (async () => {
      const loaded: WeightablePack[] = [];
      for (const file of files) {
        const id = file.cloudObject?.id;
        if (!id) continue;
        try {
          const object = await adminApi.getContent(id, { slot: "draft" });
          let weight: number | undefined;
          try {
            const parsed = JSON.parse(object.body ?? "") as Record<string, unknown>;
            weight = typeof parsed.reviewWeight === "number" ? parsed.reviewWeight : undefined;
          } catch {
            weight = undefined;
          }
          loaded.push({ uid: id, title: file.name, path: node.sourcePath ?? node.id, reviewWeight: weight });
        } catch {
          loaded.push({ uid: id, title: file.name, path: node.sourcePath ?? node.id });
        }
      }
      if (!cancelled) setPacks(loaded);
    })();
    return () => {
      cancelled = true;
    };
  }, [files, node]);

  const folderKey = React.useMemo(() => {
    // The upload route only accepts keys inside a content keyspace
    // (`content-files/…`); stripping that prefix here made every folder
    // weight save fail with "Invalid key". Keep the key as the tree holds
    // it, and only accept a sourcePath that already names a keyspace.
    const raw = node.r2Key ?? node.sourcePath ?? "";
    const base = raw.replace(/\/+$/, "");
    if (!base.startsWith("content-files/") && !base.startsWith("content-staging/")) return null;
    return `${base}/folder.json`;
  }, [node]);

  const onSaveFolder = async (weight: number) => {
    if (!folderKey) throw new Error("this folder has no storage path, so it cannot carry a weight");
    const value = clampReviewWeight(weight);
    // Off removes the key rather than writing a zero: zero and absent must not
    // look the same to the generator.
    await adminApi.uploadFile(folderKey, JSON.stringify(value > 0 ? { reviewWeight: value } : {}, null, 2));
  };

  const onSaveExam = async (uid: string, weight: number) => {
    const object = await adminApi.getContent(uid, { slot: "draft" });
    const parsed = JSON.parse(object.body ?? "") as Record<string, unknown>;
    const next = withReviewWeight(parsed, weight);
    await adminApi.saveDraft(uid, JSON.stringify(next, null, 2), { expectedUpdatedAt: object.updated_at });
    setPacks((prev) => prev && prev.map((p) => (p.uid === uid ? { ...p, reviewWeight: clampReviewWeight(weight) } : p)));
  };

  if (packs === null) return <p className="text-xs text-muted-foreground">{t("admin.content.weights.loading")}</p>;

  return (
    <ReviewWeightControl
      folderPath={folderKey ?? node.name}
      folderWeight={node.folderWeight}
      packs={packs}
      canEdit={canManage}
      onSaveFolder={onSaveFolder}
      onSaveExam={onSaveExam}
    />
  );
}
