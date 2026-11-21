import {
  deviceHeight,
  paintBackground,
  paintBrandLockup,
  paintChips,
  paintClusterGlow,
  paintDevice,
  paintEcg,
  type DeviceFrame,
} from "./primitives";
import { CARD_PALETTES, CARD_SIZES, type CardPalette } from "./tokens";
import { cardFontStack, drawLines, effectiveDirection, fitText } from "./text";
import type { CardDevice, CardDirection, CardSpec, DeviceKind } from "./types";

/**
 * The four template composers.
 *
 * Each one is a fixed composition: the copy sits in a box, the devices sit in
 * a cluster, and the type is shrunk to fit rather than allowed to overflow.
 * The preview and the export run this same code, so what the admin sees is
 * exactly what lands in the PNG.
 */

export interface HeadlineType {
  eyebrow: { size: number; weight: number; gap: number };
  title: { size: number; weight: number; lineHeight: number; maxLines: number; minSize: number; gap: number };
  accent: { size: number; weight: number; lineHeight: number; maxLines: number; minSize: number; gap: number };
  support: { size: number; weight: number; lineHeight: number; maxLines: number; minSize: number; gap: number };
  chips: { size: number; gapTop: number };
}

interface LineBlock {
  text: string;
  size: number;
  weight: number;
  lineHeight: number;
  lines: string[];
  height: number;
}

export interface HeadlineLayout {
  eyebrow: LineBlock | null;
  title: LineBlock;
  accent: LineBlock;
  support: LineBlock | null;
  chipsHeight: number;
  totalHeight: number;
  /** How many stat rows fit after shrink-to-fit. */
  statRows: number;
  /** The type scale actually used — shrink-to-fit may have scaled it down.
   *  Drawing MUST use this, not the original scale, or gaps/rows overflow. */
  type: HeadlineType;
}

/** Scale every size in a type scale. Used when the copy is too tall for its box. */
function scaleType(type: HeadlineType, factor: number): HeadlineType {
  return {
    eyebrow: { ...type.eyebrow, size: type.eyebrow.size * factor, gap: type.eyebrow.gap * factor },
    title: {
      ...type.title,
      size: type.title.size * factor,
      minSize: type.title.minSize * factor,
      gap: type.title.gap * factor,
    },
    accent: {
      ...type.accent,
      size: type.accent.size * factor,
      minSize: type.accent.minSize * factor,
      gap: type.accent.gap * factor,
    },
    support: {
      ...type.support,
      size: type.support.size * factor,
      minSize: type.support.minSize * factor,
      gap: type.support.gap * factor,
    },
    chips: { size: type.chips.size * factor, gapTop: type.chips.gapTop * factor },
  };
}

/**
 * Measure the headline block without drawing it.
 *
 * `maxHeight` is the room the block actually has. When the copy does not fit
 * it, the whole scale steps down - a poster has no scroll, so the type gives
 * way rather than the layout breaking.
 */
function layoutHeadline(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  type: HeadlineType,
  maxWidth: number,
  maxHeight?: number,
  depth = 0,
): HeadlineLayout {
  const eyebrowText = spec.headline.eyebrow?.trim();
  const eyebrow: LineBlock | null = eyebrowText
    ? {
        text: eyebrowText,
        size: type.eyebrow.size,
        weight: type.eyebrow.weight,
        lineHeight: 1.4,
        lines: [eyebrowText],
        height: type.eyebrow.size * 1.4,
      }
    : null;

  const titleFit = fitText(ctx, spec.headline.title, {
    maxWidth,
    maxLines: type.title.maxLines,
    size: type.title.size,
    minSize: type.title.minSize,
    lineHeight: type.title.lineHeight,
    weight: type.title.weight,
  });
  const title: LineBlock = {
    text: spec.headline.title,
    size: titleFit.size,
    weight: type.title.weight,
    lineHeight: type.title.lineHeight,
    lines: titleFit.lines,
    height: titleFit.lines.length * titleFit.size * type.title.lineHeight,
  };

  const accentFit = fitText(ctx, spec.headline.accent, {
    maxWidth,
    maxLines: type.accent.maxLines,
    size: type.accent.size,
    minSize: type.accent.minSize,
    lineHeight: type.accent.lineHeight,
    weight: type.accent.weight,
    preferSingleLine: true,
  });
  const accent: LineBlock = {
    text: spec.headline.accent,
    size: accentFit.size,
    weight: type.accent.weight,
    lineHeight: type.accent.lineHeight,
    lines: accentFit.lines,
    height: accentFit.lines.length * accentFit.size * type.accent.lineHeight,
  };

  const supportText = spec.headline.support?.trim();
  const support: LineBlock | null = supportText
    ? (() => {
        const fit = fitText(ctx, supportText, {
          maxWidth,
          maxLines: type.support.maxLines,
          size: type.support.size,
          minSize: type.support.minSize,
          lineHeight: type.support.lineHeight,
          weight: type.support.weight,
        });
        return {
          text: supportText,
          size: fit.size,
          weight: type.support.weight,
          lineHeight: type.support.lineHeight,
          lines: fit.lines,
          height: fit.lines.length * fit.size * type.support.lineHeight,
        };
      })()
    : null;

  // Match paintChips' real geometry: padY is size*0.5 per side and each row
  // consumes an extra gap*0.5. An undercount here makes the stat block overlap
  // the chips (and wrapped chip rows overlap each other).
  const chipsHeight = (() => {
    if (spec.chips.length === 0) return 0;
    const size = type.chips.size;
    const gap = size * 0.64;
    ctx.save();
    ctx.font = `700 ${Math.round(size)}px ${cardFontStack()}`;
    const widths = spec.chips.map((chip) => ctx.measureText(chip.label).width + size * 2.2);
    ctx.restore();
    let rows = 1;
    let rowWidth = 0;
    for (const width of widths) {
      if (rowWidth > 0 && rowWidth + gap + width > maxWidth) { rows++; rowWidth = 0; }
      rowWidth += (rowWidth > 0 ? gap : 0) + width;
    }
    return type.chips.gapTop + rows * (size * 2 + gap * 0.5);
  })();
  // Stat rows are painted under the headline; measure them here too, or the
  // centered block sits low and a five-row leaderboard can overflow the card.
  // Small templates cannot fit a five-row leaderboard even at half scale.
  // Three rows is the floor that keeps the block legible without overflow.
  const rowCount = Math.min(spec.statRows?.length ?? 0, maxHeight && maxHeight < 320 ? 3 : 5);
  const statRowHeight = rowCount > 0
    ? rowCount * Math.max(34, type.chips.size * 2) + (rowCount - 1) * Math.max(6, type.chips.size * 0.35)
    : 0;

  let total = 0;
  if (eyebrow) total += eyebrow.height + type.eyebrow.gap;
  total += title.height + type.title.gap;
  total += accent.height + type.accent.gap;
  if (support) total += support.height + type.support.gap;
  total += chipsHeight;
  total += statRowHeight;

  // Too tall for the box: step the whole scale down and measure again.
  if (maxHeight && total > maxHeight) {
    const factor = Math.max(0.5, maxHeight / total);
    // Guard the floor: re-measuring at the same scale would recurse forever.
    if (factor < 0.995 && depth < 4) return layoutHeadline(ctx, spec, scaleType(type, factor), maxWidth, maxHeight, depth + 1);
  }

  return { eyebrow, title, accent, support, chipsHeight, totalHeight: total, statRows: rowCount, type };
}

/** Draw the measured headline block at (x, y). */
function drawHeadline(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  palette: CardPalette,
  type: HeadlineType,
  layout: HeadlineLayout,
  options: { x: number; y: number; width: number; align: "start" | "center"; direction: CardDirection },
) {
  const { x, y, width, align, direction } = options;
  const alignValue = align === "center" ? "center" : "start";
  const textX = align === "center" ? x + width / 2 : direction === "rtl" ? x + width : x;

  let cursor = y;
  if (layout.eyebrow) {
    drawLines(ctx, layout.eyebrow.lines, {
      x: textX,
      y: cursor,
      align: alignValue,
      direction,
      size: layout.eyebrow.size,
      lineHeight: layout.eyebrow.lineHeight,
      weight: layout.eyebrow.weight,
      color: palette.muted,
    });
    cursor += layout.eyebrow.height + type.eyebrow.gap;
  }

  drawLines(ctx, layout.title.lines, {
    x: textX,
    y: cursor,
    align: alignValue,
    direction,
    size: layout.title.size,
    lineHeight: layout.title.lineHeight,
    weight: layout.title.weight,
    color: palette.ink,
  });
  cursor += layout.title.height + type.title.gap;

  // The accent line carries the gradient: a horizontal ramp across the box.
  // The ramp does NOT mirror with the direction - the reference posters keep
  // the same light-to-dark run in Arabic and in Latin.
  const gradient = ctx.createLinearGradient(x, 0, x + width, 0);
  gradient.addColorStop(0, palette.accentFrom);
  gradient.addColorStop(1, palette.accentTo);
  drawLines(ctx, layout.accent.lines, {
    x: textX,
    y: cursor,
    align: alignValue,
    direction,
    size: layout.accent.size,
    lineHeight: layout.accent.lineHeight,
    weight: layout.accent.weight,
    color: palette.accentFrom,
    gradient,
  });
  cursor += layout.accent.height + type.accent.gap;

  if (layout.support) {
    drawLines(ctx, layout.support.lines, {
      x: textX,
      y: cursor,
      align: alignValue,
      direction,
      size: layout.support.size,
      lineHeight: layout.support.lineHeight,
      weight: layout.support.weight,
      color: palette.muted,
    });
    cursor += layout.support.height + type.support.gap;
  }

  if (spec.chips.length > 0) {
    paintChips(ctx, spec.chips, {
      x: align === "center" ? x + width / 2 : direction === "rtl" ? x + width : x,
      y: cursor + type.chips.gapTop,
      maxWidth: width,
      align: align === "center" ? "center" : "start",
      direction,
      size: type.chips.size,
      palette,
    });
  }

  if (spec.statRows?.length) {
    paintStatRows(ctx, spec, palette, {
      x,
      y: cursor + (spec.chips.length ? layout.chipsHeight : 0),
      width,
      direction,
      size: type.chips.size,
      limit: layout.statRows,
    });
  }
}

/** Compact leaderboard / stat block. Optional on CardSpec so the original
 *  four templates paint byte-identically when no rows are supplied. */
function paintStatRows(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  palette: CardPalette,
  options: { x: number; y: number; width: number; direction: CardDirection; size: number; limit?: number },
) {
  const rows = spec.statRows!.slice(0, options.limit ?? 5);
  const { x, width, direction, size } = options;
  let cursor = options.y;
  const rowHeight = Math.max(34, size * 2);
  const gap = Math.max(6, size * 0.35);
  const rankW = rowHeight;
  const font = cardFontStack();

  for (const row of rows) {
    const highlighted = !!row.accent;
    ctx.save();
    ctx.fillStyle = highlighted ? palette.chipBg : "rgba(0,0,0,0.12)";
    ctx.strokeStyle = highlighted ? palette.chipBorder : palette.chipBorder;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(x, cursor, width, rowHeight, rowHeight / 2);
    else ctx.rect(x, cursor, width, rowHeight);
    ctx.fill();
    ctx.stroke();

    ctx.textBaseline = "middle";
    if (row.rank != null) {
      ctx.fillStyle = highlighted ? palette.accentFrom : palette.muted;
      ctx.font = `700 ${Math.round(size * 1.1)}px ${font}`;
      ctx.textAlign = direction === "rtl" ? "right" : "left";
      ctx.fillText(String(row.rank).padStart(2, "0"), direction === "rtl" ? x + width - 14 : x + 14, cursor + rowHeight / 2);
    }

    ctx.fillStyle = highlighted ? palette.ink : palette.muted;
    ctx.font = `600 ${Math.round(size)}px ${font}`;
    ctx.textAlign = direction === "rtl" ? "right" : "left";
    const labelX = direction === "rtl" ? x + width - rankW - 6 : x + rankW + 6;
    // Cap both texts so a long name can never run into the value column.
    ctx.fillText(row.label.length > 30 ? `${row.label.slice(0, 29)}…` : row.label, labelX, cursor + rowHeight / 2, width - rankW - Math.min(width * 0.3, 180) - 24);

    ctx.fillStyle = highlighted ? palette.accentFrom : palette.ink;
    ctx.font = `700 ${Math.round(size * 1.05)}px ${font}`;
    ctx.textAlign = direction === "rtl" ? "left" : "right";
    ctx.fillText(row.value, direction === "rtl" ? x + 12 : x + width - 12, cursor + rowHeight / 2, Math.min(width * 0.3, 180));
    ctx.restore();
    cursor += rowHeight + gap;
  }
}

interface DeviceSlot {
  kind: DeviceKind;
  width: number;
  /** Centre of the frame, in poster units. */
  cx: number;
  /** Bottom of the frame, in poster units. */
  bottom: number;
  tagAnchor: "inline-start" | "inline-end" | "center";
}

function drawDevices(
  ctx: CanvasRenderingContext2D,
  devices: CardDevice[],
  slots: DeviceSlot[],
  palette: CardPalette,
  images: Map<string, HTMLImageElement>,
  direction: CardDirection,
) {
  for (const device of devices) {
    const slot = slots.find((candidate) => candidate.kind === device.kind);
    // A frame with no screenshot would be an empty bezel - wait for the shot.
    if (!slot || !device.src) continue;
    const total = deviceHeight(device.kind, slot.width);
    const frame: DeviceFrame = {
      x: slot.cx - slot.width / 2,
      y: slot.bottom - total,
      width: slot.width,
      tagAnchor: slot.tagAnchor,
      direction,
    };
    const image = device.src ? images.get(device.src) ?? null : null;
    paintDevice(ctx, device, frame, palette, image);
  }
}

/** Mirror a horizontal position when the card reads right-to-left. */
function mirror(fraction: number, direction: CardDirection) {
  return direction === "rtl" ? 1 - fraction : fraction;
}

const SQUARE_TYPE: HeadlineType = {
  eyebrow: { size: 26, weight: 600, gap: 14 },
  title: { size: 57, weight: 700, lineHeight: 1.4, maxLines: 2, minSize: 34, gap: 6 },
  accent: { size: 106, weight: 900, lineHeight: 1.35, maxLines: 2, minSize: 58, gap: 6 },
  support: { size: 28, weight: 600, lineHeight: 1.6, maxLines: 2, minSize: 20, gap: 0 },
  chips: { size: 22, gapTop: 26 },
};

const SLIDE_TYPE: HeadlineType = {
  eyebrow: { size: 28, weight: 600, gap: 16 },
  title: { size: 66, weight: 700, lineHeight: 1.35, maxLines: 2, minSize: 40, gap: 8 },
  accent: { size: 118, weight: 900, lineHeight: 1.3, maxLines: 2, minSize: 64, gap: 10 },
  support: { size: 30, weight: 600, lineHeight: 1.6, maxLines: 3, minSize: 22, gap: 0 },
  chips: { size: 24, gapTop: 28 },
};

const STORY_TYPE: HeadlineType = {
  eyebrow: { size: 30, weight: 600, gap: 18 },
  title: { size: 64, weight: 700, lineHeight: 1.35, maxLines: 2, minSize: 40, gap: 8 },
  accent: { size: 112, weight: 900, lineHeight: 1.32, maxLines: 3, minSize: 60, gap: 10 },
  support: { size: 32, weight: 600, lineHeight: 1.6, maxLines: 3, minSize: 22, gap: 0 },
  chips: { size: 24, gapTop: 30 },
};

const LINK_TYPE: HeadlineType = {
  eyebrow: { size: 20, weight: 600, gap: 10 },
  title: { size: 40, weight: 700, lineHeight: 1.3, maxLines: 2, minSize: 26, gap: 6 },
  accent: { size: 62, weight: 900, lineHeight: 1.25, maxLines: 2, minSize: 38, gap: 8 },
  support: { size: 22, weight: 600, lineHeight: 1.5, maxLines: 2, minSize: 16, gap: 0 },
  chips: { size: 18, gapTop: 20 },
};

/** The 1080x1080 square post. */
function paintSquare(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  palette: CardPalette,
  images: Map<string, HTMLImageElement>,
) {
  const { width: w, height: h } = CARD_SIZES.square;
  const pad = { top: 56, side: 76, bottom: 60 };
  const direction = effectiveDirection(spec);

  paintBackground(ctx, palette, w, h);
  if (spec.showEcg) paintEcg(ctx, palette, w, h * 0.44, 240, 0.13);

  paintBrandLockup(ctx, {
    x: direction === "rtl" ? w - pad.side : pad.side,
    y: pad.top,
    align: "start",
    markSize: 58,
    name: spec.brand.name,
    nameSize: 30,
    direction,
    palette,
    showMark: spec.brand.showMark,
  });

  const slots: DeviceSlot[] = [
    { kind: "laptop", width: w * 0.5, cx: mirror(0.28, direction) * w, bottom: h - pad.bottom, tagAnchor: "center" },
    { kind: "tablet", width: w * 0.44, cx: mirror(0.58, direction) * w, bottom: h - pad.bottom, tagAnchor: "inline-start" },
    { kind: "phone", width: w * 0.2, cx: mirror(0.845, direction) * w, bottom: h - pad.bottom, tagAnchor: "inline-end" },
  ];
  paintClusterGlow(ctx, palette, w / 2, h - pad.bottom - 10, w * 0.48, 70);

  const headlineWidth = w - pad.side * 2;
  // With no device frames the copy owns the whole card.
  const hasDevices = spec.devices.some((device) => device.src);
  const clusterTop = hasDevices ? h - pad.bottom - deviceHeight("phone", w * 0.2) : h - pad.bottom;
  const freeTop = pad.top + 58 + 30;
  const freeBottom = clusterTop - (hasDevices ? 40 : 0);
  const layout = layoutHeadline(ctx, spec, SQUARE_TYPE, headlineWidth, freeBottom - freeTop);
  const headlineY = freeTop + Math.max(0, (freeBottom - freeTop - layout.totalHeight) / 2);

  // The devices sit behind the copy - the type is never hidden by a frame.
  drawDevices(ctx, spec.devices, slots, palette, images, direction);

  drawHeadline(ctx, spec, palette, layout.type, layout, {
    x: pad.side,
    y: headlineY,
    width: headlineWidth,
    align: "center",
    direction,
  });
}

/** The 1920x1080 landscape slide. */
function paintSlide(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  palette: CardPalette,
  images: Map<string, HTMLImageElement>,
) {
  const { width: w, height: h } = CARD_SIZES.slide;
  const pad = { top: 64, side: 96, bottom: 72 };
  const direction = effectiveDirection(spec);

  paintBackground(ctx, palette, w, h);
  // The pulse line sits in the lower band, behind the device cluster, so it
  // never cuts through the type.
  if (spec.showEcg) paintEcg(ctx, palette, w, h * 0.68, 240, 0.12);

  paintBrandLockup(ctx, {
    x: direction === "rtl" ? w - pad.side : pad.side,
    y: pad.top,
    align: "start",
    markSize: 60,
    name: spec.brand.name,
    nameSize: 31,
    direction,
    palette,
    showMark: spec.brand.showMark,
  });

  // The copy owns the inline half; the devices take the other one.
  const copyWidth = w * 0.42;
  const copyX = direction === "rtl" ? w - pad.side - copyWidth : pad.side;

  const slots: DeviceSlot[] = [
    { kind: "laptop", width: w * 0.375, cx: mirror(0.75, direction) * w, bottom: h * 0.6, tagAnchor: "center" },
    { kind: "tablet", width: w * 0.22, cx: mirror(0.6, direction) * w, bottom: h * 0.88, tagAnchor: "inline-start" },
    { kind: "phone", width: w * 0.1, cx: mirror(0.88, direction) * w, bottom: h * 0.88, tagAnchor: "inline-end" },
  ];
  paintClusterGlow(ctx, palette, mirror(0.75, direction) * w, h * 0.86, w * 0.28, 90);

  const freeTop = pad.top + 60;
  const hasDevices = spec.devices.some((device) => device.src);
  const freeBottom = hasDevices ? h * 0.66 : h - pad.bottom;
  const layout = layoutHeadline(ctx, spec, SLIDE_TYPE, copyWidth, freeBottom - freeTop);
  const headlineY = freeTop + Math.max(0, (freeBottom - freeTop - layout.totalHeight) / 2);

  drawDevices(ctx, spec.devices, slots, palette, images, direction);

  drawHeadline(ctx, spec, palette, layout.type, layout, {
    x: copyX,
    y: headlineY,
    width: copyWidth,
    align: "start",
    direction,
  });
}

/** The 1080x1920 vertical story. */
function paintStory(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  palette: CardPalette,
  images: Map<string, HTMLImageElement>,
) {
  const { width: w, height: h } = CARD_SIZES.story;
  const pad = { top: 72, side: 80, bottom: 90 };
  const direction = effectiveDirection(spec);

  paintBackground(ctx, palette, w, h);
  if (spec.showEcg) paintEcg(ctx, palette, w, h * 0.7, 300, 0.13);

  paintBrandLockup(ctx, {
    x: w / 2,
    y: pad.top,
    align: "center",
    markSize: 62,
    name: spec.brand.name,
    nameSize: 32,
    direction,
    palette,
    showMark: spec.brand.showMark,
  });

  const slots: DeviceSlot[] = [
    { kind: "laptop", width: w * 0.82, cx: w / 2, bottom: h - pad.bottom - w * 0.22, tagAnchor: "center" },
    { kind: "tablet", width: w * 0.32, cx: mirror(0.78, direction) * w, bottom: h - pad.bottom, tagAnchor: "inline-start" },
    { kind: "phone", width: w * 0.19, cx: mirror(0.22, direction) * w, bottom: h - pad.bottom, tagAnchor: "inline-end" },
  ];
  paintClusterGlow(ctx, palette, w / 2, h - pad.bottom - w * 0.2, w * 0.62, 120);

  const headlineWidth = w - pad.side * 2;
  const hasDevices = spec.devices.some((device) => device.src);
  const freeTop = pad.top + 70 + 40;
  const freeBottom = hasDevices ? h * 0.48 : h - pad.bottom;
  const layout = layoutHeadline(ctx, spec, STORY_TYPE, headlineWidth, freeBottom - freeTop);
  // The story is tall: the copy sits high, the devices take the rest.
  const headlineY = freeTop + Math.max(0, (freeBottom - freeTop - layout.totalHeight) * 0.45);

  drawDevices(ctx, spec.devices, slots, palette, images, direction);

  drawHeadline(ctx, spec, palette, layout.type, layout, {
    x: pad.side,
    y: headlineY,
    width: headlineWidth,
    align: "center",
    direction,
  });
}

/** The 1200x630 link preview. */
function paintLink(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  palette: CardPalette,
  images: Map<string, HTMLImageElement>,
) {
  const { width: w, height: h } = CARD_SIZES.link;
  const pad = { top: 56, side: 72, bottom: 56 };
  const direction = effectiveDirection(spec);

  paintBackground(ctx, palette, w, h);
  // The link card carries no device frames, so the pulse line runs under the
  // copy instead of through it.
  if (spec.showEcg) paintEcg(ctx, palette, w, h * 0.74, 220, 0.1);

  paintBrandLockup(ctx, {
    x: direction === "rtl" ? w - pad.side : pad.side,
    y: pad.top,
    align: "start",
    markSize: 44,
    name: spec.brand.name,
    nameSize: 24,
    direction,
    palette,
    showMark: spec.brand.showMark,
  });

  const copyWidth = w * 0.52;
  const copyX = direction === "rtl" ? w - pad.side - copyWidth : pad.side;

  const slots: DeviceSlot[] = [
    { kind: "laptop", width: w * 0.3, cx: mirror(0.78, direction) * w, bottom: h - pad.bottom, tagAnchor: "center" },
  ];
  paintClusterGlow(ctx, palette, mirror(0.78, direction) * w, h - pad.bottom - 10, w * 0.2, 50);

  const freeTop = pad.top + 44;
  const freeBottom = h - pad.bottom;
  const layout = layoutHeadline(ctx, spec, LINK_TYPE, copyWidth, freeBottom - freeTop);
  const headlineY = freeTop + Math.max(0, (freeBottom - freeTop - layout.totalHeight) / 2);

  drawDevices(ctx, spec.devices, slots, palette, images, direction);

  drawHeadline(ctx, spec, palette, layout.type, layout, {
    x: copyX,
    y: headlineY,
    width: copyWidth,
    align: "start",
    direction,
  });
}

/** Paint a card. The context is expected to be scaled to the card's units. */
export function paintCard(
  ctx: CanvasRenderingContext2D,
  spec: CardSpec,
  images: Map<string, HTMLImageElement>,
) {
  const palette = CARD_PALETTES[spec.palette];
  switch (spec.size) {
    case "square":
      return paintSquare(ctx, spec, palette, images);
    case "slide":
      return paintSlide(ctx, spec, palette, images);
    case "story":
      return paintStory(ctx, spec, palette, images);
    case "link":
      return paintLink(ctx, spec, palette, images);
  }
}
