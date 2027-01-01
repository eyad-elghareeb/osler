# The NumWorks simulator embed

This plugin frames NumWorks' official simulator embed:

```html
<iframe src="https://www.numworks.com/simulator/embed/" width="368px" height="720px"></iframe>
<script src="https://www.numworks.com/simulator/embed.js"></script>
```

NumWorks' own guide (https://www.numworks.com/simulator/embed/how-to/,
checked 2027-01-01) says: "You can easily embed the NumWorks
simulator on your webpage or Canvas course for free!" — that
published embed route is the permission this plugin relies on.
Osler does not bundle, host or redistribute the simulator itself,
which is what the Epsilon/Upsilon licences bar (current Epsilon:
all rights reserved; Upsilon/Omega/pre-v16 Epsilon: CC BY-NC-SA
4.0). The student's browser loads it from NumWorks directly.

## What Osler does differently from the snippet

- **Only the iframe.** The companion `embed.js` is not loaded: it
  would execute in the Osler page on the account origin, with
  access to local storage. A cross-origin sandboxed frame is the
  smaller trust grant, and the simulator runs framed on its own
  (verified in Chromium, including key presses).
- **Sandboxed frame**: `allow-scripts allow-same-origin
  allow-popups allow-forms`. `allow-same-origin` keeps the frame on
  its own numworks.com origin (its storage/cookies); the
  same-origin policy still bars it from the Osler origin.
- **CSP**: `frame-src` names `https://www.numworks.com` exactly;
  `script-src` and `connect-src` stay closed to it.
- **Declared**: the manifest lists `www.numworks.com` in
  `networkDomains` and `offline.mode: "online-only"`, so the
  consent card shows the connection before install. Existing
  installs get this as a pending update to approve.
- **Legacy cleanup**: the old student-supplied `epsilon.js`
  IndexedDB (`osler-upsilon-simulator`) is still deleted on
  uninstall / local reset.

## Implications

- Needs the internet; no offline use, and NumWorks can change or
  withdraw the embed at any time.
- NumWorks sees the student's IP/browser inside the frame and may
  set its own cookies there; Osler sends no account data, tokens or
  content into the frame (no query parameters, strict-origin
  referrer).
- If NumWorks ever requires the companion script or forbids this
  use, the fallback is the previous student-supplied route or
  written permission — not bundling their simulator.

NumWorks is a registered trademark of NumWorks SAS, which is not
associated with Osler.
