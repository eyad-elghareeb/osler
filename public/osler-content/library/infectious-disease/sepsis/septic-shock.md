---
id: art-septic-shock
title: Septic Shock — The First Hour
specialty: Infectious Disease
system: Sepsis
readTimeMin: 8
tags:
  - sepsis
  - shock
  - vasopressors
  - emergency
---

# Septic Shock — The First Hour

**Sepsis** is life-threatening organ dysfunction caused by a dysregulated host response to infection. **Septic shock** is its most severe form: vasopressor requirement to maintain a mean arterial pressure (MAP) of at least 65 mmHg **and** a lactate above 2 mmol/L despite adequate fluid resuscitation.

> [!danger] Time is tissue
> In septic shock, every hour of delay to effective antibiotics and perfusion restoration worsens survival. The first hour is a bundle, not a sequence of optional steps.

## Recognising organ dysfunction

Look beyond fever and white cell count. New confusion, oliguria, rising creatinine, thrombocytopenia, hyperbilirubinaemia and hypoxaemia are the organ failures that define sepsis. **qSOFA** (respiratory rate ≥ 22, systolic BP ≤ 100 mmHg, GCS < 15) flags higher risk at the bedside, but a low qSOFA never rules sepsis out.

| Marker | What it tells you |
| --- | --- |
| Lactate > 2 mmol/L | Tissue hypoperfusion; > 4 mmol/L is high risk |
| MAP < 65 mmHg after fluids | Vasodilatory shock needing vasopressors |
| Urine output < 0.5 mL/kg/h | Renal hypoperfusion / AKI |
| New confusion | Cerebral dysfunction — an organ failure, not a symptom to sedate |

## The hour-1 bundle

1. **Measure lactate** — and remeasure it to confirm clearance.
2. **Blood cultures before antibiotics** — without delaying them.
3. **Broad-spectrum antibiotics** within 1 hour of recognition.
4. **Balanced crystalloid** for hypotension or lactate ≥ 4 mmol/L, reassessed as you go.
5. **Norepinephrine** if MAP remains < 65 mmHg — started early, peripherally if central access would delay it.

```mermaid
graph TD
    A[Suspected infection + organ dysfunction] --> B[Lactate + cultures]
    B --> C[Broad-spectrum antibiotics < 1h]
    C --> D[Balanced crystalloid, reassess]
    D --> E{MAP >= 65?}
    E -->|No| F[Norepinephrine, target MAP >= 65]
    E -->|Yes| G[Source control + reassess lactate]
    F --> G
```

> [!tip] Source control is treatment
> Antibiotics cannot sterilise an undrained abscess, an obstructed urinary tract or an infected line. Imaging, drainage, decompression and line removal are part of resuscitation, not an afterthought.

## Reassessment and escalation

Response is judged by lactate clearance, urine output, mentation, capillary refill and mottling — not by a single blood pressure reading. Persistent vasopressor requirements prompt a second agent (vasopressin), hydrocortisone, and critical-care involvement. De-escalate antibiotics once cultures and the clinical course allow.

> [!mnemonic] The 3-3-3 check
> Reassess **3** things — lactate trend, urine output, mentation — every **3** hours until stable, and ask **3** questions: is the source controlled, is perfusion improving, and can antibiotics narrow?
