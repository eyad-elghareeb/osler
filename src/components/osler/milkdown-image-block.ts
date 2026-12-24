/**
 * Corrected Crepe image-block schema.
 *
 * Crepe's own schema declares `caption: { validate: "string" }` but its
 * parseMarkdown runner passes mdast's `node.title` straight through — and
 * mdast sets `title: null` for the ordinary `![](images/fig.jpg)` every
 * imported article uses (an explicit `""` title parses to null too).
 * ProseMirror's attr validation then throws (`Expected value of type
 * string for attribute caption on type image-block, got null`) and the
 * image node is dropped: the article renders with no `<img>` at all, no
 * network request, and nothing in the UI to say why. A paragraph holding
 * only an image is exactly what Crepe turns into an image-block, so that
 * is the shape that vanished from every article figure.
 *
 * Registering a node schema under the same id replaces Crepe's (Milkdown
 * upserts nodes by id), so this is upstream's spec with the one line
 * fixed — `caption: node.title ?? ""` — and everything else identical, so
 * the node view, upload flow and markdown serialisation behave as Crepe
 * intends. Register it AFTER constructing Crepe, in both the article
 * reader and the editor: opening an article to edit it must not silently
 * delete its figures either.
 */

import { $nodeSchema } from "@milkdown/kit/utils";
import type { NodeSchema } from "@milkdown/kit/transformer";

const IMAGE_DATA_TYPE = "image-block";

export const imageBlockSchemaSpec: NodeSchema = {
  inline: false,
  group: "block",
  selectable: true,
  draggable: true,
  isolating: true,
  marks: "",
  atom: true,
  priority: 100,
  attrs: {
    src: { default: "", validate: "string" },
    caption: { default: "", validate: "string" },
    ratio: { default: 1, validate: "number" },
  },
  parseDOM: [
    {
      tag: `img[data-type="${IMAGE_DATA_TYPE}"]`,
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) return false;
        return {
          src: dom.getAttribute("src") || "",
          caption: dom.getAttribute("caption") || "",
          ratio: Number(dom.getAttribute("ratio") ?? 1),
        };
      },
    },
  ],
  toDOM: (node) => ["img", { "data-type": IMAGE_DATA_TYPE, ...node.attrs }],
  parseMarkdown: {
    match: ({ type }) => type === "image-block",
    runner: (state, node, type) => {
      const src = node.url;
      // The fix: mdast hands over `title: null` for an untitled image.
      const caption = node.title ?? "";
      let ratio = Number(node.alt || 1);
      if (Number.isNaN(ratio) || ratio === 0) ratio = 1;
      state.addNode(type, { src, caption, ratio });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === "image-block",
    runner: (state, node) => {
      state.openNode("paragraph");
      state.addNode("image", undefined, undefined, {
        title: node.attrs.caption,
        url: node.attrs.src,
        alt: `${Number.parseFloat(node.attrs.ratio).toFixed(2)}`,
      });
      state.closeNode();
    },
  },
};

export const imageBlockSchema = $nodeSchema("image-block", () => imageBlockSchemaSpec);
