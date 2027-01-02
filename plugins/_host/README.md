# Plugin host runtime — not a plugin

This folder renders and runs **any** plugin, official or community:
manifest types (`types.ts`), the client API (`api.ts`), surface
dispatch (`surfaces.ts`, incl. the contextual action-surface registry
mirroring the Worker's), the one contextual action menu
(`action-menu.tsx`, mounted by the question/flashcard/article
toolbars), the drag-and-drop ZIP reader
(`local-package.ts`), the declarative plugin page
(`plugin-page.tsx`), the dashboard card (`plugin-dashboard-card.tsx`)
and quiz-theme CSS. It has no `manifest.json`, cannot be packed or
installed, and is site code that happens to live with the plugins so
the whole system is in one place. See `../README.md`.
