import { CARD_BRAND_MARK, DEVICE_METRICS, ECG_PATH, type CardPalette } from "./tokens";
import { drawLines, measureWidth, setFont } from "./text";
import type { CardChip, CardDevice, CardDirection, DeviceKind } from "./types";

/** Trace a rounded rectangle path. */
export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** Paint a radial glow as an ellipse (the CSS posters use ellipse gradients). */
function radialEllipse(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: string,
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** The poster background: flat base, diagonal gradient, two soft glows. */
export function paintBackground(ctx: CanvasRenderingContext2D, palette: CardPalette, w: number, h: number) {
  ctx.fillStyle = palette.base;
  ctx.fillRect(0, 0, w, h);

  const gradient = ctx.createLinearGradient(0, 0, w * 0.4, h);
  palette.gradient.forEach((stop) => gradient.addColorStop(stop.at, stop.color));
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, w, h);

  for (const glow of palette.glows) {
    radialEllipse(ctx, glow.x * w, glow.y * h, glow.rx * w, glow.ry * h, glow.color);
  }
}

/** The ECG trace behind the headline. */
export function paintEcg(
  ctx: CanvasRenderingContext2D,
  palette: CardPalette,
  w: number,
  bandTop: number,
  bandHeight: number,
  opacity: number,
) {
  const sx = w / 1200;
  const sy = bandHeight / 240;
  ctx.save();
  ctx.strokeStyle = palette.ecg;
  ctx.globalAlpha = opacity;
  ctx.lineWidth = Math.max(2, 3 * sx);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.beginPath();
  ECG_PATH.forEach(([px, py], i) => {
    const x = px * sx;
    const y = bandTop + py * sy;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.restore();
}

/** The app icon, redrawn: navy rounded square, faint cross, azure pulse. */
export function paintBrandMark(ctx: CanvasRenderingContext2D, x: number, y: number, size: number) {
  const s = size / 100;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);

  const bg = ctx.createLinearGradient(0, 0, 100, 100);
  bg.addColorStop(0, CARD_BRAND_MARK.from);
  bg.addColorStop(1, CARD_BRAND_MARK.to);
  roundRect(ctx, 0, 0, 100, 100, 22);
  ctx.fillStyle = bg;
  ctx.fill();

  ctx.fillStyle = CARD_BRAND_MARK.cross;
  ctx.globalAlpha = 0.18;
  roundRect(ctx, 44.1, 28.5, 11.7, 43, 2.7);
  ctx.fill();
  roundRect(ctx, 28.5, 44.1, 43, 11.7, 2.7);
  ctx.fill();
  ctx.globalAlpha = 1;

  const pulse = ctx.createLinearGradient(0, 0, 100, 100);
  pulse.addColorStop(0, CARD_BRAND_MARK.pulseFrom);
  pulse.addColorStop(1, CARD_BRAND_MARK.pulseTo);
  ctx.strokeStyle = pulse;
  ctx.lineWidth = 4.7;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(18.75, 50);
  ctx.lineTo(32.42, 50);
  ctx.lineTo(40.23, 34.37);
  ctx.lineTo(48.05, 65.63);
  ctx.lineTo(55.86, 42.19);
  ctx.lineTo(63.67, 50);
  ctx.lineTo(81.25, 50);
  ctx.stroke();
  ctx.restore();
}

/**
 * The brand lockup: the mark plus the product name.
 *
 * The lockup reads in the card's direction, so in an RTL card the mark sits
 * on the right and the name runs to its left - the same order the reference
 * posters use.
 */
export function paintBrandLockup(
  ctx: CanvasRenderingContext2D,
  options: {
    /** Anchor: the inline-start edge, or the centre when `align` is "center". */
    x: number;
    y: number;
    align: "start" | "center";
    markSize: number;
    name: string;
    nameSize: number;
    direction: CardDirection;
    palette: CardPalette;
    showMark: boolean;
  },
) {
  const { x, y, align, markSize, name, nameSize, direction, palette, showMark } = options;
  const gap = markSize * 0.28;
  const nameWidth = measureWidth(ctx, name, { weight: 800, size: nameSize, lineHeight: 1 });
  const total = (showMark ? markSize + gap : 0) + nameWidth;

  const start = align === "center" ? x - total / 2 : direction === "rtl" ? x - total : x;
  const markX = direction === "rtl" ? start + total - (showMark ? markSize : 0) : start;
  const textX = direction === "rtl" ? markX - gap : markX + (showMark ? markSize + gap : 0);

  if (showMark) paintBrandMark(ctx, markX, y, markSize);

  drawLines(ctx, [name], {
    x: textX,
    y: y + (markSize - nameSize * 1.2) / 2,
    align: "start",
    direction,
    size: nameSize,
    lineHeight: 1.2,
    weight: 800,
    color: palette.ink,
  });
}

/**
 * The pill row under the headline. Pills wrap inside `maxWidth` and the block
 * is aligned on the inline start of the card.
 */
export function paintChips(
  ctx: CanvasRenderingContext2D,
  chips: CardChip[],
  options: {
    x: number;
    y: number;
    maxWidth: number;
    align: "start" | "center";
    direction: CardDirection;
    size: number;
    palette: CardPalette;
  },
) {
  const { x, y, maxWidth, align, direction, size, palette } = options;
  if (chips.length === 0) return 0;

  const padX = size * 1.1;
  const padY = size * 0.5;
  const gap = size * 0.64;
  const radius = size * 1.4;

  ctx.save();
  setFont(ctx, { weight: 700, size, lineHeight: 1 });
  const widths = chips.map((chip) => ctx.measureText(chip.label).width + padX * 2);

  const rows: Array<{ chip: CardChip; width: number }[]> = [];
  let row: Array<{ chip: CardChip; width: number }> = [];
  let rowWidth = 0;
  for (let i = 0; i < chips.length; i++) {
    const width = widths[i];
    if (row.length > 0 && rowWidth + gap + width > maxWidth) {
      rows.push(row);
      row = [];
      rowWidth = 0;
    }
    row.push({ chip: chips[i], width });
    rowWidth += (row.length > 1 ? gap : 0) + width;
  }
  if (row.length > 0) rows.push(row);

  let cursorY = y;
  for (const line of rows) {
    const total = line.reduce((sum, item) => sum + item.width, 0) + gap * (line.length - 1);
    // The row's left edge. In a right-to-left card the FIRST pill sits at
    // the row's right edge, so the row itself is anchored by its end.
    const rowLeft =
      align === "center" ? x - total / 2 : direction === "rtl" ? x - total : x;
    let offset = 0;
    for (const item of line) {
      const pillX = direction === "rtl" ? rowLeft + total - offset - item.width : rowLeft + offset;
      roundRect(ctx, pillX, cursorY, item.width, size + padY * 2, radius);
      ctx.fillStyle = palette.chipBg;
      ctx.fill();
      ctx.strokeStyle = palette.chipBorder;
      ctx.lineWidth = Math.max(1, size * 0.05);
      ctx.stroke();

      drawLines(ctx, [item.chip.label], {
        x: direction === "rtl" ? pillX + item.width - padX : pillX + padX,
        y: cursorY + padY * 0.82,
        align: "start",
        direction,
        size,
        lineHeight: 1,
        weight: 700,
        color: item.chip.accent ?? palette.chipInk,
      });
      offset += item.width + gap;
    }
    cursorY += size + padY * 2 + gap * 0.5;
  }
  ctx.restore();
  return cursorY - y;
}

/** Draw an image with "cover" behaviour inside a box. */
function drawCover(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number,
) {
  const sw = image.naturalWidth;
  const sh = image.naturalHeight;
  if (!sw || !sh) return;
  const scale = Math.max(boxW / sw, boxH / sh);
  const dw = sw * scale;
  const dh = sh * scale;
  ctx.drawImage(image, boxX + (boxW - dw) / 2, boxY + (boxH - dh) / 2, dw, dh);
}

/** The full height a device frame occupies, base bar included. */
export function deviceHeight(kind: DeviceKind, width: number) {
  const metrics = DEVICE_METRICS[kind];
  const base = kind === "laptop" ? width * 0.037 : 0;
  return width * (metrics.bezel * 2 + metrics.aspect) + base;
}

export interface DeviceFrame {
  x: number;
  y: number;
  /** Outer width of the frame (bezel included). */
  width: number;
  /** Where the floating tag sits, in the card's own direction. */
  tagAnchor?: "inline-start" | "inline-end" | "center";
  direction?: CardDirection;
}

/**
 * A device frame: bezel, screen with the screenshot inside it, and the
 * floating glass tag above.
 */
export function paintDevice(
  ctx: CanvasRenderingContext2D,
  device: CardDevice,
  frame: DeviceFrame,
  palette: CardPalette,
  image: HTMLImageElement | null,
) {
  const metrics = DEVICE_METRICS[device.kind];
  const w = frame.width;
  const bezel = w * metrics.bezel;
  const screenW = w - bezel * 2;
  const screenH = screenW * metrics.aspect;
  const bodyH = bezel * 2 + screenH;

  ctx.save();
  ctx.shadowColor = palette.shadow;
  ctx.shadowBlur = w * 0.16;
  ctx.shadowOffsetY = w * 0.07;

  const bezelGradient = ctx.createLinearGradient(frame.x, frame.y, frame.x + w, frame.y + bodyH);
  bezelGradient.addColorStop(0, palette.bezel[0]);
  bezelGradient.addColorStop(0.55, palette.bezel[1]);
  bezelGradient.addColorStop(1, palette.bezel[2]);

  roundRect(ctx, frame.x, frame.y, w, bodyH, w * metrics.radius);
  ctx.fillStyle = bezelGradient;
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeStyle = palette.bezelBorder;
  ctx.lineWidth = Math.max(1, w * 0.006);
  ctx.stroke();

  // The screen: the screenshot, clipped to the rounded screen shape.
  const screenX = frame.x + bezel;
  const screenY = frame.y + bezel;
  ctx.save();
  roundRect(ctx, screenX, screenY, screenW, screenH, w * metrics.screenRadius);
  ctx.clip();
  ctx.fillStyle = palette.screen;
  ctx.fillRect(screenX, screenY, screenW, screenH);
  if (image) drawCover(ctx, image, screenX, screenY, screenW, screenH);
  ctx.restore();

  if (device.kind === "laptop") {
    // The base: a slightly wider bar under the screen.
    const baseH = w * 0.037;
    const baseW = w * 1.045;
    const baseX = frame.x - (baseW - w) / 2;
    const baseY = frame.y + bodyH;
    const baseGradient = ctx.createLinearGradient(0, baseY, 0, baseY + baseH);
    baseGradient.addColorStop(0, "rgba(203,213,225,0.45)");
    baseGradient.addColorStop(0.35, palette.bezel[1]);
    baseGradient.addColorStop(1, palette.bezel[2]);
    roundRect(ctx, baseX, baseY, baseW, baseH, baseH * 0.8);
    ctx.fillStyle = baseGradient;
    ctx.fill();
  }

  if (device.kind === "phone") {
    // The camera island.
    const notchW = screenW * 0.36;
    const notchH = Math.max(4, screenH * 0.016);
    roundRect(ctx, screenX + (screenW - notchW) / 2, screenY + screenH * 0.012, notchW, notchH, notchH / 2);
    ctx.fillStyle = "rgba(15,23,42,0.9)";
    ctx.fill();
  }

  ctx.restore();

  if (device.tag) {
    const tagSize = w * 0.062;
    const tagPadX = tagSize * 0.9;
    const tagPadY = tagSize * 0.42;
    setFont(ctx, { weight: 700, size: tagSize, lineHeight: 1 });
    const tagW = ctx.measureText(device.tag).width + tagPadX * 2;
    const tagH = tagSize + tagPadY * 2;
    const anchor = frame.tagAnchor ?? "center";
    const rtl = frame.direction === "rtl";
    const tagX =
      anchor === "center"
        ? frame.x + w / 2 - tagW / 2
        : anchor === "inline-start"
          ? rtl
            ? frame.x + w - tagW
            : frame.x
          : rtl
            ? frame.x
            : frame.x + w - tagW;
    const tagY = frame.y - tagH * 0.72;

    ctx.save();
    ctx.shadowColor = palette.shadow;
    ctx.shadowBlur = tagSize * 1.4;
    ctx.shadowOffsetY = tagSize * 0.5;
    roundRect(ctx, tagX, tagY, tagW, tagH, tagH / 2);
    ctx.fillStyle = palette.tagBg;
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeStyle = palette.tagBorder;
    ctx.lineWidth = Math.max(1, tagSize * 0.06);
    ctx.stroke();
    drawLines(ctx, [device.tag], {
      x: tagX + tagW / 2,
      y: tagY + tagPadY * 0.8,
      align: "center",
      direction: frame.direction ?? "ltr",
      size: tagSize,
      lineHeight: 1,
      weight: 700,
      color: palette.tagInk,
    });
    ctx.restore();
  }
}

/** The soft blue glow that sits under the device cluster. */
export function paintClusterGlow(
  ctx: CanvasRenderingContext2D,
  palette: CardPalette,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
) {
  radialEllipse(ctx, cx, cy, rx, ry, palette.clusterGlow);
}
