"use client";

/**
 * List sections — SectionList and SectionItem, split out of ui-primitives.tsx
 * (verbatim, no behaviour change).
 *
 * `ui-primitives.tsx` re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import { m as Motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { fadeUp, staggerContainer } from "@/lib/osler/motion";

/* ─── SectionList ─────────────────────────────────────────────────────
 * Stagger-animated list wrapper. Renders `<Motion.div variants={staggerContainer}
 * initial="hidden" animate="visible">` and lets children opt in via
 * `variants={fadeUp}`. Use for grids of cards, recent-session lists, etc.
 * — replaces the hand-rolled `osler-fade-in` + `animationDelay` pattern.
 */

interface SectionListProps {
  children: React.ReactNode;
  className?: string;
}

export function SectionList({ children, className }: SectionListProps) {
  return (
    <Motion.div
      variants={staggerContainer}
      initial="hidden"
      animate="visible"
      className={className}
    >
      {children}
    </Motion.div>
  );
}

/* ─── SectionItem ─────────────────────────────────────────────────────
 * Pair with `<SectionList>` — renders a `<Motion.div variants={fadeUp}>`
 * that fades + lifts into place as part of a staggered list.
 */

interface SectionItemProps {
  children: React.ReactNode;
  className?: string;
}

export function SectionItem({ children, className }: SectionItemProps) {
  return (
    <Motion.div variants={fadeUp} className={className}>
      {children}
    </Motion.div>
  );
}
