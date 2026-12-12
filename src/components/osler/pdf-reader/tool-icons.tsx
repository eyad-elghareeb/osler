"use client";

/**
 * The artwork for one tool in the mark-up bar.
 *
 * Each tool is a rendered image, trimmed to its own edges, in
 * public/assets/osler/tools. Every slot in the bar is a fixed square box, so
 * swapping the set — a new render batch, a redraw, anything — replaces these
 * files and the table below and nothing else. The bar's geometry never depends
 * on what is drawn here.
 *
 * Two ways to draw the same artwork:
 *
 *  - `tray` is the tool standing in the bar. It is drawn at its full length,
 *    anchored by its tip, and the bar's own edge cuts its foot off, so a row of
 *    tools reads as held in a tray rather than as seven small icons.
 *  - otherwise the tool is drawn complete and centred in a square, which is
 *    what the armed copy that rises out of the bar uses.
 *
 * The renders are exported tall (168px, three times the largest CSS length the
 * bar uses) so the artwork still looks sharp on a retina screen.
 */

export type ToolName =
  | "pen"
  | "chisel"
  | "mono"
  | "marker"
  | "eraser"
  | "lasso"
  | "ruler"
  | "pencil";

const ART: Record<ToolName, { src: string; w: number; h: number }> = {
  pen: { src: "/assets/osler/tools/pen.png", w: 63, h: 168 },
  chisel: { src: "/assets/osler/tools/chisel.png", w: 68, h: 168 },
  mono: { src: "/assets/osler/tools/mono.png", w: 52, h: 168 },
  marker: { src: "/assets/osler/tools/marker.png", w: 79, h: 168 },
  eraser: { src: "/assets/osler/tools/eraser.png", w: 98, h: 168 },
  lasso: { src: "/assets/osler/tools/lasso.png", w: 107, h: 168 },
  ruler: { src: "/assets/osler/tools/ruler.png", w: 159, h: 168 },
  pencil: { src: "/assets/osler/tools/pencil.png", w: 47, h: 168 },
};

/** How long a tool is drawn, in CSS pixels. Longer than the bar is tall: the
 *  bar crops it, which is what makes the row read as a tray of tools. */
export const TRAY_LENGTH = 60;
/** How long the armed tool is drawn where it stands out of the bar. */
export const RISEN_LENGTH = 76;

export function ToolArt({
  name,
  size = 26,
  tray = false,
}: {
  name: ToolName;
  size?: number;
  tray?: boolean;
}) {
  const art = ART[name];
  if (tray) {
    return (
      <span
        className="osler-tool-slot"
        aria-hidden
        style={{ width: size, height: size, position: "relative", overflow: "visible" }}
      >
        {/* img-eager-ok: the tool bar paints with the document, not on scroll */}
        <img
          src={art.src}
          alt=""
          width={art.w}
          height={art.h}
          draggable={false}
          decoding="async"
          style={{
            position: "absolute",
            top: 0,
            left: "50%",
            transform: "translateX(-50%)",
            height: TRAY_LENGTH,
            width: "auto",
            maxWidth: size + 12,
            objectFit: "contain",
            display: "block",
          }}
        />
      </span>
    );
  }
  return (
    <span className="osler-tool-slot" aria-hidden style={{ width: size, height: size }}>
      {/* img-eager-ok: the tool bar paints with the document, not on scroll */}
      <img
        src={art.src}
        alt=""
        width={art.w}
        height={art.h}
        draggable={false}
        decoding="async"
        style={{
          height: size,
          width: "auto",
          maxWidth: size,
          objectFit: "contain",
          display: "block",
        }}
      />
    </span>
  );
}
