# Google Translate — `osler.google-translate`

Official plugin, **off by default**: install it from Settings → Plugins
only if you want it. It adds **Translate with Google** to the content
context menu (right-click / long-press on a selection), next to Osler's
built-in AI translation, which keeps working either way.

- Direction: Arabic ↔ English by the text, or fixed in the plugin
  settings (Arabic / English).
- The selection is sent to `translate.googleapis.com` **only when you
  tap the menu item** — never on selection, never in the background.
  Copy-protected paid content hides the item, exactly like Copy.
- Uses Google Translate's free web endpoint (no API key, no account).
  It is unofficial and may rate-limit or change; failures show an
  honest error and the built-in translation remains available.
- Online-only; nothing is stored.
