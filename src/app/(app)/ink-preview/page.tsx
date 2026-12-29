"use client";

import * as React from "react";
import { InkStrokePreview } from "@/components/osler/pdf-reader/ink-layer";
import { RouteReady } from "@/components/osler/route-ready";
import type { InkMark } from "@/components/osler/pdf-reader/ink-layer";

/**
 * Ink preview — the app's own renderer, driven by synthetic pencil input.
 *
 * Why it exists: perfect-freehand is already the only stroke renderer, so when
 * a hand does not look like the reference the question is what the render path
 * does with the samples it is given - and that cannot be answered by a picture
 * of the maths or by a Playwright pointer, which has no tilt and no pen. This
 * page feeds the real component a stroke from the query string and draws the
 * SAME stroke twice: once with no tilt recorded (what the old path produced,
 * because it read none) and once with the tilt the query names. The only
 * difference between the two pictures is the code under test.
 *
 * Synthetic input is not a Pencil: real hardware reports pressure and altitude
 * per coalesced sample at its own rate, and this page interpolates a straight
 * line at a fixed rate. It is the app rendering, not a photo of an iPad.
 *
 * Query: ?pressure=0.7&tilt=0.35&tiltEnd=1.2&tool=pencil&width=900&height=320
 *   pressure  the pressure recorded for every sample (0-1)
 *   tilt      altitude at the start, radians from the page (pi/2 is upright)
 *   tiltEnd   altitude at the end, so the stroke visibly leans as it travels
 *   tool      pen | pencil | chisel | mono
 */

const MARK_COLOUR = "#111827";

function num(value: string | null, fallback: number): number {
  // A missing parameter is null, and Number(null) is 0 — finite, so the
  // fallback never fired and the plain no-query view rendered a 0x0 SVG
  // at pressure 0. Absent means default; only a present value parses.
  if (value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export default function InkPreviewPage() {
  const [query, setQuery] = React.useState<URLSearchParams | null>(null);
  React.useEffect(() => setQuery(new URLSearchParams(window.location.search)), []);

  const params = query ?? new URLSearchParams();
  const width = num(params.get("width"), 900);
  const height = num(params.get("height"), 320);
  const pressure = Math.min(1, Math.max(0, num(params.get("pressure"), 0.7)));
  const tiltStart = num(params.get("tilt"), 0.35);
  const tiltEnd = num(params.get("tiltEnd"), 1.2);
  const tool = (params.get("tool") ?? "pencil") as InkMark["tool"];

  // One stroke, sampled along a sine so a lean has somewhere to show.
  const stroke = React.useMemo(() => {
    const samples = 160;
    const points: number[] = [];
    const pressures: number[] = [];
    const speeds: number[] = [];
    const tilts: number[] = [];
    const azimuths: number[] = [];
    for (let i = 0; i < samples; i += 1) {
      const t = i / (samples - 1);
      const x = 0.08 + t * 0.84;
      const y = 0.5 + Math.sin(t * Math.PI * 2) * 0.18;
      points.push(x, y);
      pressures.push(pressure);
      speeds.push(0);
      tilts.push(tiltStart + (tiltEnd - tiltStart) * t);
      azimuths.push(0);
    }
    return { points, pressures, speeds, tilts, azimuths };
  }, [pressure, tiltStart, tiltEnd]);

  const withTilt: InkMark = {
    id: "preview-tilt",
    page: 1,
    points: stroke.points,
    pressures: stroke.pressures,
    speeds: stroke.speeds,
    tilts: stroke.tilts,
    azimuths: stroke.azimuths,
    colour: MARK_COLOUR,
    width: 0.006,
    opacity: 1,
    tool,
    tapered: true,
    // A flat nib only exists on a mark that recorded one: without this the
    // preview drew the chisel through the round-pen path, so it could never
    // show the chisel at all.
    nib: tool === "chisel" || tool === "marker" ? Math.PI / 4 : undefined,
  };
  // The old path read no tilt, so the same stroke with none recorded is what it
  // drew. Same points, same pressures, same width: only the tilt differs.
  const withoutTilt: InkMark = { ...withTilt, id: "preview-flat", tilts: [], azimuths: [] };

  const panel = (label: string, note: string, mark: InkMark) => (
    <figure className="space-y-2">
      <figcaption className="text-sm font-medium">{label}</figcaption>
      <div className="rounded-lg border border-border bg-card p-2">
        <InkStrokePreview marks={[mark]} width={width} height={height} />
      </div>
      <p className="text-xs text-muted-foreground">{note}</p>
    </figure>
  );

  return (
    // Shell scroll root (see mcp-authorize/page.tsx): without .osler-page
    // the title slides under the floating phone header and the panels
    // cannot scroll. The content column keeps its own width/padding.
    <div className="osler-page osler-page--fade-top osler-page--fade-bottom flex-1 min-h-0 w-full">
      <div className="mx-auto max-w-5xl space-y-5 p-6">
      <RouteReady />
      <header className="space-y-2">
        <h1 className="text-lg font-semibold">Ink preview</h1>
        <p className="text-sm text-muted-foreground">
          The app&apos;s own ink layer, driven by synthetic pencil input: tool <b>{tool}</b>, pressure{" "}
          <b>{pressure}</b>, altitude <b>{tiltStart}</b> to <b>{tiltEnd}</b> radians. Both pictures are the same
          stroke; only the tilt data differs. This is the component rendering, not a photograph of a device — and
          synthetic input cannot reproduce a real Pencil&apos;s sample rate, so the live feel is still his to judge.
        </p>
      </header>
      {panel("With tilt (current)", "The lean widens the stroke as it travels.", withTilt)}
      {panel("Without tilt (what the old path drew)", "Same samples and pressures, no altitude recorded.", withoutTilt)}
      </div>
    </div>
  );
}
