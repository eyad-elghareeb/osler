## What this changes

<!-- One or two sentences. Link the issue: Fixes #123 -->

## Why

<!-- The problem this solves. If it is a visual change, before/after screenshots. -->

## Type

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor with no behaviour change
- [ ] Documentation
- [ ] Content pack
- [ ] Build, CI or tooling

## Checklist

- [ ] `npm run lint` passes
- [ ] `npx tsc --noEmit` reports no new errors (`next build` ignores type errors, so this has to be run by hand)
- [ ] `npm run build` succeeds
- [ ] `cd cloudflare/worker && npm test` passes (if the Worker changed)
- [ ] Every new English string has its Arabic counterpart in the same commit (`npm run audit:i18n`, `npm run i18n:check`)
- [ ] Colours use theme tokens, not hex values
- [ ] New layout checked with `<html dir="rtl">` as well as LTR
- [ ] Icon-only buttons have an `aria-label`
- [ ] Modals use `Dialog` or `Sheet`, not a positioned `div`
- [ ] Screenshots attached for UI changes (LTR and RTL)
- [ ] No secret, key or token added to `public/osler.config.json` or any committed file

## Notes for reviewers

<!-- Anything that needs a decision, anything you are unsure about, anything you
left out on purpose. -->
