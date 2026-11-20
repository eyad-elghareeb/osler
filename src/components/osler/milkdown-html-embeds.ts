"use client";

/**
 * Shared rendering for Milkdown `html` atoms that are embeds.
 *
 * Milkdown parses raw HTML in markdown into an `html` ATOM whose default
 * toDOM paints the tag as literal text. This module gives the atom a real DOM
 * view for the three authored embed shapes we support: images, sandboxed
 * iframes, and inert widget placeholders. It is used by BOTH the admin editor
 * and the read-only article reader so a widget looks the same to the author
 * and to the student.
 *
 * Security: no authored string is ever assigned to innerHTML. Attributes are
 * parsed with DOMParser, re-validated here, and copied one by one with
 * createElement/textContent. Iframes are always sandboxed and forced to
 * HTTPS; only a small preset map may relax the sandbox for known providers.
 */

import { $prose } from "@milkdown/kit/utils";
import { Plugin as ProseMirrorPlugin } from "@milkdown/kit/prose/state";

export type HtmlEmbed =
  | { kind: "image"; src: string; alt: string }
  | {
      kind: "iframe";
      src: string;
      title: string;
      width?: string;
      height?: string;
      preset: EmbedPreset;
      allowFullscreen: boolean;
    }
  | { kind: "widget"; name: string; label: string; props: string };

type EmbedPreset = "default" | "video" | "presentation";

/**
 * Provider presets are the ONLY way to relax the iframe sandbox — and only
 * on hosts we know. `allow-scripts` + `allow-same-origin` on an arbitrary
 * origin (especially our own) lets the frame remove its own sandbox, so the
 * relaxed tokens are gated by the host allowlist below.
 */
const PRESET_EMBED_PATHS: Record<Exclude<EmbedPreset, "default">, string[]> = {
  // Pin to EMBED paths, not bare hosts: an open redirect on a well-known host
  // could otherwise navigate the frame to our own origin with allow-same-origin.
  video: ["youtube.com/embed/", "www.youtube.com/embed/", "www.youtube-nocookie.com/embed/", "youtube-nocookie.com/embed/", "player.vimeo.com/video/"],
  // Only Google Slides has a stable, pinable embed path. Other presentation
  // hosts would otherwise match any path on the bare host, which defeats the
  // sandbox gate if that host has an open redirect.
  presentation: ["docs.google.com/presentation/d/"],
};

const PRESETS: Record<EmbedPreset, { sandbox: string; allow?: string; fullscreen: boolean }> = {
  default: { sandbox: "allow-scripts", fullscreen: false },
  video: {
    sandbox: "allow-scripts allow-same-origin allow-popups allow-presentation",
    allow: "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture",
    fullscreen: true,
  },
  presentation: {
    sandbox: "allow-scripts allow-same-origin allow-popups",
    allow: "fullscreen; autoplay",
    fullscreen: true,
  },
};

const singleTag = (value: string, tag: string): string | null => {
  const match = value.trim().match(new RegExp(`^<${tag}\\b([^>]*)>(?:<\\/${tag}>)?$`, "i"));
  return match ? match[1] : null;
};

const attr = (tagAttrs: string, name: string): string | null =>
  // Anchor with whitespace/start: a bare \b matches `data-src` when looking
  // for `src`, which made hand-authored HTML parse the wrong attribute.
  tagAttrs.match(new RegExp(`(?:^|\\s)${name}=["']([^"']*)["']`, "i"))?.[1] ?? null;

function httpsUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Parse an html-atom value into a validated embed descriptor. */
export function parseHtmlEmbed(value: string): HtmlEmbed | null {
  const raw = value.trim();

  const imgAttrs = singleTag(raw, "img");
  if (imgAttrs) {
    const src = attr(imgAttrs, "src");
    if (src && /^(https?:|data:image\/|\/|[^:]+$)/i.test(src)) {
      return { kind: "image", src, alt: attr(imgAttrs, "alt") ?? "" };
    }
  }

  const iframeAttrs = singleTag(raw, "iframe");
  if (iframeAttrs) {
    const src = httpsUrl(attr(iframeAttrs, "src") ?? "");
    if (!src) return null;
    const requested = (attr(iframeAttrs, "data-preset") ?? "default") as EmbedPreset;
    // Relaxed presets are only meaningful on known EMBED paths. Any other URL
    // — especially our own origin — falls back to the strict sandbox, so a
    // frame can never carry allow-same-origin into a same-origin document.
    let preset: EmbedPreset = "default";
    if (requested !== "default") {
      try {
        const url = new URL(src);
        const path = url.hostname.toLowerCase() + url.pathname;
        if (PRESET_EMBED_PATHS[requested]?.some((allowed) => path.startsWith(allowed))) {
          preset = requested;
        }
      } catch {
        preset = "default";
      }
    }
    const width = attr(iframeAttrs, "width") ?? undefined;
    const height = attr(iframeAttrs, "height") ?? undefined;
    const numeric = (v?: string) => v == null || /^\d{1,4}(px|%)?$/.test(v);
    return {
      kind: "iframe",
      src,
      title: attr(iframeAttrs, "title") ?? "",
      width: numeric(width) ? width : undefined,
      height: numeric(height) ? height : undefined,
      preset,
      allowFullscreen: /\ballowfullscreen\b/i.test(iframeAttrs),
    };
  }

  // Widget placeholder: an inert <div data-widget="…" data-widget-label="…">
  // authored via the insert dialog. DOMParser handles attribute quoting/order.
  if (/^<div\b/i.test(raw)) {
    const doc = new DOMParser().parseFromString(raw, "text/html");
    const el = doc.body.firstElementChild;
    if (el?.tagName.toLowerCase() === "div") {
      const name = el.getAttribute("data-widget");
      if (name && /^[a-z0-9-]{1,40}$/i.test(name)) {
        return {
          kind: "widget",
          name,
          label: el.getAttribute("data-widget-label") ?? name,
          props: el.getAttribute("data-widget-props") ?? "{}",
        };
      }
    }
  }
  return null;
}

/** Build the display DOM for a validated embed. `resolveImage` is supplied by
 *  the admin editor (draft assets need a Bearer fetch → object URL). */
function buildHtmlEmbedDom(
  embed: HtmlEmbed,
  resolveImage?: (src: string) => string | Promise<string>,
  defaultTitle = "Embed",
): HTMLElement {
  if (embed.kind === "iframe") {
    // A span (styled block) keeps the DOM inline-compatible: the Milkdown
    // `html` node is an inline atom, and ProseMirror rejects block DOM there.
    const wrapper = document.createElement("span");
    wrapper.className = "osler-embed";
    wrapper.dataset.type = "html";
    const preset = PRESETS[embed.preset];
    const frame = document.createElement("iframe");
    frame.src = embed.src;
    frame.title = embed.title || defaultTitle;
    frame.loading = "lazy";
    frame.referrerPolicy = "no-referrer";
    frame.sandbox = preset.sandbox;
    if (preset.allow) frame.allow = preset.allow;
    if (preset.fullscreen && embed.allowFullscreen) frame.allowFullscreen = true;
    if (embed.width) {
      frame.width = embed.width;
      frame.style.width = embed.width; // inline wins over the responsive CSS
    }
    if (embed.height) {
      frame.height = embed.height;
      frame.style.height = embed.height;
      frame.style.aspectRatio = "auto";
    }
    wrapper.appendChild(frame);
    return wrapper;
  }

  if (embed.kind === "widget") {
    const wrapper = document.createElement("span");
    wrapper.className = "osler-widget";
    wrapper.dataset.type = "html";
    const badge = document.createElement("span");
    badge.className = "osler-widget__badge";
    badge.textContent = embed.name;
    const label = document.createElement("span");
    label.className = "osler-widget__label";
    label.textContent = embed.label;
    wrapper.append(badge, label);
    return wrapper;
  }

  const wrapper = document.createElement("span");
  wrapper.className = "osler-inline-image";
  wrapper.dataset.type = "html";
  const image = document.createElement("img");
  const resolved = resolveImage ? resolveImage(embed.src) : embed.src;
  if (typeof resolved === "string") image.src = resolved;
  else void resolved.then((url) => { image.src = url; }).catch(() => image.dispatchEvent(new Event("error")));
  image.alt = embed.alt;
  image.loading = "lazy";
  image.decoding = "async";
  image.onerror = () => {
    wrapper.classList.add("osler-inline-image--missing");
    image.replaceWith(
      Object.assign(document.createElement("span"), {
        className: "osler-inline-image__missing-label",
        textContent: embed.src,
      }),
    );
  };
  wrapper.appendChild(image);
  return wrapper;
}

/** ProseMirror plugin used by both the editor and the read-only reader. */
export function htmlEmbedsPlugin(options?: {
  resolveImage?: (src: string) => string | Promise<string>;
  defaultTitle?: string;
}) {
  return $prose(
    () =>
      new ProseMirrorPlugin({
        props: {
          nodeViews: {
            html: (node) => {
              const value = String(node.attrs.value ?? "");
              const embed = parseHtmlEmbed(value);
              const dom = embed
                ? buildHtmlEmbedDom(embed, options?.resolveImage, options?.defaultTitle)
                : Object.assign(document.createElement("span"), {
                    dataset: { type: "html", value },
                    textContent: value,
                  });
              // The html node's parseDOM reads span[data-type=html]@data-value;
              // keep it on the view too so any DOM re-parse cannot lose it.
              dom.dataset.value = value;
              return {
                dom,
                update: (next: import("@milkdown/kit/prose/model").Node) =>
                  next.type.name === "html" && String(next.attrs.value ?? "") === value,
                ignoreMutation: () => true,
                stopEvent: () => true,
              };
            },
          },
        },
      }),
  );
}

/** Build the markdown string for a sandboxed iframe (used by the insert dialog). */
export function iframeMarkup(input: {
  src: string;
  title: string;
  preset: EmbedPreset;
  width?: string;
  height?: string;
  allowFullscreen?: boolean;
}): string | null {
  const src = httpsUrl(input.src);
  if (!src) return null;
  const safe = (v: string) => v.replace(/["<>]/g, "");
  const parts = [
    `src="${safe(src)}"`,
    `title="${safe(input.title || "Embedded content")}"`,
    `loading="lazy"`,
    `referrerpolicy="no-referrer"`,
    `data-preset="${PRESETS[input.preset] ? input.preset : "default"}"`,
  ];
  if (input.width && /^\d{1,4}(px|%)?$/.test(input.width)) parts.push(`width="${input.width}"`);
  if (input.height && /^\d{1,4}(px|%)?$/.test(input.height)) parts.push(`height="${input.height}"`);
  if (input.allowFullscreen) parts.push("allowfullscreen");
  return `<iframe ${parts.join(" ")}></iframe>`;
}

/** Build the inert markdown placeholder for a widget. */
export function widgetMarkup(input: { name: string; label: string; props?: string }): string | null {
  if (!/^[a-z0-9-]{1,40}$/i.test(input.name)) return null;
  const safe = (v: string) => v.replace(/["<>]/g, "");
  return `<div data-widget="${safe(input.name)}" data-widget-label="${safe(input.label || input.name)}" data-widget-props="${safe(input.props ?? "{}")}"></div>`;
}
