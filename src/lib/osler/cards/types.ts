/**
 * The social card engine's vocabulary.
 *
 * A card is a spec: a size, a direction, a palette, some copy, some chips
 * and the screenshots that go into the device frames. The painters turn that
 * into pixels; the studio edits that.
 */

export type CardSizeId = "square" | "slide" | "story" | "link";

export type CardDirection = "rtl" | "ltr";

export type CardPaletteId = "brand" | "midnight" | "light";

export type DeviceKind = "phone" | "tablet" | "laptop";

/** One pill under the headline. `accent` overrides the palette's chip ink. */
export interface CardChip {
  id: string;
  label: string;
  accent?: string;
}

/** A ranked stat line (leaderboard / podium / progress) painted under the
 *  headline. Optional so the four original templates render unchanged. */
export interface CardStatRow {
  rank?: number;
  label: string;
  value: string;
  /** Highlights the first row (winner / primary metric). */
  accent?: boolean;
}

/** A screenshot shown inside a device frame. */
export interface CardDevice {
  kind: DeviceKind;
  /** URL (app-relative or absolute) or a data URL for an uploaded file. */
  src: string;
  /** Floating glass tag above the frame. */
  tag?: string;
}

export interface CardSpec {
  size: CardSizeId;
  direction: CardDirection;
  /** "auto" reads the direction off the copy; the other two pin it. */
  directionMode?: "auto" | "rtl" | "ltr";
  palette: CardPaletteId;
  brand: {
    name: string;
    showMark: boolean;
  };
  headline: {
    /** Small line above the title. */
    eyebrow?: string;
    /** Solid first line. */
    title: string;
    /** Gradient second line - the hero of the card. */
    accent: string;
    /** Muted line under the headline. */
    support?: string;
  };
  chips: CardChip[];
  devices: CardDevice[];
  showEcg: boolean;
  statRows?: CardStatRow[];
}

/** A saved card draft (admin-local, never synced). */
export interface CardDraft {
  id: string;
  name: string;
  spec: CardSpec;
  updatedAt: number;
}

/** One entry of the press-kit capture library. */
export interface CaptureEntry {
  id: string;
  /** Human label - the surface name, e.g. "dashboard". */
  label: string;
  /** Which frame the capture fits: a phone capture or a desktop capture. */
  form: "phone" | "desktop";
  theme: "dark" | "light";
  src: string;
}

export interface CaptureLibrary {
  entries: CaptureEntry[];
}
