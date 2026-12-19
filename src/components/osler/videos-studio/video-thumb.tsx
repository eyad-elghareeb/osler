"use client";

import * as React from "react";
import { Video as VideoIcon } from "lucide-react";
import type { VideoResource } from "@/lib/osler/types";

/* ── Video thumbnail ─────────────────────────────────────────────────
 *
 * YouTube thumbnail candidates, largest first — when one variant 404s
 * the next is tried instead of leaving a broken tile. Above-fold cards
 * load eagerly; the rest stay lazy.
 */
const YT_THUMB_VARIANTS = ["hqdefault", "mqdefault", "default"] as const;

function thumbCandidates(video: VideoResource): string[] {
  if (video.thumbnail) return [video.thumbnail];
  const src = video.source;
  if (src?.type === "youtube" && src.id) {
    return YT_THUMB_VARIANTS.map((v) => `https://i.ytimg.com/vi/${src.id}/${v}.jpg`);
  }
  return [];
}

export function VideoThumb({ video, eager, alt, iconClass }: {
  video: VideoResource;
  eager?: boolean;
  alt: string;
  iconClass?: string;
}) {
  const srcs = React.useMemo(() => thumbCandidates(video), [video]);
  const [failed, setFailed] = React.useState(0);
  const src = failed < srcs.length ? srcs[failed] : null;
  if (!src) {
    return (
      <div className="absolute inset-0 flex items-center justify-center text-muted-foreground/40">
        <VideoIcon className={iconClass ?? "size-8"} />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      onError={() => setFailed((n) => n + 1)}
      className="absolute inset-0 w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
      loading={eager ? "eager" : "lazy"}
      decoding="async"
    />
  );
}
