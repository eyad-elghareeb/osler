#!/usr/bin/env python3
"""Regenerate assets/body-v8.svg: the calculator body, redrawn sharp.

Eyad asked for the buttons and printed text redrawn carefully so they
render sharper than the traced body-v3, while keeping the identical
look: same 548x1041 geometry (the key hit areas in
src/calculator.ts), same key positions/sizes, same colours, same
legends, including yellow COPY above = for Osler's SHIFT+= gesture.
Legends for functions the engine actually implements stay printed
even when the reference photo omits them (PreAns, GCD/LCM,
Int/Intg, FACT, VERIFY, STAT/DIST, ÷R): a working function
without its legend is undiscoverable.

Every legend is a vector PATH. Font identification: the body
legends are a generic grotesque (condensed bold for the small
SHIFT/ALPHA print, regular for key labels, Times-like italic for
x/e/a) with no published typeface name. Casio's own ES font set
(ES01/ES03, for key symbols in teaching documents) is proprietary:
its EULA forbids derivative works and distribution, so it cannot
legitimately be outlined into a shipped SVG. Google Sans / Product
Sans are likewise proprietary and cannot be outlined into a
shipped asset. Of the legitimately-licensed candidates tried
against the PNG (Liberation Sans, Montserrat, Poppins — all SIL
Open Font License 1.1, which permits embedding/outlining),
Montserrat Medium/SemiBold is the closest match to the original
geometric lettering (digits, DEL/AC, CALC); Poppins is too round,
Liberation too narrow a grotesque. Montserrat lacks the Greek
glyphs (Σ Π π ⇔), so those few symbols fall back to Liberation
Sans Bold, and x/e/a keep Liberation Serif Italic. Legends are
horizontally condensed and fitted to the bounding boxes measured
from the owner's original 548x1041 body PNG, then emitted as
plain path data. The final SVG contains no <text>, no embedded
raster, no external reference and no font dependency: only
paths/rects/circles with flat fills.

Keys are precise rounded rects/circles/polygons at the measured
positions; symbols (fraction boxes, roots, arrows, brackets, the
trash icon, ...) are hand-drawn paths at the measured positions.

Maintenance tool only, never part of the build. Requires fontTools
and, in OSLER_CALC_FONT_DIR, Montserrat-500.ttf / Montserrat-600.ttf
(static instances of the OFL variable font from
github.com/google/fonts, ofl/montserrat) plus LiberationSerif-*
and LiberationSans-Bold.ttf (Debian: fonts-liberation).

Usage: generate-body-svg.py [output.svg]   (default body-v8.svg)
"""
import os
import sys
from collections import defaultdict

from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont

FONT_DIR = os.environ.get("OSLER_CALC_FONT_DIR", "/usr/share/fonts/truetype/liberation")
FONTS = {
    "reg": os.environ.get("OSLER_CALC_SANS_REG", "Montserrat-500.ttf"),
    "bold": os.environ.get("OSLER_CALC_SANS_BOLD", "Montserrat-600.ttf"),
    "serifit": "LiberationSerif-Italic.ttf",
    "serifitb": "LiberationSerif-BoldItalic.ttf",
}

BODY = "#20242a"
KEY_DARK = "#161920"
KEY_GREY = "#393c41"
KEY_BLUE = "#0091ee"
LCD_FRAME = "#000000"
LCD_PAPER = "#d6e3d6"
WHITE = "#ffffff"
YELLOW = "#fff072"
PINK = "#ff8686"
BLUE = "#80daff"
PURPLE = "#9c7ff7"


def fmt(v):
    s = f"{v:.1f}"
    return s[:-2] if s.endswith(".0") else s


class PathPen(BasePen):
    """Collect glyph outlines as transformed, compact path data."""

    def __init__(self, glyph_set, transform):
        super().__init__(glyph_set)
        self.tx = transform
        self.parts = []

    def _pt(self, p):
        x, y = self.tx(p)
        return f"{fmt(x)} {fmt(y)}"

    def _moveTo(self, p):
        self.parts.append("M" + self._pt(p))

    def _lineTo(self, p):
        self.parts.append("L" + self._pt(p))

    def _curveToOne(self, p1, p2, p3):
        self.parts.append("C" + self._pt(p1) + " " + self._pt(p2) + " " + self._pt(p3))

    def _qCurveToOne(self, p1, p2):
        self.parts.append("Q" + self._pt(p1) + " " + self._pt(p2))

    def _closePath(self):
        self.parts.append("Z")

    def _endPath(self):
        pass


class Face:
    def __init__(self, filename):
        self.font = TTFont(os.path.join(FONT_DIR, filename))
        self.upm = self.font["head"].unitsPerEm
        self.cmap = self.font.getBestCmap()
        self.hmtx = self.font["hmtx"]
        self.glyphs = self.font.getGlyphSet()

    fallback = None  # set after FACES: glyphs the sans lacks (Σ Π π ⇔)

    def _face_for(self, ch):
        return self if ord(ch) in self.cmap else self.fallback

    def advance(self, text, size):
        total = 0.0
        for c in text:
            face = self._face_for(c)
            total += face.hmtx[face.cmap[ord(c)]][0] / face.upm * size
        return total

    def outline(self, text, size, cx, baseline, target_w=None, scale_x=None):
        width = self.advance(text, size)
        sx = target_w / width if target_w else (scale_x or 1.0)
        x0 = cx - width * sx / 2
        out = []
        pen_x = 0.0
        for ch in text:
            face = self._face_for(ch)
            name = face.cmap[ord(ch)]
            scale = size / face.upm
            offset = pen_x
            pen = PathPen(
                face.glyphs,
                lambda p, o=offset, sc=scale: (
                    x0 + (o + p[0] * sc) * sx,
                    baseline - p[1] * sc,
                ),
            )
            face.glyphs[name].draw(pen)
            out.extend(pen.parts)
            pen_x += face.hmtx[name][0] / face.upm * size
        return "".join(out)


FACES = {name: Face(file) for name, file in FONTS.items()}
Face.fallback = Face("LiberationSans-Bold.ttf")
ELEMENTS = []
FILLS = defaultdict(list)


def text(face, s, color, cx, baseline, size, target_w=None, scale_x=None):
    FILLS[color].append(FACES[face].outline(s, size, cx, baseline, target_w, scale_x))


def legend(s, color, cx, baseline, w, size=17.5):
    text("bold", s, color, cx, baseline, size, target_w=w)


def key_label(s, cx, baseline, w, size=26):
    text("reg", s, WHITE, cx, baseline, size, target_w=w)


def shape(el):
    ELEMENTS.append(el)


def rect(x, y, w, h, fill, rx=0):
    r = f' rx="{fmt(rx)}"' if rx else ""
    shape(f'<rect x="{fmt(x)}" y="{fmt(y)}" width="{fmt(w)}" height="{fmt(h)}"{r} fill="{fill}"/>')


def box(x, y, w, h, color, sw=1.8):
    shape(
        f'<rect x="{fmt(x)}" y="{fmt(y)}" width="{fmt(w)}" height="{fmt(h)}" '
        f'fill="none" stroke="{color}" stroke-width="{fmt(sw)}"/>'
    )


def circle(cx, cy, r, fill):
    shape(f'<circle cx="{fmt(cx)}" cy="{fmt(cy)}" r="{fmt(r)}" fill="{fill}"/>')


def stroke_path(d, color, sw=2.0):
    shape(
        f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{fmt(sw)}" '
        f'stroke-linecap="round" stroke-linejoin="round"/>'
    )


def fill_path(d, color):
    FILLS[color].append(d)


def bracket(x, y_top, y_bot, tick, color):
    stroke_path(f"M{fmt(x + tick)} {fmt(y_top)}H{fmt(x)}V{fmt(y_bot)}", color, 1.8)


def rrect(x, y, w, h, rx, ry, fill):
    shape(
        f'<path fill="{fill}" d="M{fmt(x + rx)} {fmt(y)}h{fmt(w - 2 * rx)}'
        f'a{fmt(rx)} {fmt(ry)} 0 0 1 {fmt(rx)} {fmt(ry)}v{fmt(h - 2 * ry)}'
        f'a{fmt(rx)} {fmt(ry)} 0 0 1 -{fmt(rx)} {fmt(ry)}h-{fmt(w - 2 * rx)}'
        f'a{fmt(rx)} {fmt(ry)} 0 0 1 -{fmt(rx)} -{fmt(ry)}v-{fmt(h - 2 * ry)}'
        f'a{fmt(rx)} {fmt(ry)} 0 0 1 {fmt(rx)} -{fmt(ry)}Z"/>'
    )


def key_path(x, y, w, h, tl, tr, br, bl, fill):
    """Key outline measured scanline-by-scanline from the PNG. The
    mould is asymmetric: the top-left corner is heavily rounded
    (number key: 14px inset 1px below the top edge, side reached
    21px down) while the top-right is nearly square (5px inset,
    side reached 9px down). A symmetric rounded rect reads as a
    different button. Corners are cubic beziers, not ellipse arcs:
    the measured inset profile (14, 10, 6, 4, 2, 1, 0) is flatter
    down the side and turns sharper at the top than any ellipse
    through the same endpoints. Each corner is an (rx, ry) extent
    pair: top-left, top-right, bottom-right, bottom-left."""
    (tlx, tly), (trx, try_), (brx, bry), (blx, bly) = tl, tr, br, bl
    k = 0.55  # control-point pull, fitted to the measured profile
    shape(
        f'<path fill="{fill}" d="M{fmt(x + tlx)} {fmt(y)}h{fmt(w - tlx - trx)}'
        f'c{fmt(trx * k)} 0 {fmt(trx)} {fmt(try_ * (1 - k))} {fmt(trx)} {fmt(try_)}'
        f'v{fmt(h - try_ - bry)}'
        f'c0 {fmt(bry * k)} -{fmt(brx * (1 - k))} {fmt(bry)} -{fmt(brx)} {fmt(bry)}'
        f'h-{fmt(w - brx - blx)}'
        f'c-{fmt(blx * k)} 0 -{fmt(blx)} -{fmt(bly * (1 - k))} -{fmt(blx)} -{fmt(bly)}'
        f'v-{fmt(h - tly - bly)}'
        f'c0 -{fmt(tly * k)} {fmt(tlx * (1 - k))} -{fmt(tly)} {fmt(tlx)} -{fmt(tly)}Z"/>'
    )


def draw_body():
    shape(
        f'<path fill="{BODY}" d="M58 0h432c28 2 52.5 18 52.5 44v920'
        f'c0 40-26 72-66 72H71.5c-40 0-66-32-66-72V44C5.5 18 30 2 58 0Z"/>'
    )
    shape(
        f'<path fill="{KEY_DARK}" opacity=".3" d="M20 1012c60 16 148 24 254 24'
        f's194-8 252-24c-12 16-38 24-72 24H94c-34 0-60-8-74-24Z"/>'
    )
    rrect(42, 43.5, 463, 204, 14, 17, LCD_FRAME)
    rrect(58.5, 59.5, 430, 172.5, 6, 6, LCD_PAPER)


FUNC_COLS = [(50, 64), (126, 65), (203, 64), (279, 64), (355, 65), (432, 64)]
FUNC_ROWS = [396.5, 461.5, 527.5, 592.5]
NUM_COLS = [(50, 78), (142, 78), (234, 78), (326, 78), (419, 78)]
NUM_ROWS = [668.5, 748.5, 828.5, 908.5]


def draw_keys():
    # No halo ellipses: the PNG body is flat there, and the ellipses
    # read as two extra buttons under the down arrow.
    # Faint disc behind the D-pad in the PNG (r~65, #1e2127 on body).
    circle(273, 362, 65, "#1e2127")
    # Round keys measured: grey disc r21.5 (x59-102, y304-347)
    # inside a dark ring r27 (y299-353).
    for cx in (80.5, 152, 394.5, 465.5):
        circle(cx, 326, 27, KEY_DARK)
        circle(cx, 325.5, 21.5, KEY_GREY)
    # D-pad lobes measured from the PNG: rounded outer end, sides
    # tapering to a rounded (not pointed) inner tip. Up lobe spans
    # x254-292 y298-354, down y370-426, left x189-248 y343-381,
    # right x298-357.
    dpad = [
        "M254 313q0-15 15-15h8q15 0 15 15v21q0 9-7 14l-7 5q-5 3.5-10 0l-7-5q-7-5-7-14Z",
        "M254 411q0 15 15 15h8q15 0 15-15v-21q0-9-7-14l-7-5q-5-3.5-10 0l-7 5q-7 5-7 14Z",
        "M204 343q-15 0-15 15v8q0 15 15 15h27q9 0 14-7l5-7q3.5-5 0-10l-5-7q-5-7-14-7Z",
        "M342 343q15 0 15 15v8q0 15-15 15h-27q-9 0-14-7l-5-7q-3.5-5 0-10l5-7q5-7 14-7Z",
    ]
    for d in dpad:
        shape(f'<path d="{d}" fill="{KEY_DARK}" stroke="{KEY_DARK}" stroke-width="5" stroke-linejoin="round"/>')
    for d in dpad:
        shape(f'<path d="{d}" fill="{KEY_GREY}"/>')
    for row, y in enumerate(FUNC_ROWS):
        for col, (x, w) in enumerate(FUNC_COLS):
            # First row has only four keys; the middle two slots are
            # the D-pad down lobe. Drawing them added two buttons
            # under the down arrow that the original does not have.
            if row == 0 and col in (2, 3):
                continue
            key_path(x, y, w, 40, (20, 18), (8, 7), (10, 6), (10, 6), KEY_DARK)
    for row, y in enumerate(NUM_ROWS):
        for col, (x, w) in enumerate(NUM_COLS):
            fill = KEY_BLUE if (row == 0 and col >= 3) else KEY_GREY
            if fill == KEY_BLUE:
                # Blue DEL/AC mould: small round corners all round
                # (top-left inset only 5px), unlike the grey keys.
                key_path(x, y, w, 57, (10, 10), (8, 7), (12, 12), (12, 12), fill)
            else:
                key_path(x, y, w, 57, (20, 21.5), (10, 9), (13, 9), (13, 9), fill)


def draw_top_legends():
    legend("SHIFT", YELLOW, 80.5, 293, 42)
    legend("ALPHA", PINK, 152, 293, 49)
    text("reg", "MODE", WHITE, 369.5, 293, 17.5, target_w=38)
    legend("SETUP", YELLOW, 413.5, 293, 40)
    text("reg", "ON", WHITE, 466, 293, 17.5, target_w=25)


def draw_calc_row():
    legend("SOLVE", YELLOW, 71.5, 392, 44)
    rect(99, 381.5, 14, 3, PINK)
    rect(99, 386.5, 14, 3, PINK)
    text("serifit", "d", YELLOW, 140, 380, 17, target_w=10)
    rect(131, 381.5, 19, 1.8, YELLOW)
    text("serifit", "dx", YELLOW, 140, 392.5, 16, target_w=17)
    rect(151.5, 376.5, 9, 7, YELLOW)
    circle(176, 379, 2.4, PINK)
    circle(176, 386, 2.4, PINK)
    text("serifitb", "x!", YELLOW, 386, 392, 20, target_w=14)
    box(439, 370, 11, 5, YELLOW, 1.8)
    text("bold", "Σ", YELLOW, 444.5, 386, 16, target_w=10)
    box(439, 386.5, 11, 5, YELLOW, 1.8)
    rect(451, 378, 10, 6, YELLOW)
    box(470, 370, 11, 5, PINK, 1.8)
    text("bold", "Π", PINK, 475.5, 386, 16, target_w=10)
    box(470, 386.5, 11, 5, PINK, 1.8)
    rect(482, 378, 10, 6, PINK)
    key_label("CALC", 82, 425, 49)
    text("serifit", "∫", WHITE, 143, 425, 31, target_w=10.5)
    box(154, 405.5, 8, 7, WHITE, 1.6)
    box(148.5, 419.5, 8, 7, WHITE, 1.6)
    rect(163, 414.5, 16, 8, WHITE)
    text("serifit", "x", WHITE, 387, 425, 32, target_w=17)
    text("reg", "-1", WHITE, 402, 415, 15, target_w=10)
    key_label("log", 453.5, 425, 28)
    rect(470, 416, 7, 9, WHITE)
    box(479, 407.5, 8, 17, WHITE, 1.8)


def draw_sqrt_row():
    rect(51, 444.5, 10, 8, YELLOW)
    box(67, 440, 8.5, 6.5, YELLOW, 1.6)
    rect(62, 448.5, 18, 2, YELLOW)
    box(67, 452.5, 8.5, 6, YELLOW, 1.6)
    legend("÷R", PINK, 101.5, 456, 22, size=17)
    text("bold", "3", YELLOW, 133, 450, 13, target_w=7)
    stroke_path("M131 452h5l4 6 6-13h5", YELLOW, 2.0)
    rect(142, 450, 7.5, 7.5, YELLOW)
    rect(171, 442.5, 11, 3, PINK)
    fill_path("M172.5 447h8l-1 10.5h-6Z", PINK)
    text("serifitb", "x", YELLOW, 212, 458, 21, target_w=13)
    text("bold", "3", YELLOW, 222.5, 450, 13, target_w=6)
    legend("DEC", BLUE, 248.5, 458, 32)
    rect(281, 441.5, 8, 7, YELLOW)
    stroke_path("M284 452h4l4 6 5-12h4", YELLOW, 2.0)
    text("serifitb", "a", YELLOW, 299.5, 458, 16.5, target_w=8)
    legend("HEX", BLUE, 327, 458, 29)
    legend("10", YELLOW, 368.5, 458, 22, size=18)
    rect(381, 441.5, 8, 7, YELLOW)
    legend("BIN", BLUE, 406.5, 458, 24)
    text("serifitb", "e", YELLOW, 439.5, 458, 20, target_w=10)
    rect(446, 441.5, 8, 7, YELLOW)
    legend("OCT", BLUE, 477.5, 458, 34)
    box(75, 469.5, 15, 8, WHITE, 2.2)
    rect(70, 480.5, 24, 2.5, WHITE)
    box(75, 484.5, 15, 9, WHITE, 2.2)
    stroke_path("M146 482h7l5 8 8-17h6", WHITE, 2.4)
    rect(161, 480.5, 11, 10, WHITE)
    text("serifit", "x", WHITE, 235, 491, 34, target_w=19)
    text("reg", "2", WHITE, 246.5, 481, 17, target_w=9)
    text("serifit", "x", WHITE, 309, 491, 34, target_w=19)
    rect(319, 470.5, 9, 9, WHITE)
    key_label("log", 388, 490, 32)
    key_label("ln", 464, 491, 17)


def draw_hyp_row():
    bracket(56, 519, 527.5, 5, PURPLE)
    stroke_path("M71.5 513 64 521.5h8.5", YELLOW, 1.9)
    bracket(78, 519, 527.5, -5, BLUE)
    bracket(90, 519, 527.5, 5, BLUE)
    legend("A", PINK, 101, 523, 11)
    bracket(112, 519, 529.5, -5, BLUE)
    legend("FACT", YELLOW, 143, 523, 33)
    bracket(167, 519, 527.5, 5, BLUE)
    legend("B", PINK, 177.5, 523, 8)
    bracket(188, 519, 529.5, -5, BLUE)
    legend("Abs", YELLOW, 218, 523, 27)
    bracket(243, 519, 527.5, 5, BLUE)
    legend("C", PINK, 254, 523, 11)
    bracket(264, 519, 529.5, -5, BLUE)
    for word, cx, w, letter, lx in (
        ("sin", 290.5, 20, "D", 330.5),
        ("cos", 369.5, 26, "E", 407),
        ("tan", 446, 23, "F", 483.5),
    ):
        legend(word, YELLOW, cx, 523, w, size=17)
        text("bold", "-1", YELLOW, cx + w / 2 + 6, 517, 11, target_w=8)
        bracket(lx - 11, 519, 527.5, 5, BLUE)
        legend(letter, PINK, lx, 523, 9)
        bracket(lx + 11, 519, 529.5, -5, BLUE)
    key_label("(-)", 82, 558, 33, size=30)
    shape(
        f'<circle cx="141" cy="547.5" r="5" fill="none" stroke="{WHITE}" stroke-width="2.2"/>'
    )
    for cx in (154, 167, 177):
        fill_path(f"M{cx - 2.5} 543.5h5l-3 8.5h-2.5Z", WHITE)
    key_label("hyp", 235.5, 555, 36)
    key_label("sin", 311.5, 555, 28)
    key_label("cos", 388, 555, 36)
    key_label("tan", 464, 555, 33)


def draw_rcl_row():
    legend("STO", YELLOW, 83.5, 589, 30)
    fill_path("M151 580.5v5.5h-11v3.5L134 583l6-6.5v4Z", YELLOW)
    text("serifitb", "i", PURPLE, 178.5, 589, 21, target_w=6)
    legend("%", YELLOW, 232.5, 589, 12, size=19)
    fill_path("M290.5 579h6l-3.5 9h-3Z", YELLOW)
    legend("X", PINK, 333, 589, 11, size=18)
    text("serifitb", "a", YELLOW, 360, 589, 19, target_w=8)
    text("serifitb", "b", YELLOW, 370.5, 580, 14, target_w=7)
    rect(364, 581, 13, 1.8, YELLOW)
    text("serifitb", "c", YELLOW, 370.5, 591.5, 14, target_w=7)
    text("bold", "⇔", YELLOW, 384, 589, 22, target_w=14)
    text("serifitb", "d", YELLOW, 397.5, 580, 14, target_w=7)
    rect(391, 581, 13, 1.8, YELLOW)
    text("serifitb", "c", YELLOW, 397.5, 591.5, 14, target_w=7)
    legend("Y", PINK, 413, 589, 11, size=18)
    legend("M-", YELLOW, 449, 589, 21)
    legend("M", PINK, 485.5, 589, 12)
    key_label("RCL", 84.5, 623, 44, size=27)
    key_label("ENG", 158, 623, 49, size=27)
    key_label("(", 235, 624, 7, size=32)
    key_label(")", 311.5, 624, 7, size=32)
    key_label("S", 368.5, 621, 10, size=24)
    text("reg", "⇔", WHITE, 385.5, 621, 30, target_w=23)
    key_label("D", 406, 621, 13, size=24)
    key_label("M+", 464, 623, 35, size=27)


def draw_number_rows():
    for word, cx, w in (
        ("CONST", 90.5, 54), ("CONV", 181.5, 44), ("CLR", 273.5, 28),
        ("INS", 367.5, 24), ("OFF", 457, 31),
    ):
        legend(word, YELLOW, cx, 664, w, size=18)
    for digit, cx in (("7", 92), ("8", 181.5), ("9", 274)):
        text("reg", digit, WHITE, cx, 716, 52, scale_x=0.96)
    text("reg", "DEL", WHITE, 366.5, 709, 34, target_w=54)
    text("reg", "AC", WHITE, 457, 709, 34, target_w=43)

    for word, cx, w, lx, rx in (
        ("MATRIX", 89.5, 48, 60, 119),
        ("VECTOR", 176.5, 44, 151, 213),
        ("VERIFY", 273.5, 50, 246, 301),
    ):
        bracket(lx, 738, 748.5, 5, WHITE)
        legend(word, YELLOW, cx, 744, w)
        bracket(rx, 738, 748.5, -5, WHITE)
    legend("nPr", YELLOW, 343.5, 744, 22)
    legend("GCD", PINK, 383, 744, 33)
    legend("nCr", YELLOW, 437, 744, 25)
    legend("LCM", PINK, 476.5, 744, 30)
    for digit, cx in (("4", 89.5), ("5", 181.5), ("6", 273.5)):
        text("reg", digit, WHITE, cx, 796, 52, scale_x=0.96)
    stroke_path("M354.5 765.5l23 23M377.5 765.5l-23 23", WHITE, 3.4)
    rect(444, 775, 28, 3.5, WHITE)
    circle(457.5, 767.5, 4, WHITE)
    circle(457.5, 786, 4, WHITE)

    bracket(53, 818, 834, 5, WHITE)
    legend("STAT/DIST", YELLOW, 90.5, 824, 65)
    bracket(126, 818, 830.5, -5, WHITE)
    bracket(151.5, 818, 828.5, 5, PURPLE)
    legend("CMPLX", YELLOW, 181.5, 824, 52)
    bracket(211.5, 818, 828.5, -5, PURPLE)
    bracket(250.5, 818, 828.5, 5, BLUE)
    legend("BASE", YELLOW, 273.5, 824, 38)
    bracket(296.5, 818, 828.5, -5, BLUE)
    legend("Pol", YELLOW, 343, 824, 17)
    legend("Int", PINK, 387, 824, 17)
    legend("Rec", YELLOW, 437, 824, 25)
    legend("Intg", PINK, 479, 824, 25)
    for digit, cx in (("1", 88.5), ("2", 181.5), ("3", 273.5)):
        text("reg", digit, WHITE, cx, 876, 52, scale_x=0.96)
    rect(351, 855, 29, 4, WHITE)
    rect(363.5, 843, 4, 28, WHITE)
    rect(444, 855, 28, 4, WHITE)

    legend("Rnd", YELLOW, 89, 904, 27)
    legend("Ran#", YELLOW, 157.5, 904, 34)
    legend("RanInt", PINK, 204, 904, 39)
    text("serifitb", "π", YELLOW, 255.5, 904, 20, target_w=12)
    text("serifitb", "e", PINK, 295.5, 904, 20, target_w=10)
    legend("DRG", YELLOW, 332.5, 904, 32)
    fill_path("M352 892.5l10 5.5-10 5.5Z", YELLOW)
    legend("PreAns", PINK, 389, 904, 49)
    legend("COPY", YELLOW, 458, 904, 41)
    text("reg", "0", WHITE, 89.5, 955, 52, scale_x=0.96)
    circle(181.5, 936.5, 5, WHITE)
    text("reg", "×", WHITE, 252.5, 949, 32, target_w=16)
    text("reg", "10", WHITE, 275.5, 949, 37, target_w=29)
    text("serifit", "x", WHITE, 298, 936, 23, target_w=13)
    text("reg", "Ans", WHITE, 365, 949, 36, target_w=53)
    rect(444, 930, 28, 4, WHITE)
    rect(444, 939, 28, 4, WHITE)


def main():
    draw_body()
    draw_keys()
    draw_top_legends()
    draw_calc_row()
    draw_sqrt_row()
    draw_hyp_row()
    draw_rcl_row()
    draw_number_rows()
    out = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 548 1041" '
        'role="img" aria-label="Scientific calculator">'
    ]
    out.extend(ELEMENTS)
    for color in (WHITE, YELLOW, PINK, BLUE, PURPLE):
        if FILLS[color]:
            out.append(f'<path fill="{color}" d="{"".join(FILLS[color])}"/>')
    out.append("</svg>")
    svg = "\n".join(out) + "\n"
    path = sys.argv[1] if len(sys.argv) > 1 else "body-v8.svg"
    with open(path, "w") as fh:
        fh.write(svg)
    print(path, len(svg), "bytes; <text count:", svg.count("<text"))


if __name__ == "__main__":
    main()