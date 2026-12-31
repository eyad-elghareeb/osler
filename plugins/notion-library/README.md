# Notion library — `osler.notion-library`

Official plugin, **off by default**: install it from Settings → Plugins
(marketplace) only if you want it. It links your published Notion pages
into the Library as articles you read without leaving Osler.

## Linking a Notion page (detailed)

Notion only lets other sites embed a page after you **publish** it.
A private workspace link (`notion.so/…` while signed in, or a
"Copy link" from a private page) will show a login wall inside Osler.

1. Open the page in Notion (desktop/web gives the full Share menu).
2. Click **Share** (top right) → **Publish** tab → **Publish**.
   - Publishing makes the page **and its subpages public** to anyone
     with the link. Check subpages for private data first.
   - You can unpublish any time from the same menu; the Osler article
     then stops loading.
3. On the published page, click **Embed this page** and **Copy this
   code** — or just copy the published link
   (`https://your-workspace.notion.site/Page-Title-abc123…`).
4. In Osler: Library → the **Notion (N) icon** next to the bookmarks
   icon → the **+** icon,
   paste the link **or the whole embed code**, give it a title, save.
   Osler derives the embed URL (`…notion.site/ebd/<page-id>`) itself.
5. The page now appears as an article row in the Library. Opening it
   reads the live Notion page in place; edits in Notion show up
   automatically. **Open in Notion** is always one tap away.
6. The same articles are reachable from a QBank session, exactly like
   the normal library: open the article picker and the Notion articles
   are listed there (you can also add one with the **+** there).
   Opening one reads it inside the picker dialog; back returns to the
   list. Exam mode hides it, same as the normal library.

## Privacy / data

- Your links (title + URL) are stored in your account's plugin data
  (`plugin.data`, session-only API). Nothing is shared with other
  students; uninstalling deletes the links.
- The article itself is loaded by your browser directly from Notion
  (`*.notion.site` frame). Osler's server never fetches or stores it.
- Because the page is published, anyone with the link can read it —
  that is Notion's publish model, not an Osler setting.

## Limits

- Published `notion.site` pages only; private pages cannot embed.
- Needs network (online-only). Notion's own UI renders inside the
  frame, so its look is Notion's, not Osler's article typography.
