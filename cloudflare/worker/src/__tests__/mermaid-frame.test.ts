// The two properties that make the sandboxed diagram renderer safe to use:
// an answer is only accepted for the request it belongs to, and the SVG that
// comes back from an opaque-origin frame is stripped of anything executable
// before it reaches dangerouslySetInnerHTML.
//
// The renderer itself (src/lib/osler/mermaid-frame.ts) talks to
// public/mermaid-frame.html over postMessage; the frame is the one document in
// the product allowed to run 'unsafe-eval', which is what let the app drop it.

import { describe, expect, it } from "vitest";
import { parseMermaidMessage, sanitizeMermaidSvg } from "@/lib/osler/mermaid-frame";

describe("parseMermaidMessage", () => {
  it("accepts a render answer for the request it was asked about", () => {
    expect(parseMermaidMessage({ osler: "mermaid-rendered", id: "m3", svg: "<svg/>" }, "m3")).toEqual({ svg: "<svg/>" });
  });

  it("ignores an answer for a different request", () => {
    // Two previews on one page share one frame; a late answer to a cancelled
    // render must never paint into the other preview.
    expect(parseMermaidMessage({ osler: "mermaid-rendered", id: "m2", svg: "<svg/>" }, "m3")).toBeNull();
    expect(parseMermaidMessage({ osler: "mermaid-error", id: "m2", error: "boom" }, "m3")).toBeNull();
  });

  it("carries an error through with a usable message", () => {
    expect(parseMermaidMessage({ osler: "mermaid-error", id: "m1", error: "Parse error" }, "m1")).toEqual({ error: "Parse error" });
    expect(parseMermaidMessage({ osler: "mermaid-error", id: "m1" }, "m1")).toEqual({ error: "render failed" });
  });

  it("refuses anything that is not a render answer", () => {
    for (const junk of [null, undefined, "svg", 42, {}, { osler: "mermaid-ready" }, { osler: "mermaid-rendered", id: "m1" }]) {
      expect(parseMermaidMessage(junk, "m1")).toBeNull();
    }
  });
});

describe("sanitizeMermaidSvg", () => {
  it("strips script elements, inline handlers and javascript: URLs", () => {
    const dirty = [
      '<svg onload="alert(1)">',
      "<script>alert(2)</script>",
      '<a xlink:href="javascript:alert(3)"><text>x</text></a>',
      '<image href="data:text/html;base64,AAA"/>',
      '<foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror="alert(4)"></body></foreignObject>',
      '<g onclick=alert(5)><rect/></g>',
      "</svg>",
    ].join("");
    const clean = sanitizeMermaidSvg(dirty);
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/\son[a-z]+\s*=/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/<foreignObject/i);
    expect(clean).not.toMatch(/data:text\/html/i);
    // The diagram itself survives: this is a filter, not a replacement.
    expect(clean).toContain("<rect/>");
    expect(clean).toContain("<text>x</text>");
  });

  it("leaves a normal mermaid SVG untouched", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g class="node"><rect width="10" height="10"/><text>A</text></g></svg>';
    expect(sanitizeMermaidSvg(svg)).toBe(svg);
  });
});
