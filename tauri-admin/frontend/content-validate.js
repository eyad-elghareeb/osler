// content-validate.js — check a file before anything is imported from it.
//
// This writes nothing. It answers one question: if this file were imported,
// what would be created, and what is wrong with it? The answer has to be exact,
// because the next step (which does not exist yet) would write into the site's
// own content folder.
//
// Pure on purpose: no invoke, no DOM, so it can be tested directly.

(function () {
  "use strict";

  const TYPES = ["quiz", "flashcards", "library", "bank", "osce"];
  const MAX_ITEMS = 2000;
  const MAX_PACKS = 200;
  const UID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

  function asPacks(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.packs)) return payload.packs;
    if (payload && typeof payload === "object") return [payload];
    return null;
  }

  // Everything the import would create, or every reason it cannot run. Nothing
  // is written and nothing is invented: a field the file does not have is
  // reported, not defaulted.
  function validate(input) {
    const existing = (input && input.existing) || [];
    const payload = input && input.payload;
    const problems = [];
    const packs = [];
    const known = new Set(existing.map((p) => String(p.uid || "").toLowerCase()));
    const seen = new Set();

    const list = asPacks(payload);
    if (!list) {
      return {
        ok: false,
        packs: [],
        problems: [{ code: "not-a-pack", detail: "" }],
        totals: { packs: 0, items: 0 },
      };
    }
    if (list.length === 0) problems.push({ code: "empty-file", detail: "" });
    if (list.length > MAX_PACKS) problems.push({ code: "too-many-packs", detail: String(list.length) });

    list.forEach((pack, index) => {
      const where = String(index + 1);
      if (!pack || typeof pack !== "object") {
        problems.push({ code: "pack-not-an-object", detail: where });
        return;
      }
      const uid = typeof pack.uid === "string" ? pack.uid.trim() : "";
      const title = typeof pack.title === "string" ? pack.title.trim() : "";
      const type = typeof pack.type === "string" ? pack.type.trim().toLowerCase() : "";

      if (!uid) problems.push({ code: "uid-missing", detail: where });
      else if (!UID.test(uid)) problems.push({ code: "uid-shape", detail: uid });
      else if (seen.has(uid)) problems.push({ code: "uid-twice-in-file", detail: uid });
      else if (known.has(uid)) problems.push({ code: "uid-already-on-site", detail: uid });
      if (uid && !problems.some((p) => p.detail === uid)) seen.add(uid);

      if (!title) problems.push({ code: "title-missing", detail: uid || where });
      if (!type) problems.push({ code: "type-missing", detail: uid || where });
      else if (!TYPES.includes(type)) problems.push({ code: "type-unknown", detail: type });

      const items = Array.isArray(pack.items) ? pack.items : null;
      if (!items) problems.push({ code: "items-missing", detail: uid || where });
      else if (items.length === 0) problems.push({ code: "items-empty", detail: uid || where });
      else if (items.length > MAX_ITEMS) problems.push({ code: "items-too-many", detail: `${uid}:${items.length}` });

      if (uid && title && type && TYPES.includes(type)) {
        packs.push({
          uid,
          title,
          type,
          items: items ? items.length : 0,
          path: `${type}/${uid}/`,
        });
      }
    });

    const totals = packs.reduce(
      (acc, p) => ({ packs: acc.packs + 1, items: acc.items + p.items }),
      { packs: 0, items: 0 },
    );

    return { ok: problems.length === 0, packs, problems, totals };
  }

  window.OslerContentValidate = { validate, TYPES };
})();
