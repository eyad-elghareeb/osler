"use client";

import * as React from "react";
import { Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { Pressable } from "@/components/osler/motion-primitives";
import { groupCaptures, type CaptureEntry } from "@/lib/osler/cards";
import { cn } from "@/lib/utils";

/**
 * Shrink an uploaded screenshot before it goes into a card.
 *
 * The card draft is kept in this browser, so a full-resolution capture would
 * blow past the storage quota. 1400px wide is wider than any frame on a
 * poster, so nothing is lost visually.
 */
async function downscaleImage(file: File, maxWidth = 1400): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxWidth / bitmap.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("card-image-failed");
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas.toDataURL("image/webp", 0.85);
}

interface DevicePickerProps {
  entries: CaptureEntry[];
  value: string;
  onChange: (src: string) => void;
  className?: string;
}

/**
 * Choose the screenshot that goes inside a device frame.
 *
 * The library is the instance's own press-kit captures - real screens of the
 * product - and an admin can add their own image when the library has
 * nothing they want.
 */
export function DevicePicker({ entries, value, onChange, className }: DevicePickerProps) {
  const { t } = useI18n();
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [busy, setBusy] = React.useState(false);
  const { phone, desktop } = groupCaptures(entries);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      onChange(await downscaleImage(file));
    } catch {
      // A file the browser cannot decode leaves the frame as it was.
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cn("space-y-3", className)}>
      {entries.length === 0 ? (
        <p className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
          {t("admin.cards.devices.empty")}
        </p>
      ) : (
        <div className="space-y-3">
          {[
            { key: "desktop", list: desktop },
            { key: "phone", list: phone },
          ]
            .filter((group) => group.list.length > 0)
            .map((group) => (
              <div key={group.key}>
                <p className="mb-1.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                  {group.key === "phone" ? t("admin.cards.devices.groupPhone") : t("admin.cards.devices.groupDesktop")}
                </p>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                  {group.list.map((entry) => {
                    const selected = entry.src === value;
                    return (
                      <Pressable
                        key={entry.id}
                        type="button"
                        onClick={() => onChange(entry.src)}
                        aria-pressed={selected}
                        title={entry.label}
                        className={cn(
                          "group relative overflow-hidden rounded-lg border transition-colors",
                          "focus-visible:ring-2 focus-visible:ring-primary/40",
                          selected
                            ? "border-primary ring-1 ring-primary/40"
                            : "border-border hover:border-primary/40 hover:shadow-e1",
                        )}
                      >
                        <img
                          src={entry.src}
                          alt={entry.label}
                          className="h-14 w-full object-cover object-top"
                          loading="lazy"
                          decoding="async"
                        />
                        <span className="absolute inset-x-0 bottom-0 truncate bg-background/85 px-1.5 py-0.5 text-xs text-muted-foreground">
                          {entry.label}
                        </span>
                      </Pressable>
                    );
                  })}
                </div>
              </div>
            ))}
        </div>
      )}

      <input aria-label={t("admin.cards.devices.upload")}
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(event) => {
          void handleFile(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
      >
        <Upload className="size-3.5" />
        {busy ? t("admin.cards.devices.uploading") : t("admin.cards.devices.upload")}
      </Button>
    </div>
  );
}
