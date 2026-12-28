---
name: osler-cohort-isolation
description: Cohorts, semesters and permissions in Osler — checklist membership, active-cohort scoping, staff grants, and proving isolation. Use for any cohort/semester/permission change.
---

# Cohort isolation & permissions

Canonical: `docs/cohort-tenancy.md`, `docs/cohort-native-schema.md`,
`docs/security.md`, `docs/paid-access.md`.

## Model

- Membership is a checklist: a user may belong to several cohorts;
  exactly one is active, and the session's cohort/semester pointers
  move together and persist.
- Only admins assign membership. Semester requests, when approved,
  open content only — they do not move the student.
- Everything is scoped by the resolved cohort/semester: content,
  paid packs, D1 banks, search, exams, progress, MCP and AI tools.
  Client progress is keyed by cohort/semester scope.
- Staff grants are strictly downward: a scoped admin cannot grant or
  demote above their own scope, in the panel or via MCP.
- Removed membership must not revive from legacy fields.

## Rules for changes

1. Thread the resolved scope through every layer the feature touches
   (API, cache keys, search index, client storage keys). A cache key
   or storage key missing the scope is a cross-cohort leak.
2. Fail closed: empty/unknown cohort means no content, not all
   content. Guests get only what the cohort explicitly opens.
3. Entitlement checks server-side on every byte route; hiding a card
   in the UI is not access control. Paid bytes never enter shared
   caches.
4. Answer isolation: tutor mode may ship answers/explanations with
   questions for instant feedback; exam mode must strip the key
   server-side. Do not blur the two.

## Verify

Run the cohort suites (`npm run test:cohort-tenancy`,
`test:cohort-memberships`, `test:cohort-progress`,
`test:search-cohorts`, `test:question-banks-cohorts`,
`audit:admin-cohort`) and add a two-cohort/two-semester seed test for
the changed surface: same version stamp, different packs, assert no
bleed in either direction, including after switching active cohort.
