#!/usr/bin/env python3
"""Regenerate src/strings.rs from the Tauri app's own dictionary.

IT NO LONGER REPRODUCES src/strings.rs. Do not run it as it stands: it only
carries the old prefixes, so it has no config.* or settings.* keys, none of the
native-only keys (the counted-noun forms, the updater and prerequisite lines),
and none of the 184 Arabic rewrites from the MSA pass. Running it rewrites the
file from i18n.js alone and wipes that work. Folding the rewrites and the extra
keys into this script is queued after the config editor's raw JSON tab.

The native window must say exactly what the Tauri window says, in both
languages, so the words are not written here: they are lifted from
tauri-admin/frontend/i18n.js, which is the shipped dictionary.

    python3 scripts/gen-strings.py        # from native-instance-manager/

Keys are added by widening PREFIXES or EXTRA below, never by typing a string
into the app.
"""
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
SOURCE = ROOT / "tauri-admin" / "frontend" / "i18n.js"
TARGET = pathlib.Path(__file__).resolve().parents[1] / "src" / "strings.rs"

PREFIXES = (
    "nav.", "app.", "project.", "toast.", "instances.", "firstRun.",
    "common.", "content.", "migrations.", "prereq.",
)
EXTRA = [
    "instance.title", "instance.subtitle", "updater.title", "updater.subtitle",
    "admin.title", "admin.subtitle", "configure.title", "configure.subtitle",
    "services.title", "services.subtitle", "runPublish.title", "runPublish.subtitle",
]


def parse(block: str) -> dict:
    return {
        m.group(1): m.group(2)
        for m in re.finditer(r'"([A-Za-z0-9_.\-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"', block)
    }


def escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def main() -> None:
    text = SOURCE.read_text(encoding="utf-8")
    en_start = text.index("en: {")
    ar_start = text.index("ar: {", en_start)
    en = parse(text[en_start:ar_start])
    ar = parse(text[ar_start:])

    keys = [k for k in en if k.startswith(PREFIXES)] + EXTRA
    seen, rows = set(), []
    for key in keys:
        if key in seen or key not in en:
            continue
        seen.add(key)
        rows.append((key, en[key], ar.get(key, "")))

    lines = [
        "// Generated from tauri-admin/frontend/i18n.js. Do not edit by hand:",
        "// scripts/gen-strings.py rewrites it. Keys and wording come from the app,",
        "// so the two windows say the same thing.",
        "",
        "/// (key, English, Arabic). The Arabic is empty only if the app has none.",
        "pub const STRINGS: &[(&str, &str, &str)] = &[",
    ]
    for key, english, arabic in rows:
        lines.append(f'    ("{key}", "{escape(english)}", "{escape(arabic)}"),')
    lines.append("];")
    TARGET.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {len(rows)} keys to {TARGET.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
