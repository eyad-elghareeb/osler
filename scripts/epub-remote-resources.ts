/**
 * EPUB sections must not reach the network.
 *
 * A book is untrusted input. Scripts are blocked (sandbox + CSP), but an
 * `<img src="https://host/pixel">`, a remote stylesheet or a remote font still
 * loads the moment the section renders — leaking the reader's IP and reading
 * activity, and, with attribute selectors plus a background URL, leaking the
 * page's text one character at a time. The app CSP keeps `https:` for authored
 * question images, so the block lives in the section pipeline.
 *
 * Behaviour is tested directly; the wiring is asserted against the source
 * because the epubjs factory is a browser-only dynamic import and cannot be
 * driven from node.
 */
import { readFileSync } from "node:fs";
import { installRemoteResourceBlock, stripRemoteResources } from "../src/lib/osler/epub/remote";

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
}

const section = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head>` +
  `<link rel="stylesheet" type="text/css" href="styles/book.css"/></head><body>${body}</body></html>`;

// 1. A tracker pixel does not survive.
{
  const { markup, blocked } = stripRemoteResources(section('<p>text</p><img src="https://tracker.example/p.gif" alt=""/>'));
  check("remote image neutralised", !markup.includes("tracker.example") && blocked === 1, markup);
  check("local stylesheet kept", markup.includes("styles/book.css"));
}

// 2. A remote stylesheet (attribute-selector exfiltration) does not survive.
{
  const { markup } = stripRemoteResources(section('<link rel="stylesheet" href="//evil.example/x.css"/><p>x</p>'));
  check("protocol-relative stylesheet neutralised", !markup.includes("evil.example"), markup);
}

// 3. @import and url() in style blocks and attributes.
{
  const { markup } = stripRemoteResources(
    section('<style>@import url("https://a.example/s.css"); .x{background:url(https://b.example/p.png)}</style><p style="background:url(//c.example/q.png)">x</p>'),
  );
  check("remote @import and url() stripped", !/a\.example|b\.example|c\.example/.test(markup), markup);
  check("local url() kept", stripRemoteResources('<p style="background:url(images/tile.png)">x</p>').markup.includes("images/tile.png"));
}

// 4. Frames, objects, media.
{
  const { markup } = stripRemoteResources(section('<iframe src="https://f.example/"></iframe><object data="https://o.example/"></object><video src="https://v.example/v.mp4" poster="https://v.example/p.jpg"></video>'));
  check("remote frame/object/media neutralised", !/f\.example|o\.example|v\.example/.test(markup), markup);
  check("frames get a non-fetching placeholder", markup.includes('src="about:blank"'));
}

// 5. SVG image references.
{
  const { markup } = stripRemoteResources(section('<svg><image xlink:href="https://s.example/i.png"/><use href="https://s.example/s.svg#a"/></svg>'));
  check("remote svg references neutralised", !markup.includes("s.example"), markup);
}

// 6. srcset keeps its local candidates.
{
  const { markup } = stripRemoteResources(section('<img srcset="a.png 1x, https://r.example/b.png 2x" src="a.png"/>'));
  check("srcset keeps local candidate", markup.includes("a.png 1x") && !markup.includes("r.example"), markup);
}

// 7. What must NOT change.
{
  const source = section('<a href="https://ref.example/page">see also</a><img src="../images/fig1.png"/><img src="data:image/png;base64,AAA"/><p>Visit https://example.org for more</p>');
  const { markup, blocked } = stripRemoteResources(source);
  check("anchor href untouched", markup.includes('href="https://ref.example/page"'));
  check("relative image untouched", markup.includes("../images/fig1.png"));
  check("data: image untouched", markup.includes("data:image/png;base64,AAA"));
  check("a URL in body text untouched", markup.includes("Visit https://example.org for more"));
  check("nothing counted as blocked", blocked === 0, String(blocked));
  check("clean markup returned byte-identical", markup === source);
}

// 8. The wiring: epubjs hands each section to the registered hook and resolves
//    section.output afterwards, so the hook must assign it.
{
  const registered: Array<(output: string, section: { output?: string }) => void> = [];
  const fakeBook = { spine: { hooks: { serialize: { register: (fn: (output: string, section: { output?: string }) => void) => registered.push(fn) } } } };
  installRemoteResourceBlock(fakeBook);
  check("hook registered on the spine", registered.length === 1);
  const markup = section('<img src="https://t.example/p.gif"/>');
  const target: { output?: string } = { output: markup };
  registered[0]?.(markup, target);
  check("hook rewrites section.output", typeof target.output === "string" && !target.output.includes("t.example"), String(target.output));
}

// 9. Wiring present in the open path (browser-only factory, so source-level).
{
  const open = readFileSync("src/lib/osler/epub/open.ts", "utf8");
  check("openEpubBook installs the block", /installRemoteResourceBlock\(book\)/.test(open));
}

// 10. Spellings a browser still resolves off-device. The section document's
//     base is a blob:/about: URL, so `https:host/path` (no slashes) is an
//     absolute remote URL there, backslashes count as slashes for special
//     schemes, and tabs/newlines inside the scheme are stripped by the URL
//     parser. A `<base>` re-points every relative reference at the network,
//     a refresh `<meta>` navigates the section away by itself, a legacy
//     `background` attribute still fetches, and CSS escapes hide the same
//     URL from a plain-text match.
{
  const cases: Array<[string, string]> = [
    ["scheme without slashes", '<img src="https:tracker.example/p.gif"/>'],
    ["backslashes as slashes", '<img src="https:\\\\tracker.example\\p.gif"/>'],
    ["protocol-relative backslashes", '<img src="\\\\tracker.example\\p.gif"/>'],
    ["tab inside the scheme", '<img src="ht&#9;tps://tracker.example/p.gif"/>'],
    ["remote base re-points relative refs", '<base href="https://tracker.example/"/><img src="p.gif"/>'],
    ["meta refresh navigates away", '<meta http-equiv="refresh" content="0; url=https://tracker.example/"/>'],
    ["legacy background attribute", '<table background="https://tracker.example/p.gif"><tr><td>x</td></tr></table>'],
    ["css-escaped url()", '<p style="background:url(https\\:\\/\\/tracker.example/p.png)">x</p>'],
    ["css-escaped @import", '<style>@import "https\\:\\/\\/tracker.example/s.css";</style>'],
    ["srcset scheme without slashes", '<img srcset="a.png 1x, https:tracker.example/b.png 2x" src="a.png"/>'],
  ];
  for (const [label, body] of cases) {
    const { markup, blocked } = stripRemoteResources(section(body));
    check(`${label} neutralised`, !markup.includes("tracker.example") && blocked >= 1, markup);
  }
  // The local spellings of the same shapes stay.
  const local = section('<base href="images/"/><meta http-equiv="refresh" content="30"/><p style="background:url(images/tile.png)">x</p>');
  const kept = stripRemoteResources(local);
  check("local base/refresh/url() untouched", kept.markup === local && kept.blocked === 0, kept.markup);
}

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll EPUB remote-resource checks passed.");
