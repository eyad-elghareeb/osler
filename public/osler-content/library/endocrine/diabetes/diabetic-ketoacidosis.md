---
id: art-dka
title: Diabetic Ketoacidosis — Recognition and Management
specialty: Endocrinology
system: Diabetes
readTimeMin: 9
tags:
  - dka
  - diabetes
  - acid-base
  - emergency
---

# Diabetic Ketoacidosis (DKA)

**Diabetic ketoacidosis** is a life-threatening complication of insulin deficiency in which hyperglycaemia, ketonaemia and metabolic acidosis develop together. It is most common in type 1 diabetes but also occurs in type 2 diabetes under severe stress, and — importantly — with near-normal glucose in patients taking SGLT2 inhibitors.

> [!exam-alert] The triad
> Glucose > 250 mg/dL (or known diabetes) **+** ketones ≥ 3 mmol/L **+** pH < 7.3 or bicarbonate < 15 mmol/L. In euglycaemic DKA the glucose criterion is the one that misleads; ketones and pH make the diagnosis.

## Pathophysiology

Absolute or relative insulin deficiency, with counter-regulatory hormone excess (glucagon, catecholamines, cortisol), drives:

1. **Hyperglycaemia** — unrestrained hepatic glucose output and impaired peripheral uptake.
2. **Ketogenesis** — lipolysis floods the liver with free fatty acids, converted to ketone bodies (β-hydroxybutyrate, acetoacetate).
3. **Acidosis** — ketone bodies are strong acids; bicarbonate is consumed buffering them, producing a **high anion gap metabolic acidosis**.
4. **Volume and potassium depletion** — osmotic diuresis wastes water, sodium and potassium, even though the serum potassium often reads normal or high.

## Severity grading

| Severity | pH | Bicarbonate | Mental state |
| --- | --- | --- | --- |
| Mild | 7.25–7.30 | 15–18 mmol/L | Alert |
| Moderate | 7.00–7.24 | 10 to < 15 mmol/L | Alert or drowsy |
| Severe | < 7.00 | < 10 mmol/L | Stupor or coma |

```mermaid
graph TD
    A[Suspected DKA] --> B{Glucose, ketones, venous gas}
    B -->|Ketones >= 3 and pH < 7.3| C[DKA confirmed]
    C --> D[Fluids + fixed-rate insulin]
    D --> E[Hourly glucose, ketones, K+]
    E --> F{Ketones < 0.6 and pH > 7.3?}
    F -->|No| D
    F -->|Yes| G[Switch to subcutaneous insulin with overlap]
```

## Management

### Fluids first

Isotonic crystalloid restores perfusion and alone lowers glucose and ketones. A typical adult start is 1 L of 0.9% saline over the first hour, then guided by haemodynamics, sodium and urine output. In children, fluids are deliberately slower — cerebral oedema is the feared complication.

### Fixed-rate insulin

Intravenous insulin at **0.1 units/kg/hour** suppresses ketogenesis. Continue long-acting basal insulin throughout. When glucose falls below about 250 mg/dL, add 10% dextrose so the insulin infusion can continue until ketosis — not just hyperglycaemia — has cleared.

> [!warning] Potassium is the trap
> Total-body potassium is depleted even when the serum level is high-normal. Insulin and acidosis correction drive potassium into cells and the level can crash. Withhold replacement above 5.5 mmol/L, replace between 3.3–5.5, and **hold insulin below 3.3** until potassium is replaced.

### Find the precipitant

Infection, missed insulin, new-onset diabetes, myocardial infarction and SGLT2 inhibitors account for most episodes. Treating DKA without treating its trigger invites relapse.

> [!clinical-pearl] Check the compensation
> Winter's formula (expected PaCO₂ = 1.5 × HCO₃⁻ + 8 ± 2) tells you whether ventilation is keeping up. A PaCO₂ above the predicted range means a second, respiratory acidosis — fatigue or depressed consciousness — and should escalate care.

## Resolution

DKA is resolved when **ketones < 0.6 mmol/L, pH > 7.3 and bicarbonate > 18 mmol/L**, and the patient is eating and drinking. Convert to subcutaneous insulin with an overlap so there is no insulin-free gap.
