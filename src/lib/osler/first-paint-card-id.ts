/**
 * The id of the pre-hydration first-run card node.
 *
 * Its own module, and deliberately dependency-free: the card's builder
 * (`first-paint-card.ts`) imports `react-dom/server` to render the mark at build
 * time, so anything a client component imports must not touch that file. The
 * login page removes the node by this id; the layout creates it.
 */
export const FIRST_PAINT_CARD_ID = "osler-first-paint-card";
