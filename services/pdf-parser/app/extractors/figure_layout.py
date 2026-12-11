"""
Finds the figures on a PDF page and decides which question, sub-question and option each belongs to.

Steps for one page:
  1. Read text lines and words: question anchors ("Q.12", "Q12", "Question 12", or "12." at the
     column's left margin), sub-question anchors ("(ix)"), and option labels ("(A)", "(1)", "A)",
     or a bare "A" inside a small drawn box).
  2. Collect figure elements: raster images trimmed to their visible ink, and vector drawings grouped
     into connected components.
  3. Drop vector components that are typography rather than figures: equation strokes (fraction
     bars, radical signs) sitting inline with text, rules and frames, label boxes, and text tables.
  4. Give each element a question / sub-question (reading order, column aware) and an option (from
     option-label zones), then merge elements with the same owner into one figure.
  5. Grow each figure to take in its short text labels.

Everything is geometry on PyMuPDF objects; no LLM calls.
"""
from __future__ import annotations

import io
import re
import statistics
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

try:
    import pymupdf
except ImportError:  # pragma: no cover
    import fitz as pymupdf
from PIL import Image

Rect = pymupdf.Rect

_ROMANS = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "xi", "xii", "xiii", "xiv", "xv",
           "xvi", "xvii", "xviii", "xix", "xx"]
_ROMAN_ALT = "|".join(sorted(_ROMANS, key=len, reverse=True))
Q_PREFIX_RE = re.compile(r"^\s*(?:Q\s*\.?\s*(\d{1,3})|Question\s+(\d{1,3}))(?!\d)", re.I)
NUMBER_DOT_RE = re.compile(r"^\s*(\d{1,3})\s*\.(?=\s|$)")
# Lowercase only: "(ix)" is an AAT sub-question, "(IV)" is a matrix-match list item
SUB_RE = re.compile(rf"^\s*\(({_ROMAN_ALT})\)(?=\s|$|[A-Z‘'\"])")
# E-H / 5-8 are captured only to recognise lists ("(A) ... (E)" in matching questions)
OPTION_WORD_RE = re.compile(r"^\(([A-Ha-h1-8])\)$|^([A-H])\)$|^([A-H])\.$")
BARE_LETTER_RE = re.compile(r"^([A-D])$")
PARAGRAPH_RE = re.compile(r"^\s*(?:PARAGRAPH|Paragraph|PASSAGE|Passage|COMPREHENSION|Comprehension)\b")
_DIGIT_TO_LETTER = {"1": "A", "2": "B", "3": "C", "4": "D", "5": "E", "6": "F", "7": "G", "8": "H"}
OPTION_LETTERS = ("A", "B", "C", "D")

TOP_MARGIN, BOTTOM_MARGIN = 0.055, 0.945


@dataclass
class Marker:
    kind: str                # "question" | "sub" | "option"
    value: object            # int for questions, str for sub-questions and options
    rect: Rect
    column: int
    question: Optional[int] = None
    sub: Optional[str] = None
    style: str = ""          # option labels: "letter" or "digit" (a numbered list is not lettered options)


@dataclass
class Element:
    rect: Rect
    kind: str                # "raster" | "vector"
    items: int = 0
    curves: int = 0
    question: Optional[int] = None
    sub: Optional[str] = None
    option: Optional[str] = None
    source: Optional[int] = None   # index of the embedded image a raster element comes from, if unique


@dataclass
class PageFigure:
    rect: Rect
    kind: str
    question: Optional[int]
    sub: Optional[str]
    option: Optional[str]
    context: str = ""


@dataclass
class PageResult:
    figures: List[PageFigure] = field(default_factory=list)
    markers: List[Marker] = field(default_factory=list)
    scanned: bool = False
    last_question: Optional[int] = None
    last_sub: Optional[str] = None
    # Printed answers ("Answer: A, C") with the question that owns them in reading order
    answers: List[Tuple[Optional[int], str]] = field(default_factory=list)


# --------------------------------------------------------------------------------------------
# Text: lines, words, markers
# --------------------------------------------------------------------------------------------

@dataclass
class _Line:
    rect: Rect
    text: str
    size: float


def _read_lines(page) -> List[_Line]:
    lines = []
    for b in page.get_text("dict").get("blocks", []):
        if b.get("type") != 0:
            continue
        for l in b.get("lines", []):
            spans = [s for s in l.get("spans", []) if s.get("text", "").strip()]
            if not spans:
                continue
            r = Rect(spans[0]["bbox"])
            for s in spans[1:]:
                r |= Rect(s["bbox"])
            lines.append(_Line(r, "".join(s["text"] for s in spans).strip(), max(s.get("size", 10) for s in spans)))
    return lines


def _in_body(rect: Rect, ph: float) -> bool:
    return rect.y1 > ph * TOP_MARGIN and rect.y0 < ph * BOTTOM_MARGIN


class _Columns:
    def __init__(self, two: bool, mid: float, lefts: Tuple[float, float], right_edge: float):
        self.two, self.mid, self.lefts, self.right_edge = two, mid, lefts, right_edge

    def of(self, rect: Rect) -> int:
        return 1 if self.two and (rect.x0 + rect.x1) / 2 >= self.mid else 0

    def left(self, col: int) -> float:
        return self.lefts[col]

    def right(self, col: int) -> float:
        return self.mid if (self.two and col == 0) else self.right_edge


def _left_margin(xs: List[float], fallback: float) -> float:
    if not xs:
        return fallback
    xs = sorted(xs)
    return xs[max(0, int(len(xs) * 0.05) - 1)]


def _detect_columns(lines: List[_Line], pw: float) -> _Columns:
    mid = pw / 2
    left_only = [l for l in lines if l.rect.x1 < mid + 5]
    right_only = [l for l in lines if l.rect.x0 > mid - 5]
    spanning = [l for l in lines if l.rect.x0 < mid - 20 and l.rect.x1 > mid + 20]
    q_left = any(Q_PREFIX_RE.match(l.text) for l in left_only)
    q_right = any(Q_PREFIX_RE.match(l.text) or NUMBER_DOT_RE.match(l.text) for l in right_only
                  if l.rect.x0 < mid + 60)
    two = (len(left_only) >= 5 and len(right_only) >= 5 and q_left and q_right
           and len(spanning) <= 0.25 * (len(left_only) + len(right_only)))
    right_edge = max(max((l.rect.x1 for l in lines), default=pw), pw * 0.94)
    if two:
        lefts = (_left_margin([l.rect.x0 for l in left_only], 0), _left_margin([l.rect.x0 for l in right_only], mid))
    else:
        lm = _left_margin([l.rect.x0 for l in lines], 0)
        lefts = (lm, lm)
    return _Columns(two, mid, lefts, right_edge)


def _small_boxes(drawings) -> List[Rect]:
    out = []
    for d in drawings:
        r = d["rect"]
        if 8 <= r.width <= 45 and 8 <= r.height <= 45 and all(it[0] in ("re", "qu", "l") for it in d["items"]):
            out.append(Rect(r))
    return out


def _find_markers(page, lines: List[_Line], cols: _Columns, boxes: List[Rect]) -> List[Marker]:
    ph = page.rect.height
    markers: List[Marker] = []
    q_prefixed, q_numbered = [], []
    for l in lines:
        if not _in_body(l.rect, ph):
            continue
        col = cols.of(l.rect)
        indent = l.rect.x0 - cols.left(col)
        m = Q_PREFIX_RE.match(l.text)
        if m and indent <= 45:
            q_prefixed.append(Marker("question", int(m.group(1) or m.group(2)), Rect(l.rect.x0, l.rect.y0, l.rect.x0 + 3 * l.size, l.rect.y1), col))
            continue
        m = NUMBER_DOT_RE.match(l.text)
        if m and indent <= 15 and 0 < int(m.group(1)) <= 200:
            q_numbered.append(Marker("question", int(m.group(1)), Rect(l.rect.x0, l.rect.y0, l.rect.x0 + 2 * l.size, l.rect.y1), col))
            continue
        if PARAGRAPH_RE.match(l.text):
            markers.append(Marker("paragraph", l.text[:40], Rect(l.rect), col))
            continue
        m = SUB_RE.match(l.text)
        if m and indent <= 70:
            markers.append(Marker("sub", m.group(1).lower(), Rect(l.rect.x0, l.rect.y0, l.rect.x0 + 2.5 * l.size, l.rect.y1), col))
    markers.extend(q_prefixed if q_prefixed else q_numbered)

    # Option labels from words, so several labels on one line are all found
    words = page.get_text("words")
    prev_x1: Dict[Tuple[int, int], float] = {}
    for w in sorted(words, key=lambda w: (w[5], w[6], w[7])):
        x0, y0, x1, y1, txt, bno, lno, wno = w[:8]
        r = Rect(x0, y0, x1, y1)
        key = (bno, lno)
        gap = x0 - prev_x1.get(key, -1e9)
        prev_x1[key] = x1
        if not _in_body(r, ph):
            continue
        size = max(r.height, 6)
        m = OPTION_WORD_RE.match(txt)
        if m and (wno == 0 or gap >= 1.2 * size):
            raw = (m.group(1) or m.group(2) or m.group(3)).upper()
            markers.append(Marker("option", _DIGIT_TO_LETTER.get(raw, raw), r, cols.of(r),
                                  style="digit" if raw.isdigit() else "letter"))
            continue
        m = BARE_LETTER_RE.match(txt)
        if m:
            c = Point = pymupdf.Point((x0 + x1) / 2, (y0 + y1) / 2)
            if any(b.contains(c) for b in boxes):
                markers.append(Marker("option", m.group(1), r, cols.of(r), style="letter"))
    return markers


def _reading_key(rect: Rect, col: int) -> Tuple[int, float, float]:
    return (col, round(rect.y0, 1), rect.x0)


def _owner(rect: Rect, col: int, questions: List[Marker], subs: List[Marker],
           carry_q: Optional[int], carry_sub: Optional[str],
           paragraphs: Optional[List[Marker]] = None) -> Tuple[Optional[int], Optional[str]]:
    """
    Question (and sub-question) that precedes `rect` in reading order. Content under a
    "PARAGRAPH"/"Passage" heading belongs to the question that follows the heading.
    """
    cy = (rect.y0 + rect.y1) / 2
    key = (col, cy)

    def precedes(m: Marker) -> bool:
        return (m.column, m.rect.y0 - 4) <= key

    para_before = [m for m in (paragraphs or []) if precedes(m)]
    q_before = [m for m in questions if precedes(m)]
    if para_before:
        para = max(para_before, key=lambda m: (m.column, m.rect.y0))
        last_q = max(q_before, key=lambda m: (m.column, m.rect.y0)) if q_before else None
        if last_q is None or (para.column, para.rect.y0) > (last_q.column, last_q.rect.y0):
            after = [m for m in questions if (m.column, m.rect.y0) > (para.column, para.rect.y0)]
            nxt = min(after, key=lambda m: (m.column, m.rect.y0)) if after else None
            return (nxt.value if nxt else None), None

    if q_before:
        q_marker = max(q_before, key=lambda m: (m.column, m.rect.y0))
        q = q_marker.value
        start = (q_marker.column, q_marker.rect.y0 - 4)
    else:
        q_marker, q, start = None, carry_q, (-1, -1e9)
    sub_before = [m for m in subs if precedes(m) and (m.column, m.rect.y0) >= start]
    if sub_before:
        sub = max(sub_before, key=lambda m: (m.column, m.rect.y0)).value
    else:
        sub = carry_sub if q_marker is None else None
    return q, sub


# --------------------------------------------------------------------------------------------
# Figure elements
# --------------------------------------------------------------------------------------------

def _raster_blobs(page, image_rects: List[Rect], erase_rects: List[Rect], dpi: int = 48) -> List[Rect]:
    """
    Visible raster figures, found from the rendered page rather than image boxes: image boxes can be
    padded, clipped, stacked or extend off the page (AAT papers place a strip of five shapes and clip
    to one). Text and non-figure strokes are painted out, then dark pixels inside image areas are
    grouped into connected blobs.
    """
    if not image_rects:
        return []
    from PIL import ImageDraw
    scale = dpi / 72.0
    pix = page.get_pixmap(dpi=dpi, colorspace=pymupdf.csGRAY, alpha=False)
    img = Image.frombytes("L", (pix.width, pix.height), pix.samples)
    draw = ImageDraw.Draw(img)
    for r in erase_rects:
        draw.rectangle([r.x0 * scale - 1, r.y0 * scale - 1, r.x1 * scale + 1, r.y1 * scale + 1], fill=255)
    allowed = Image.new("L", img.size, 0)
    adraw = ImageDraw.Draw(allowed)
    for r in image_rects:
        adraw.rectangle([r.x0 * scale, r.y0 * scale, r.x1 * scale, r.y1 * scale], fill=255)
    w, h = img.size
    # 230: light-grey line art (drawing grids, faint diagrams) still counts as ink
    dark = bytearray(1 if (v < 230 and a) else 0 for v, a in zip(img.tobytes(), allowed.tobytes()))
    seen = bytearray(w * h)
    boxes = []
    for start in range(w * h):
        if not dark[start] or seen[start]:
            continue
        stack = [start]
        seen[start] = 1
        x0 = x1 = start % w
        y0 = y1 = start // w
        count = 0
        while stack:
            i = stack.pop()
            count += 1
            x, y = i % w, i // w
            if x < x0: x0 = x
            if x > x1: x1 = x
            if y < y0: y0 = y
            if y > y1: y1 = y
            for dy in (-1, 0, 1):
                ny = y + dy
                if ny < 0 or ny >= h:
                    continue
                for dx in (-1, 0, 1):
                    nx = x + dx
                    if 0 <= nx < w:
                        j = ny * w + nx
                        if dark[j] and not seen[j]:
                            seen[j] = 1
                            stack.append(j)
        if count >= 4:
            boxes.append(Rect(x0 / scale, y0 / scale, (x1 + 1) / scale, (y1 + 1) / scale))
    return boxes


class _UF:
    def __init__(self, n):
        self.p = list(range(n))

    def find(self, i):
        while self.p[i] != i:
            self.p[i] = self.p[self.p[i]]
            i = self.p[i]
        return i

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.p[ra] = rb


def _cluster(rects: List[Rect], gap: float, can_join=None) -> List[List[int]]:
    """Groups rectangles that touch when grown by `gap` (sweep over x; plain floats for speed)."""
    boxes = [(r.x0, r.y0, r.x1, r.y1) for r in rects]
    uf = _UF(len(boxes))
    order = sorted(range(len(boxes)), key=lambda i: boxes[i][0])
    for pos, i in enumerate(order):
        x0, y0, x1, y1 = boxes[i]
        gx1, gy0, gy1 = x1 + gap, y0 - gap, y1 + gap
        for j in order[pos + 1:]:
            bx0, by0, bx1, by1 = boxes[j]
            if bx0 > gx1:
                break
            if by0 <= gy1 and by1 >= gy0 and bx1 >= x0 - gap and (can_join is None or can_join(i, j)):
                uf.union(i, j)
    groups: Dict[int, List[int]] = {}
    for i in range(len(boxes)):
        groups.setdefault(uf.find(i), []).append(i)
    return list(groups.values())


@dataclass
class _Component:
    rect: Rect
    items: int
    curves: int
    diagonals: int
    rect_items: int
    lines: int
    pieces: List[Rect] = field(default_factory=list)


def _item_pieces(d) -> List[Tuple[Rect, str]]:
    """
    Geometry of one drawing as small pieces. An outlined rectangle becomes its four edges, so a
    frame drawn around a question does not swallow the figure inside it when clustering.
    """
    pieces: List[Tuple[Rect, str]] = []
    stroke_only = d.get("fill") is None
    for it in d.get("items", []):
        op = it[0]
        if op == "l":
            p1, p2 = it[1], it[2]
            r = Rect(min(p1.x, p2.x), min(p1.y, p2.y), max(p1.x, p2.x), max(p1.y, p2.y))
            kind = "diag" if abs(p1.x - p2.x) > 1 and abs(p1.y - p2.y) > 1 else "line"
            pieces.append((r, kind))
        elif op == "c":
            pts = it[1:5]
            pieces.append((Rect(min(p.x for p in pts), min(p.y for p in pts), max(p.x for p in pts), max(p.y for p in pts)), "curve"))
        elif op in ("re", "qu"):
            r = Rect(it[1]) if op == "re" else it[1].rect
            if stroke_only and r.width > 6 and r.height > 6:
                for e in (Rect(r.x0, r.y0, r.x1, r.y0), Rect(r.x0, r.y1, r.x1, r.y1),
                          Rect(r.x0, r.y0, r.x0, r.y1), Rect(r.x1, r.y0, r.x1, r.y1)):
                    pieces.append((e, "rect"))
            else:
                pieces.append((r, "rect"))
    return pieces


def _vector_components(page, drawings) -> List[_Component]:
    pw, ph = page.rect.width, page.rect.height
    pieces: List[Tuple[Rect, str]] = []
    for d in drawings:
        r = Rect(d["rect"])
        if not _in_body(r, ph) or (r.width > pw * 0.92 and r.height > ph * 0.5):
            continue
        if d.get("fill") in ((1, 1, 1), (1.0, 1.0, 1.0)) and not d.get("color"):
            continue  # white background patches
        pieces.extend(_item_pieces(d))
    rects = [p[0] for p in pieces]
    comps = []
    for group in _cluster(rects, gap=3):
        # Float bbox: PyMuPDF's `|=` ignores zero-width/height rects, which would drop hairlines (axes, arrows, frame edges)
        counts = {"curve": 0, "diag": 0, "line": 0, "rect": 0}
        for i in group:
            counts[pieces[i][1]] += 1
        bb = Rect(min(rects[i].x0 for i in group), min(rects[i].y0 for i in group),
                  max(rects[i].x1 for i in group), max(rects[i].y1 for i in group))
        comps.append(_Component(
            rect=bb,
            items=len(group),
            curves=counts["curve"],
            diagonals=counts["diag"],
            rect_items=counts["rect"],
            lines=counts["line"] + counts["diag"] + (counts["rect"] if counts["rect"] >= 4 else 0),
            pieces=[rects[i] for i in group],
        ))
    return comps


def _classify(comp: _Component, lines: List[_Line], words, body: float) -> str:
    """'figure' for real graphics; otherwise why it is dropped (or 'thin' for attachable strokes)."""
    r = comp.rect
    if (r.width < 1.6 or r.height < 1.6) and comp.curves == 0:
        return "thin"
    inside_words = [w for w in words if r.contains(pymupdf.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2))]
    if comp.curves == 0 and r.height <= 3.5 * body:
        same_band = any(
            l.rect.y0 < r.y1 and l.rect.y1 > r.y0 and not r.contains(l.rect)
            and (0 <= r.x0 - l.rect.x1 <= 25 or 0 <= l.rect.x0 - r.x1 <= 25 or l.rect.intersects(r))
            for l in lines
        )
        # Short strokes next to text (fraction bars, radicals) are equations; taller ones only when
        # they also wrap text (a radical over a fraction) and sit inline with the sentence.
        if r.height <= 1.9 * body and (same_band or inside_words):
            return "math"
        if same_band and inside_words and r.width <= 12 * body:
            return "math"
        if same_band and r.width <= 1.3 * body:
            return "math"   # the tall stroke of a radical / big bracket / integral sign
    box_like = comp.curves == 0 and comp.diagonals == 0 and (comp.rect_items >= 1 or comp.lines <= 4)
    if box_like and (inside_words or (r.width <= 26 and r.height <= 26)):
        return "box"
    if comp.curves == 0 and comp.diagonals == 0 and comp.lines >= 4 and len(inside_words) >= 6:
        return "table"
    return "figure"


def _is_inline_icon(r: Rect, lines: List[_Line], body: float) -> bool:
    """A small picture sitting between words of a sentence (e.g. a tick mark in the instructions)."""
    if r.height > 2.4 * body or r.width > 6 * body:
        return False
    band = [l.rect for l in lines if l.rect.y0 < r.y1 and l.rect.y1 > r.y0]
    left = any(0 <= r.x0 - lr.x1 <= 20 or (lr.x0 < r.x0 and lr.x1 > r.x0) for lr in band)
    right = any(0 <= lr.x0 - r.x1 <= 20 or (lr.x0 < r.x1 and lr.x1 > r.x1) for lr in band)
    return left and right


# --------------------------------------------------------------------------------------------
# Options
# --------------------------------------------------------------------------------------------

@dataclass
class _OptionSlot:
    marker: Marker
    x_lo: float
    x_hi: float
    row_top: float
    row_bottom: float
    leading: bool          # content to the right of / below the label (vs. content above it)
    max_gap: float


def _option_slots(labels: List[Marker], elements: List[Element], words, cols: _Columns) -> List[_OptionSlot]:
    """Horizontal slot and row geometry for each option label of one question / sub-question."""
    if not labels:
        return []
    labels = sorted(labels, key=lambda m: (m.rect.y0, m.rect.x0))
    rows: List[List[Marker]] = []
    for m in labels:
        cy = (m.rect.y0 + m.rect.y1) / 2
        for row in rows:
            ry = statistics.mean((x.rect.y0 + x.rect.y1) / 2 for x in row)
            if abs(cy - ry) <= max(10.0, m.rect.height * 1.6):
                row.append(m)
                break
        else:
            rows.append([m])
    for row in rows:
        row.sort(key=lambda m: m.rect.x0)
    tops = [min(m.rect.y0 for m in row) for row in rows]
    spacing = statistics.median([b - a for a, b in zip(tops, tops[1:])]) if len(rows) > 1 else 100.0

    # One layout per question. If figures extend below the last row of labels, labels lead their
    # content (JEE Main "(1) [image]", AAT boxed letters). If nothing follows the last row, each
    # label sits under its content (JEE Advanced chemistry rows ending in "(A)").
    last_bottom = max(m.rect.y1 for m in rows[-1])
    last_x_lo = min(m.rect.x0 for m in rows[-1]) - 8
    leading = any(
        e.rect.y1 > last_bottom + 4 and e.rect.y0 <= last_bottom + spacing and e.rect.x1 >= last_x_lo
        for e in elements
    )
    # Text options ("A  1-Elliptical, 2-Parabolic") also lead: the option is to the right of the label
    followed_by_text = sum(
        any(m.rect.x1 - 1 <= w[0] <= m.rect.x1 + 90 and w[1] < m.rect.y1 and w[3] > m.rect.y0
            and not OPTION_WORD_RE.match(w[4]) for w in words)
        for m in labels
    )
    leading = leading or followed_by_text * 2 > len(labels)

    slots = []
    for row in rows:
        top, bottom = min(m.rect.y0 for m in row), max(m.rect.y1 for m in row)
        for k, m in enumerate(row):
            x_hi = (row[k + 1].rect.x0 - 2) if k + 1 < len(row) else cols.right(m.column) + 5
            slots.append(_OptionSlot(m, m.rect.x0 - 8, x_hi, top, bottom, leading, max(20.0, 0.6 * spacing)))
    return slots


def _assign_option(e: Element, slots: List[_OptionSlot], col: int) -> Optional[str]:
    """
    The option a figure belongs to: the label whose row it overlaps (or is nearest to) within that
    label's horizontal slot. A figure lying entirely above a label that leads its content (stem
    figure above "(1)") or entirely below a label whose content sits above it is not that option.
    """
    cx = (e.rect.x0 + e.rect.x1) / 2
    best = None
    for sl in slots:
        if sl.marker.column != col or not (sl.x_lo <= cx <= sl.x_hi):
            continue
        if sl.leading and e.rect.y1 < sl.row_top - 2:
            continue
        if not sl.leading and e.rect.y0 > sl.row_bottom + 10:
            continue
        gap = max(0.0, sl.row_top - e.rect.y1, e.rect.y0 - sl.row_bottom)
        if gap > sl.max_gap:
            continue
        centre_dy = abs((e.rect.y0 + e.rect.y1) / 2 - (sl.row_top + sl.row_bottom) / 2)
        score = (gap, centre_dy)
        if best is None or score < best[0]:
            best = (score, sl.marker.value)
    return best[1] if best else None


def _label_between(a: Rect, b: Rect, labels: List[Rect]) -> bool:
    """True when an option/question label sits in the gap between two elements (they are separate items)."""
    top, bottom = (a, b) if a.y1 <= b.y0 else (b, a)
    left, right = (a, b) if a.x1 <= b.x0 else (b, a)
    for l in labels:
        cy, cx = (l.y0 + l.y1) / 2, (l.x0 + l.x1) / 2
        if top.y1 <= cy <= bottom.y0 and min(a.x0, b.x0) - 80 <= cx <= max(a.x1, b.x1):
            return True
        if left.x1 <= cx <= right.x0 and l.y0 < max(a.y1, b.y1) and l.y1 > min(a.y0, b.y0):
            return True
    return False


# --------------------------------------------------------------------------------------------
# Page analysis
# --------------------------------------------------------------------------------------------

ANSWER_LINE_RE = re.compile(r"^\s*(?:Correct\s+)?(?:Answer|Ans)s?\s*[.:\-]\s*(\S.{0,30}?)\s*$", re.I)


def analyze_page(page, carry_question: Optional[int] = None, carry_sub: Optional[str] = None) -> PageResult:
    pw, ph = page.rect.width, page.rect.height
    page_area = pw * ph
    lines = _read_lines(page)
    text_chars = sum(len(l.text) for l in lines)
    images = [i for i in page.get_image_info(xrefs=True) if i.get("bbox")]

    # Scanned page: no text layer, one picture covering the page
    if text_chars < 20 and any(Rect(i["bbox"]).get_area() > 0.6 * page_area for i in images):
        return PageResult(scanned=True, last_question=carry_question, last_sub=carry_sub)

    drawings = page.get_drawings()
    words = [w for w in page.get_text("words") if _in_body(Rect(w[:4]), ph)]
    body = statistics.median([l.size for l in lines]) if lines else 10.0
    cols = _detect_columns([l for l in lines if _in_body(l.rect, ph)], pw)
    markers = _find_markers(page, lines, cols, _small_boxes(drawings))
    questions = [m for m in markers if m.kind == "question"]
    subs = [m for m in markers if m.kind == "sub"]
    paragraphs = [m for m in markers if m.kind == "paragraph"]
    for m in markers:
        if m.kind == "option":
            m.question, m.sub = _owner(m.rect, m.column, questions, subs, carry_question, carry_sub, paragraphs)
    answers: List[Tuple[Optional[int], str]] = []
    for l in lines:
        am = ANSWER_LINE_RE.match(l.text)
        if am and _in_body(l.rect, ph):
            q_owner, _ = _owner(l.rect, cols.of(l.rect), questions, subs, carry_question, carry_sub)
            answers.append((q_owner, am.group(1)))

    # 1. Elements: vector components first, so non-figure strokes can be painted out of the raster pass
    elements: List[Element] = []
    attachable: List[Rect] = []
    erase: List[Rect] = [Rect(w[:4]) for w in words]
    for comp in _vector_components(page, drawings):
        kind = _classify(comp, lines, words, body)
        if kind == "figure":
            elements.append(Element(comp.rect, "vector", comp.items, comp.curves))
        else:
            # Erase the strokes themselves, not the bbox: a frame's bbox covers the figure inside it
            erase.extend(comp.pieces if kind in ("box", "table") else [comp.rect])
            # Thin strokes (incl. a lone "math" bar, which may be a reaction arrow) join a figure they touch
            if kind == "thin" or (kind == "math" and min(comp.rect.width, comp.rect.height) < 4.5):
                # Give hairlines some thickness: PyMuPDF treats empty rects as non-intersecting and drops them in unions
                attachable.append(comp.rect + (-0.5, -0.5, 0.5, 0.5))

    image_rects = []
    for info in images:
        bbox = Rect(info["bbox"]) & page.rect
        if bbox.is_empty or bbox.width < 12 or bbox.height < 12 or not _in_body(bbox, ph):
            continue
        if bbox.get_area() > 0.85 * page_area:
            continue  # page background / watermark
        image_rects.append(bbox)
    # Blobs that lie in exactly one embedded image belong together (one image = one figure, even if
    # its ink is in separate pieces); blobs covered by several overlapping images stay separate.
    raw_blobs = _raster_blobs(page, image_rects, erase)
    blob_src: List[Optional[int]] = []
    for blob in raw_blobs:
        c = pymupdf.Point((blob.x0 + blob.x1) / 2, (blob.y0 + blob.y1) / 2)
        owners = [i for i, r in enumerate(image_rects) if r.contains(c)]
        blob_src.append(owners[0] if len(owners) == 1 else None)
    by_source: Dict[Optional[int], List[Rect]] = {}
    # Nearby pieces of ink join only when they come from the same image (two option images 5pt apart stay apart)
    for group in _cluster(raw_blobs, gap=5, can_join=lambda i, j: blob_src[i] == blob_src[j]):
        r = Rect(raw_blobs[group[0]])
        for i in group[1:]:
            r |= raw_blobs[i]
        by_source.setdefault(blob_src[group[0]], []).append(r)
    raster_candidates: List[Tuple[Rect, Optional[int]]] = []
    for src, blobs in by_source.items():
        if src is None:
            raster_candidates.extend((b, None) for b in blobs)
        else:
            r = Rect(blobs[0])
            for b in blobs[1:]:
                r |= b
            raster_candidates.append((r, src))
    for blob, src in raster_candidates:
        if blob.width < 18 or blob.height < 14 or not _in_body(blob, ph):
            continue
        if _is_inline_icon(blob, lines, body):
            continue
        elements.append(Element(blob, "raster", source=src))

    # Overlapping elements (labels drawn over a raster, touching strokes) are one element
    def different_images(a: Element, b: Element) -> bool:
        return a.kind == b.kind == "raster" and a.source is not None and b.source is not None and a.source != b.source

    merged: List[Element] = []
    # (5pt: bond fragments and substituent labels of one molecule; strokes drawn over a raster)
    for group in _cluster([e.rect for e in elements], gap=5,
                          can_join=lambda i, j: not different_images(elements[i], elements[j])):
        r = Rect(elements[group[0]].rect)
        for i in group[1:]:
            r |= elements[i].rect
        kinds = {elements[i].kind for i in group}
        sources = {elements[i].source for i in group if elements[i].source is not None}
        merged.append(Element(r, "raster" if "raster" in kinds else "vector",
                              sum(elements[i].items for i in group), sum(elements[i].curves for i in group),
                              source=sources.pop() if len(sources) == 1 else None))
    elements = merged

    # 2. Owners
    for e in elements:
        col = cols.of(e.rect)
        e.question, e.sub = _owner(e.rect, col, questions, subs, carry_question, carry_sub, paragraphs)
    by_owner: Dict[Tuple, List[Marker]] = {}
    for m in markers:
        if m.kind == "option":
            by_owner.setdefault((m.question, m.sub, m.style), []).append(m)
    for (q_owner, sub_owner, _style), labels in by_owner.items():
        owner = (q_owner, sub_owner)
        values = {m.value for m in labels}
        if len(values) < 2 or not values <= set(OPTION_LETTERS):
            continue  # a lone "(A)", or "(A)...(E)", is a list (matching questions), not answer options
        owned = [e for e in elements if (e.question, e.sub) == owner]
        slots = _option_slots(labels, owned, words, cols)
        for e in owned:
            opt = _assign_option(e, slots, cols.of(e.rect))
            if opt is not None:
                e.option = opt

    # 3. Merge into figures
    option_labels = [m.rect for m in markers if m.kind in ("option", "question", "sub")]
    item_labels = [m for m in markers if m.kind == "option"]

    def beside_label(e: Element) -> Optional[int]:
        """Index of the list/option label sitting just left of an element on the same row, if any."""
        best = None
        for k, m in enumerate(item_labels):
            if m.rect.x1 <= e.rect.x0 + 4 and e.rect.x0 - m.rect.x1 <= 120 \
                    and m.rect.y0 < e.rect.y1 + 6 and m.rect.y1 > e.rect.y0 - 6:
                d = e.rect.x0 - m.rect.x1
                if best is None or d < best[0]:
                    best = (d, k)
        return best[1] if best else None
    figures: List[PageFigure] = []
    groups: Dict[Tuple, List[Element]] = {}
    for e in elements:
        groups.setdefault((e.question, e.sub, e.option, cols.of(e.rect)), []).append(e)
    for (q, sub, opt, _col), els in groups.items():
        if opt is not None:
            clusters = [list(range(len(els)))]
        else:
            beside = [beside_label(e) for e in els]
            clusters = _cluster([e.rect for e in els], gap=28,
                                can_join=lambda i, j, els=els, beside=beside: not different_images(els[i], els[j])
                                and not _label_between(els[i].rect, els[j].rect, option_labels)
                                and not (beside[i] is not None and beside[j] is not None and beside[i] != beside[j]))
        for cl in clusters:
            r = Rect(els[cl[0]].rect)
            for i in cl[1:]:
                r |= els[i].rect
            kinds = {els[i].kind for i in cl}
            items = sum(els[i].items for i in cl)
            curves = sum(els[i].curves for i in cl)
            if "raster" not in kinds and items < 6 and curves == 0:
                continue
            figures.append(PageFigure(r, "raster" if "raster" in kinds else "vector", q, sub, opt))

    # 4. Grow figures over their thin strokes and short text labels
    marker_rects = [m.rect for m in markers]
    long_line_rects = [l.rect for l in lines if l.rect.width > 0.4 * (cols.right(cols.of(l.rect)) - cols.left(cols.of(l.rect)))]
    for f in figures:
        # Grow until stable: a reaction scheme is structure -> "P" -> arrow -> "Q" -> arrow -> "R"
        for _ in range(8):
            before = Rect(f.rect)
            grown = f.rect + (-6, -6, 6, 6)
            label_reach = f.rect + (-14, -14, 14, 14)
            for a in attachable:
                small = a.width < 80 and a.height < 80
                arrow = min(a.width, a.height) < 5.5 and max(a.width, a.height) < 160   # reaction / process arrow
                if grown.contains(a) or (grown.intersects(a) and small) or (arrow and label_reach.intersects(a)):
                    f.rect |= a
            for w in words:
                wr = Rect(w[:4])
                near = label_reach.intersects(wr) if len(w[4]) <= 3 else grown.intersects(wr)
                if not near or len(w[4]) > 25:
                    continue
                if any(mr.intersects(wr) for mr in marker_rects):
                    continue
                if any(lr.intersects(wr) for lr in long_line_rects) and not f.rect.contains(wr):
                    continue
                f.rect |= wr
            if f.rect == before:
                break
        f.rect &= page.rect
    figures = [f for f in figures if f.rect.width >= 18 and f.rect.height >= 14]

    # 5. Context: the nearest text line above the figure in its column
    for f in figures:
        col = cols.of(f.rect)
        above = [l for l in lines if cols.of(l.rect) == col and l.rect.y1 <= f.rect.y0 + 2 and f.rect.y0 - l.rect.y1 < 80 and len(l.text) > 8]
        if above:
            f.context = max(above, key=lambda l: l.rect.y1).text[:60]

    figures.sort(key=lambda f: _reading_key(f.rect, cols.of(f.rect)))
    ordered_q = sorted(questions, key=lambda m: (m.column, m.rect.y0))
    last_q = ordered_q[-1].value if ordered_q else carry_question
    if ordered_q:
        last_start = (ordered_q[-1].column, ordered_q[-1].rect.y0)
        later_subs = [m for m in subs if (m.column, m.rect.y0) >= last_start]
        last_sub = max(later_subs, key=lambda m: (m.column, m.rect.y0)).value if later_subs else None
    else:
        last_sub = max(subs, key=lambda m: (m.column, m.rect.y0)).value if subs else carry_sub
    return PageResult(figures=figures, markers=markers, scanned=False, last_question=last_q, last_sub=last_sub,
                      answers=answers)
