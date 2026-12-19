/*
 * The sandboxed Mermaid renderer's driver.
 *
 * Loaded by /mermaid-frame.html inside an iframe with sandbox="allow-scripts"
 * and no allow-same-origin, so this document has an opaque origin and, by its
 * own CSP block in public/_headers, `connect-src 'none'` — no network at all.
 *
 * Protocol (see src/lib/osler/mermaid-frame.ts):
 *   in   { osler: "mermaid-render", id, code, theme, fontFamily }
 *   out  { osler: "mermaid-rendered", id, svg } | { osler: "mermaid-error", id, error }
 *   once { osler: "mermaid-ready" }
 *
 * Kept as its own file rather than inline so the frame's CSP can stay at
 * `script-src 'self' 'unsafe-eval'` with no 'unsafe-inline'.
 */
(function () {
  "use strict";
  var seq = 0;

  // htmlLabels: false is load-bearing, not cosmetic. With mermaid's default,
  // node labels are rendered as <foreignObject> HTML — which the app-side
  // sanitiser strips (foreignObject is the classic way to smuggle markup past
  // an SVG filter), so the diagram would arrive as boxes with no text. Pure-SVG
  // <text> labels keep it readable and leave nothing to sanitise.
  var BASE_CONFIG = {
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    class: { htmlLabels: false },
  };

  function reply(message) {
    try {
      parent.postMessage(message, "*");
    } catch (e) {
      /* the parent went away mid-render */
    }
  }
  if (!window.mermaid) {
    reply({ osler: "mermaid-error", id: "", error: "the diagram engine did not load" });
    return;
  }
  window.mermaid.initialize(BASE_CONFIG);
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.osler !== "mermaid-render" || typeof data.code !== "string") return;
    var id = typeof data.id === "string" ? data.id : "";
    try {
      window.mermaid.initialize(
        Object.assign({}, BASE_CONFIG, {
          theme: data.theme === "dark" ? "dark" : "default",
          fontFamily: typeof data.fontFamily === "string" && data.fontFamily ? data.fontFamily : undefined,
        }),
      );
      window.mermaid
        .render("osler-frame-" + (++seq), data.code)
        .then(function (result) {
          reply({ osler: "mermaid-rendered", id: id, svg: String(result && result.svg ? result.svg : "") });
        })
        .catch(function (err) {
          reply({ osler: "mermaid-error", id: id, error: String((err && err.message) || err || "render failed") });
        });
    } catch (err) {
      reply({ osler: "mermaid-error", id: id, error: String((err && err.message) || err || "render failed") });
    }
  });
  reply({ osler: "mermaid-ready" });
})();
