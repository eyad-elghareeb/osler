#!/usr/bin/env python3
"""Measure the same lines in a reference render and a native render.

The point is to compare numbers, not impressions: the topbar's height, the
sidebar's width, where the content column starts, and the bands the sidebar
paints (its nav rows) all come out as pixel runs on one fixed scan line.

    python3 measure.py reference-en-dark.png native-en-dark.png
"""
import sys

import numpy as np
from PIL import Image


def runs(values):
    """Contiguous equal-value runs as (start, end, value)."""
    out = []
    start = 0
    for i in range(1, len(values)):
        if not np.array_equal(values[i], values[start]):
            out.append((start, i - 1, tuple(int(v) for v in values[start])))
            start = i
    out.append((start, len(values) - 1, tuple(int(v) for v in values[start])))
    return out


def report(path):
    img = np.asarray(Image.open(path).convert("RGB"))
    h, w, _ = img.shape
    print(f"== {path}  {w}x{h}")
    # A column near the right edge of the content area: crossing it top to
    # bottom shows the topbar's bottom border and then the content background.
    col = img[:, w - 8]
    print("  top rows (x=w-8):")
    for a, b, v in runs(col)[:6]:
        print(f"    y {a:>3}-{b:<3} {v}")
    # A row well below the topbar: crossing it left to right shows the sidebar,
    # its border, and where the content column begins.
    row = img[h - 120]
    print("  left cols (y=h-120):")
    for a, b, v in runs(row)[:8]:
        print(f"    x {a:>4}-{b:<4} {v}")
    # The sidebar's own background, sampled where no text is: nav row bands.
    col = img[:, 100]
    print("  sidebar rows (x=100):")
    for a, b, v in runs(col)[:14]:
        print(f"    y {a:>3}-{b:<3} {v}")


for path in sys.argv[1:]:
    report(path)
