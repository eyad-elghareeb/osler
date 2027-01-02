"use client";

/**
 * The reference data printed inside the fx-991ES PLUS sliding cover,
 * recreated as native Osler UI in Osler's own layout for the full
 * calculator page (never the floating widget).
 *
 * Provenance: the factual lists below (40 scientific constants,
 * 40 unit conversions, and the reset / contrast / mode key
 * sequences) are the reference data printed inside the cover.
 * Eyad supplied a retailer photo of the cover on 2026-12-31; that
 * photo and Casio's cover artwork/layout are NOT bundled, hotlinked
 * or reproduced here — only the facts, cross-checked against the
 * fx-991ES PLUS user manual. No Casio logo or trademark artwork.
 * Symbol/name tables are reference data and stay dir="ltr" in both
 * UI languages; all chrome text goes through t().
 */

import * as React from "react";
import { X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import {
  useCalculatorCopy, type CalculatorCopyKey,
} from "@plugins/calculator/src/strings";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";

/** [main symbol, subscript] — subscript "" when the symbol has none. */
const CONSTANTS: ReadonlyArray<readonly [string, string, string]> = [
  ["m", "p", "proton mass"],
  ["m", "n", "neutron mass"],
  ["m", "e", "electron mass"],
  ["m", "μ", "muon mass"],
  ["a", "0", "Bohr radius"],
  ["h", "", "Planck constant"],
  ["μ", "N", "nuclear magneton"],
  ["μ", "B", "Bohr magneton"],
  ["ħ", "", "Planck constant, rationalized"],
  ["α", "", "fine-structure constant"],
  ["r", "e", "classical electron radius"],
  ["λ", "c", "Compton wavelength"],
  ["γ", "p", "proton gyromagnetic ratio"],
  ["λ", "cp", "proton Compton wavelength"],
  ["λ", "cn", "neutron Compton wavelength"],
  ["R", "∞", "Rydberg constant"],
  ["u", "", "atomic mass constant"],
  ["μ", "p", "proton magnetic moment"],
  ["μ", "e", "electron magnetic moment"],
  ["μ", "n", "neutron magnetic moment"],
  ["μ", "μ", "muon magnetic moment"],
  ["F", "", "Faraday constant"],
  ["e", "", "elementary charge"],
  ["N", "A", "Avogadro constant"],
  ["k", "", "Boltzmann constant"],
  ["V", "m", "molar volume of ideal gas"],
  ["R", "", "molar gas constant"],
  ["c", "0", "speed of light in vacuum"],
  ["c", "1", "first radiation constant"],
  ["c", "2", "second radiation constant"],
  ["σ", "", "Stefan-Boltzmann constant"],
  ["ε", "0", "electric constant"],
  ["μ", "0", "magnetic constant"],
  ["φ", "0", "magnetic flux quantum"],
  ["g", "", "standard acceleration of gravity"],
  ["G", "0", "conductance quantum"],
  ["Z", "0", "characteristic impedance of vacuum"],
  ["t", "", "Celsius temperature"],
  ["G", "", "Newtonian constant of gravitation"],
  ["atm", "", "standard atmosphere"],
];

const CONVERSIONS: ReadonlyArray<string> = [
  "in → cm", "cm → in", "ft → m", "m → ft",
  "yd → m", "m → yd", "mile → km", "km → mile",
  "n mile → m", "m → n mile", "acre → m²", "m² → acre",
  "gal(US) → ℓ", "ℓ → gal(US)", "gal(UK) → ℓ", "ℓ → gal(UK)",
  "pc → km", "km → pc", "km/h → m/s", "m/s → km/h",
  "oz → g", "g → oz", "lb → kg", "kg → lb",
  "atm → Pa", "Pa → atm", "mmHg → Pa", "Pa → mmHg",
  "hp → kW", "kW → hp", "kgf/cm² → Pa", "Pa → kgf/cm²",
  "kgf·m → J", "J → kgf·m", "lbf/in² → kPa", "kPa → lbf/in²",
  "°F → °C", "°C → °F", "J → cal", "cal → J",
];

/**
 * Key sequences from the cover, each verified against the manual:
 * CLR menu is SHIFT+9 (3 = All, then = for Yes); CONT is item 8 on
 * the second SETUP screen (SHIFT+MODE, then ▼); angle unit is
 * SETUP 3/4/5; MODE opens the mode menu; S⇔D toggles the result
 * between fraction and decimal form.
 */
const QUICK_KEYS: ReadonlyArray<readonly [CalculatorCopyKey, string]> = [
  ["sciCalc.coverReset", "SHIFT 9 (CLR) 3 (All) = (Yes)"],
  ["sciCalc.coverContrast", "SHIFT MODE (SETUP) ▼ 8 (◄CONT►) ◄ ►"],
  ["sciCalc.coverMode", "MODE 1 COMP · 2 CMPLX · 3 STAT · 4 BASE-N · 5 EQN · 6 MATRIX · 7 TABLE · 8 VECTOR"],
  ["sciCalc.coverAngle", "SHIFT MODE (SETUP) 3 Deg · 4 Rad · 5 Gra"],
  ["sciCalc.coverFraction", "S⇔D"],
  ["sciCalc.coverQr", "MODE 0"],
];

function twoDigit(index: number): string {
  return String(index + 1).padStart(2, "0");
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
      {children}
    </h3>
  );
}

export function CalculatorCoverReference({
  onClose,
  className,
}: {
  onClose: () => void;
  className?: string;
}) {
  const t = useCalculatorCopy();
  const { t: hostT } = useI18n();
  const closeRef = React.useRef<HTMLButtonElement>(null);

  // Opening the reference moves keyboard focus into it (so it can be
  // scrolled and dismissed with Escape); the page hands focus back to
  // the calculator body on close.
  React.useEffect(() => {
    closeRef.current?.focus();
  }, []);

  return (
    <aside
      aria-label={t("sciCalc.coverTitle")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      className={cn(
        "flex min-h-0 flex-col overflow-hidden rounded-3xl border border-border bg-popover text-popover-foreground shadow-e2",
        className,
      )}
    >
      <div className="flex items-start gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-bold tracking-tight">
            {t("sciCalc.coverTitle")}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {t("sciCalc.coverIntro")}
          </p>
        </div>
        <button
          ref={closeRef}
          type="button"
          aria-label={hostT("common.close")}
          title={hostT("common.close")}
          onClick={() => {
            haptic("light");
            onClose();
          }}
          className="osler-touch-halo flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-background/60 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
        <section className="space-y-2">
          <SectionHeading>{t("sciCalc.coverQuickKeys")}</SectionHeading>
          <ul className="space-y-1.5">
            {QUICK_KEYS.map(([labelKey, sequence]) => (
              <li
                key={labelKey}
                className="rounded-xl bg-muted/60 px-3 py-2"
              >
                <span className="block text-xs font-medium">
                  {t(labelKey)}
                </span>
                <span
                  dir="ltr"
                  className="mt-0.5 block text-start font-[var(--font-code)] text-xs text-muted-foreground"
                >
                  {sequence}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="mt-5 space-y-2">
          <SectionHeading>{t("sciCalc.coverConstants")}</SectionHeading>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("sciCalc.coverConstantsHow")}
          </p>
          <ol
            dir="ltr"
            className="grid grid-cols-1 gap-x-4 gap-y-1 min-[480px]:grid-cols-2"
          >
            {CONSTANTS.map(([symbol, sub, name], i) => (
              <li
                key={twoDigit(i)}
                className="flex items-baseline gap-2 text-xs leading-relaxed"
              >
                <span className="w-6 shrink-0 font-[var(--font-code)] text-muted-foreground">
                  {twoDigit(i)}
                </span>
                <span className="w-10 shrink-0 font-semibold">
                  {symbol}
                  {sub ? <sub className="text-[0.7em]">{sub}</sub> : null}
                </span>
                <span className="min-w-0 text-muted-foreground">{name}</span>
              </li>
            ))}
          </ol>
        </section>

        <section className="mt-5 space-y-2">
          <SectionHeading>{t("sciCalc.coverConversions")}</SectionHeading>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("sciCalc.coverConversionsHow")}
          </p>
          <ol
            dir="ltr"
            className="grid grid-cols-2 gap-x-4 gap-y-1"
          >
            {CONVERSIONS.map((conversion, i) => (
              <li
                key={twoDigit(i)}
                className="flex items-baseline gap-2 text-xs leading-relaxed"
              >
                <span className="w-6 shrink-0 font-[var(--font-code)] text-muted-foreground">
                  {twoDigit(i)}
                </span>
                <span className="min-w-0 font-medium">{conversion}</span>
              </li>
            ))}
          </ol>
        </section>

        <p className="mt-5 border-t border-border pt-3 text-[11px] leading-relaxed text-muted-foreground">
          {t("sciCalc.coverNote")}
        </p>
      </div>
    </aside>
  );
}
