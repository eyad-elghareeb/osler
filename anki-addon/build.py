#!/usr/bin/env python3
"""Build dist/osler-anki.ankiaddon deterministically (sorted, fixed dates)."""
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "osler_anki"
OUTPUT = ROOT / "dist" / "osler-anki.ankiaddon"
FILES = ["__init__.py", "core.py", "config.json", "config.md", "manifest.json"]


def main():
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUTPUT, "w", zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(FILES):
            info = zipfile.ZipInfo(name, date_time=(2026, 12, 29, 0, 0, 0))
            info.external_attr = 0o644 << 16
            archive.writestr(info, (SOURCE / name).read_bytes())
    print(OUTPUT)


if __name__ == "__main__":
    main()
