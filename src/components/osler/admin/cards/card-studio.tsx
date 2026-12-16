"use client";

import * as React from "react";
import {
  Copy,
  Download,
  Images,
  LayoutTemplate,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ToastAction } from "@/components/ui/toast";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { FormField, SectionHeading, SegmentedControl } from "@/components/osler/ui-primitives";
import { errText } from "@/components/osler/admin/admin-api";
import { SourcePicker } from "@/components/osler/admin/export/source-picker";
import { useExportCatalog } from "@/components/osler/admin/export/use-export-sources";
import { haptic } from "@/lib/osler/native";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";
import {
  CARD_PRESETS,
  CARD_PRESET_ORDER,
  CARD_SIZES,
  applyPackToSpec,
  cardFileName,
  copyCardToClipboard,
  deleteCardDraft,
  downloadCard,
  engineChips,
  exportCardPng,
  listCardDrafts,
  loadCaptureLibrary,
  loadCardPrefill,
  saveCardDraft,
  type CardChip,
  type CardDevice,
  type CardDraft,
  type CardPaletteId,
  type CardPrefill,
  type CardSizeId,
  type CardSpec,
  type CaptureEntry,
  type DeviceKind,
} from "@/lib/osler/cards";
import { ChipEditor } from "./chip-editor";
import { CardPreview } from "./card-preview";
import { DevicePicker } from "./device-picker";

/** The label keys, typed so the dictionary keeps them honest. */
const SIZE_LABEL_KEYS = {
  square: "admin.cards.template.square",
  slide: "admin.cards.template.slide",
  story: "admin.cards.template.story",
  link: "admin.cards.template.link",
} as const satisfies Record<CardSizeId, string>;

const PALETTE_LABEL_KEYS = {
  brand: "admin.cards.palette.brand",
  midnight: "admin.cards.palette.midnight",
  light: "admin.cards.palette.light",
} as const satisfies Record<CardPaletteId, string>;

const DEVICE_LABEL_KEYS = {
  laptop: "admin.cards.devices.laptop",
  tablet: "admin.cards.devices.tablet",
  phone: "admin.cards.devices.phone",
} as const satisfies Record<DeviceKind, string>;

/**
 * The social card studio.
 *
 * One screen: pick a template, write the copy, choose what goes in the device
 * frames, export a PNG. The preview is the painter, so the download is the
 * card on screen - there is no second renderer to fall out of step.
 */
export interface CardStudioProps {
  /** Pre-fill the studio from another admin surface (exam results, top
   *  learners, progress). Omit for the standalone /admin/cards editor. */
  initialSpec?: CardSpec;
  /** Embedded in a dialog: skip the pack picker and catalog load. */
  compact?: boolean;
}

export function CardStudio({ initialSpec, compact = false }: CardStudioProps = {}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();

  const [spec, setSpec] = React.useState<CardSpec>(() => initialSpec ?? {
    size: "square",
    direction: "ltr",
    directionMode: "auto",
    palette: "brand",
    brand: { name: "Osler", showMark: true },
    headline: {
      eyebrow: "",
      title: t("admin.cards.defaults.title"),
      accent: t("admin.cards.defaults.accent"),
      support: t("admin.cards.defaults.support"),
    },
    chips: [],
    devices: [],
    showEcg: true,
  });

  React.useEffect(() => {
    if (initialSpec) setSpec(initialSpec);
  }, [initialSpec]);

  const [captures, setCaptures] = React.useState<CaptureEntry[]>([]);
  const [prefill, setPrefill] = React.useState<CardPrefill | null>(null);
  const [drafts, setDrafts] = React.useState<CardDraft[]>([]);
  const [draftName, setDraftName] = React.useState("");
  const [packUid, setPackUid] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const capturesApplied = React.useRef(false);

  // The pack catalog is the admin export's own: one read of the published
  // content index, no pack bodies, and the same folder tree the export tab
  // browses.
  // A compact composer has no pack picker — don't fan out the whole content
  // catalog just to render an already pre-filled card.
  const catalog = useExportCatalog({ includeDrafts: false, enabled: !compact });

  // ── Load the instance's own data once ─────────────────────────────────
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      const [library, data] = await Promise.all([loadCaptureLibrary(), loadCardPrefill()]);
      if (cancelled) return;
      setCaptures(library.entries);
      setPrefill(data);
      setDrafts(listCardDrafts());
      // Prefill the copy from the instance: site name, tagline, engine chips.
      // An embedded studio already has complete, TRANSLATED copy from its
      // caller (builders.ts) — overwriting it with the site tagline made every
      // generated card say the same generic thing.
      if (!initialSpec) {
        setSpec((prev) => ({
          ...prev,
          brand: { ...prev.brand, name: data.siteName },
          chips: prev.chips.length > 0 ? prev.chips : engineChips(data.engines),
          headline: { ...prev.headline, support: prev.headline.support || data.tagline },
        }));
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  /** The device frames a template shows, reusing the shots already picked. */
  const devicesFor = React.useCallback(
    (size: CardSizeId, previous: CardDevice[]) => {
      const phone = captures.find((entry) => entry.form === "phone");
      const desktop = captures.find((entry) => entry.form === "desktop");
      const devices: CardDevice[] = [];
      for (const kind of CARD_PRESETS[size].devices) {
        const kept = previous.find((device) => device.kind === kind);
        // A phone frame crops a desktop capture just as well - the reference
        // posters do exactly that.
        const entry = kind === "phone" ? (phone ?? desktop) : desktop;
        devices.push({
          kind,
          src: kept?.src ?? entry?.src ?? "",
          tag: kept?.tag ?? t(DEVICE_LABEL_KEYS[kind]),
        });
      }
      return devices;
    },
    [captures, t],
  );

  // Fill the device frames with the instance's own press-kit captures.
  React.useEffect(() => {
    if (capturesApplied.current || captures.length === 0) return;
    capturesApplied.current = true;
    setSpec((prev) =>
      prev.devices.length > 0 ? prev : { ...prev, devices: devicesFor(prev.size, prev.devices) },
    );
  }, [captures, devicesFor]);

  // ── Spec helpers ───────────────────────────────────────────────────────
  const patch = React.useCallback((partial: Partial<CardSpec>) => {
    setSpec((prev) => ({ ...prev, ...partial }));
  }, []);

  const patchHeadline = React.useCallback((partial: Partial<CardSpec["headline"]>) => {
    setSpec((prev) => ({ ...prev, headline: { ...prev.headline, ...partial } }));
  }, []);

  const setSize = (size: CardSizeId) => {
    haptic("selection");
    setSpec((prev) => ({
      ...prev,
      size,
      palette: CARD_PRESETS[size].palette,
      showEcg: CARD_PRESETS[size].showEcg,
      devices: devicesFor(size, prev.devices),
    }));
  };

  const setDevice = (kind: DeviceKind, patchDevice: Partial<CardDevice>) => {
    setSpec((prev) => ({
      ...prev,
      devices: prev.devices.map((device) =>
        device.kind === kind ? { ...device, ...patchDevice } : device,
      ),
    }));
  };

  const toggleDevice = (kind: DeviceKind, on: boolean) => {
    haptic("selection");
    setSpec((prev) => {
      if (!on) return { ...prev, devices: prev.devices.filter((device) => device.kind !== kind) };
      if (prev.devices.some((device) => device.kind === kind)) return prev;
      const order = CARD_PRESETS[prev.size].devices;
      const next = [...prev.devices, { kind, src: "", tag: t(DEVICE_LABEL_KEYS[kind]) }];
      return { ...prev, devices: next.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)) };
    });
  };

  const applyPack = () => {
    const source = catalog.sources.find((candidate) => candidate.id === packUid);
    if (!source) return;
    setSpec((prev) =>
      applyPackToSpec(
        prev,
        {
          uid: source.id,
          title: source.title,
          type: source.type,
          questions: source.questionCount,
        },
        prefill?.engines ?? [],
        (count) => t("admin.cards.pack.questions", { n: count }),
      ),
    );
    toast({ title: t("admin.cards.pack.applied", { title: source.title }) });
    haptic("success");
  };

  const reset = () => {
    haptic("light");
    const previous = spec;
    setSpec((prev) => ({
      ...prev,
      headline: {
        eyebrow: "",
        title: t("admin.cards.defaults.title"),
        accent: t("admin.cards.defaults.accent"),
        support: t("admin.cards.defaults.support"),
      },
      chips: [],
    }));
    // A reset throws away the copy, so it offers the way back.
    toast({
      title: t("admin.cards.resetDone"),
      action: (
        <ToastAction altText={t("admin.cards.undoReset")} onClick={() => setSpec(previous)}>
          {t("admin.cards.undoReset")}
        </ToastAction>
      ),
    });
  };

  // ── Export ─────────────────────────────────────────────────────────────
  /** Why an export failed, so the toast can say something actionable. */
  const exportFailure = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/tainted|SecurityError/i.test(message)) return "admin.cards.export.tainted";
    if (/clipboard-unsupported/.test(message)) return "admin.cards.export.clipboardUnsupported";
    return "admin.cards.export.failed";
  };

  const handleDownload = async (scale: number) => {
    setBusy(true);
    try {
      const blob = await exportCardPng(spec, { scale });
      downloadCard(blob, cardFileName(spec));
      haptic("success");
      toast({ title: t("admin.cards.export.downloaded") });
    } catch (error) {
      toast({
        title: t(exportFailure(error)),
        description: errText(error),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    setBusy(true);
    try {
      await copyCardToClipboard(spec, { scale: 2 });
      haptic("success");
      toast({ title: t("admin.cards.export.copied") });
    } catch (error) {
      toast({
        title: t(exportFailure(error)),
        description: errText(error),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  // ── Drafts ─────────────────────────────────────────────────────────────
  const handleSaveDraft = () => {
    const id = freshId("card");
    const saved = saveCardDraft({ id, name: draftName.trim() || t("admin.cards.drafts.namePlaceholder"), spec, updatedAt: Date.now() });
    setDrafts(listCardDrafts());
    setDraftName("");
    haptic(saved ? "success" : "error");
    toast(
      saved
        ? { title: t("admin.cards.drafts.saved") }
        : { title: t("admin.cards.drafts.saveFailed"), variant: "destructive" },
    );
  };

  const handleOpenDraft = (draft: CardDraft) => {
    setSpec(draft.spec);
    haptic("light");
  };

  const handleDeleteDraft = (id: string) => {
    haptic("warning");
    deleteCardDraft(id);
    setDrafts(listCardDrafts());
  };

  const size = CARD_SIZES[spec.size];
  const deviceKinds = CARD_PRESETS[spec.size].devices;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      {/* ── Controls ─────────────────────────────────────────────────── */}
      <div className="order-2 space-y-6 lg:order-1">
        <section className="space-y-3">
          <SectionHeading icon={LayoutTemplate}>{t("admin.cards.template.title")}</SectionHeading>
          <div className="-mx-1 overflow-x-auto px-1 pb-1 osler-scroll">
            <SegmentedControl<CardSizeId>
              label={t("admin.cards.template.title")}
              value={spec.size}
              onChange={setSize}
              options={CARD_PRESET_ORDER.map((id) => ({
                value: id,
                label: t(SIZE_LABEL_KEYS[id]),
              }))}
              className="min-w-max"
            />
          </div>
          <p className="text-xs text-muted-foreground">{t("admin.cards.template.hint")}</p>

          <div className="pt-2">
            <FormField label={t("admin.cards.palette.title")}>
              <SegmentedControl<CardPaletteId>
                label={t("admin.cards.palette.title")}
                value={spec.palette}
                onChange={(palette) => {
                  haptic("selection");
                  patch({ palette });
                }}
                options={(["brand", "midnight", "light"] as CardPaletteId[]).map((id) => ({
                  value: id,
                  label: t(PALETTE_LABEL_KEYS[id]),
                }))}
                fullWidth
              />
            </FormField>
          </div>

          <div className="pt-2">
            <FormField
              label={t("admin.cards.direction.title")}
              hint={t("admin.cards.direction.hint")}
            >
              <SegmentedControl
                label={t("admin.cards.direction.title")}
                value={spec.directionMode ?? "auto"}
                onChange={(mode) => {
                  haptic("selection");
                  patch({ directionMode: mode });
                }}
                options={[
                  { value: "auto", label: t("admin.cards.direction.auto") },
                  { value: "rtl", label: t("admin.cards.direction.rtl") },
                  { value: "ltr", label: t("admin.cards.direction.ltr") },
                ]}
                fullWidth
              />
            </FormField>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <Label htmlFor="cards-ecg" className="text-sm font-medium text-foreground">
              {t("admin.cards.ecg")}
            </Label>
            <Switch
              id="cards-ecg"
              checked={spec.showEcg}
              onCheckedChange={(checked) => {
                haptic("selection");
                patch({ showEcg: checked });
              }}
            />
          </div>
        </section>

        <section className="space-y-3">
          <SectionHeading>{t("admin.cards.copy.title")}</SectionHeading>
          <FormField label={t("admin.cards.copy.eyebrow")} htmlFor="cards-eyebrow">
            <Input
              id="cards-eyebrow"
              value={spec.headline.eyebrow ?? ""}
              onChange={(event) => patchHeadline({ eyebrow: event.target.value })}
              className="h-9"
            />
          </FormField>
          <FormField label={t("admin.cards.copy.headline")} htmlFor="cards-title">
            <Textarea
              id="cards-title"
              rows={2}
              value={spec.headline.title}
              onChange={(event) => patchHeadline({ title: event.target.value })}
              className="resize-none text-sm"
            />
          </FormField>
          <FormField label={t("admin.cards.copy.accent")} htmlFor="cards-accent">
            <Textarea
              id="cards-accent"
              rows={2}
              value={spec.headline.accent}
              onChange={(event) => patchHeadline({ accent: event.target.value })}
              className="resize-none text-sm font-semibold"
            />
          </FormField>
          <FormField label={t("admin.cards.copy.support")} htmlFor="cards-support" hint={t("admin.cards.copy.hint")}>
            <Textarea
              id="cards-support"
              rows={2}
              value={spec.headline.support ?? ""}
              onChange={(event) => patchHeadline({ support: event.target.value })}
              className="resize-none text-sm"
            />
          </FormField>
          <FormField label={t("admin.cards.brandName")} htmlFor="cards-brand">
            <Input
              id="cards-brand"
              value={spec.brand.name}
              onChange={(event) =>
                patch({ brand: { ...spec.brand, name: event.target.value } })
              }
              className="h-9"
            />
          </FormField>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="cards-mark" className="text-sm font-medium text-foreground">
              {t("admin.cards.mark")}
            </Label>
            <Switch
              id="cards-mark"
              checked={spec.brand.showMark}
              onCheckedChange={(checked) => {
                haptic("selection");
                patch({ brand: { ...spec.brand, showMark: checked } });
              }}
            />
          </div>
        </section>

        <section className="space-y-3">
          <SectionHeading>{t("admin.cards.chips.title")}</SectionHeading>
          {spec.chips.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("admin.cards.chips.empty")}</p>
          ) : null}
          <ChipEditor chips={spec.chips} onChange={(chips: CardChip[]) => patch({ chips })} />
        </section>

        {deviceKinds.length > 0 && (
          <section className="space-y-3">
            <SectionHeading icon={Images}>{t("admin.cards.devices.title")}</SectionHeading>
            {deviceKinds.map((kind) => {
              const device = spec.devices.find((candidate) => candidate.kind === kind);
              return (
                <div key={kind} className="space-y-2 rounded-xl border border-border p-3">
                  <div className="flex items-center justify-between gap-3">
                    <Label htmlFor={`cards-device-${kind}`} className="text-sm font-medium">
                      {t(DEVICE_LABEL_KEYS[kind])}
                    </Label>
                    <Switch
                      id={`cards-device-${kind}`}
                      checked={Boolean(device)}
                      onCheckedChange={(checked) => toggleDevice(kind, checked)}
                    />
                  </div>
                  {device && (
                    <>
                      <div className="flex items-center gap-2">
                        <Input
                          value={device.tag ?? ""}
                          onChange={(event) => setDevice(kind, { tag: event.target.value })}
                          placeholder={t("admin.cards.devices.tag")}
                          aria-label={t("admin.cards.devices.tag")}
                          className="h-8 text-sm"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="iconSm"
                          onClick={() => setDevice(kind, { src: "" })}
                          aria-label={t("admin.cards.devices.clear")}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                      <DevicePicker
                        entries={captures}
                        value={device.src}
                        onChange={(src) => setDevice(kind, { src })}
                      />
                    </>
                  )}
                </div>
              );
            })}
          </section>
        )}

        {!compact && <section className="space-y-3">
          <SourcePicker
            mode="single"
            title={t("admin.cards.pack.title")}
            emptyText={t("admin.cards.pack.none")}
            sources={catalog.sources}
            tree={catalog.tree}
            selected={packUid ? [packUid] : []}
            onChange={(next) => setPackUid(next[0] ?? "")}
            loading={catalog.loading}
          />
          {packUid && (
            <Button type="button" variant="outline" size="sm" onClick={applyPack} className="w-full">
              {t("admin.cards.pack.apply")}
            </Button>
          )}
        </section>}

        <section className="space-y-3">
          <SectionHeading icon={Save}>{t("admin.cards.drafts.title")}</SectionHeading>
          <div className="flex items-center gap-2">
            <Input
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
              placeholder={t("admin.cards.drafts.namePlaceholder")}
              aria-label={t("admin.cards.drafts.name")}
              className="h-9"
            />
            <Button type="button" variant="outline" size="sm" onClick={handleSaveDraft}>
              {t("admin.cards.drafts.save")}
            </Button>
          </div>
          {drafts.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("admin.cards.drafts.empty")}</p>
          ) : (
            <ul className="space-y-1.5">
              {drafts.map((draft) => (
                <li key={draft.id} className="flex items-center gap-2 rounded-lg border border-border px-2.5 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-xs">{draft.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {new Date(draft.updatedAt).toLocaleDateString(lang)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="iconSm"
                    onClick={() => handleOpenDraft(draft)}
                    aria-label={t("admin.cards.drafts.open")}
                  >
                    <Copy className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="iconSm"
                    onClick={() => handleDeleteDraft(draft.id)}
                    aria-label={t("admin.cards.drafts.delete")}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* ── Preview + export ─────────────────────────────────────────── */}
      <div className="order-1 space-y-4 lg:order-2">
        <div className="flex flex-col items-center gap-4 lg:sticky lg:top-6">
          <div className="flex w-full items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              {t("admin.cards.export.dimensions", { w: size.width, h: size.height })}
            </p>
            <Button type="button" variant="ghost" size="sm" onClick={reset}>
              <RotateCcw className="size-3.5" />
              {t("admin.cards.reset")}
            </Button>
          </div>

          <CardPreview spec={spec} label={t("admin.cards.preview")} className="bg-card" />

          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button type="button" onClick={() => void handleDownload(1)} disabled={busy}>
              <Download className="size-4" />
              {t("admin.cards.export.png")}
            </Button>
            <Button type="button" variant="outline" onClick={() => void handleDownload(2)} disabled={busy}>
              <Download className="size-4" />
              {t("admin.cards.export.png2x")}
            </Button>
            <Button type="button" variant="outline" onClick={() => void handleCopy()} disabled={busy}>
              <Copy className="size-4" />
              {t("admin.cards.export.copy")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
