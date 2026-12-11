"""Builds small synthetic exam pages for figure-detection tests."""
import io
import pymupdf
from PIL import Image

A4 = (595, 842)


def new_page(doc=None):
    doc = doc or pymupdf.open()
    page = doc.new_page(width=A4[0], height=A4[1])
    return doc, page


def text(page, x, y, s, size=11):
    page.insert_text((x, y), s, fontsize=size)


def figure(page, rect, curves=True):
    """A simple 'diagram': a frame-less sketch made of lines and a circle."""
    r = pymupdf.Rect(rect)
    sh = page.new_shape()
    sh.draw_line((r.x0, r.y1), (r.x1, r.y0))
    sh.draw_line((r.x0, r.y0 + r.height / 2), (r.x1, r.y0 + r.height / 2))
    sh.draw_line((r.x0 + r.width * 0.3, r.y0), (r.x0 + r.width * 0.3, r.y1))
    if curves:
        sh.draw_circle((r.x0 + r.width / 2, r.y0 + r.height / 2), min(r.width, r.height) / 3)
    sh.finish(color=(0, 0, 0), width=1)
    sh.commit()


def fraction_bar(page, x0, x1, y):
    sh = page.new_shape()
    sh.draw_line((x0, y), (x1, y))
    sh.finish(color=(0, 0, 0), width=0.6)
    sh.commit()


def radical(page, x, y, size=11):
    """Square-root sign drawn as strokes, the way MathType equations appear."""
    sh = page.new_shape()
    sh.draw_polyline([(x, y - size * 0.4), (x + 2, y - size * 0.45), (x + 4, y), (x + 7, y - size), (x + 20, y - size)])
    sh.finish(color=(0, 0, 0), width=0.6)
    sh.commit()


def box(page, rect):
    sh = page.new_shape()
    sh.draw_rect(pymupdf.Rect(rect))
    sh.finish(color=(0, 0, 0), width=0.8)
    sh.commit()


def table(page, x0, y0, cols, rows, cw=120, rh=18):
    sh = page.new_shape()
    for r in range(rows + 1):
        sh.draw_line((x0, y0 + r * rh), (x0 + cols * cw, y0 + r * rh))
    for c in range(cols + 1):
        sh.draw_line((x0 + c * cw, y0), (x0 + c * cw, y0 + rows * rh))
    sh.finish(color=(0, 0, 0), width=0.6)
    sh.commit()
    for r in range(rows):
        for c in range(cols):
            text(page, x0 + c * cw + 4, y0 + r * rh + 13, f"Cell text {r}{c} here")


def padded_raster(page, place_rect, ink_frac, transparent=False):
    """Inserts a mostly-empty image whose visible ink covers only `ink_frac` (x0,y0,x1,y1 in 0..1)."""
    w, h = 600, 200
    img = Image.new("RGBA", (w, h), (255, 255, 255, 0)) if transparent else Image.new("RGB", (w, h), "white")
    fx0, fy0, fx1, fy1 = ink_frac
    for x in range(int(fx0 * w), int(fx1 * w)):
        for y in range(int(fy0 * h), int(fy1 * h)):
            if (x + y) % 7 < 4:
                img.putpixel((x, y), (0, 0, 0, 255) if transparent else (0, 0, 0))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    page.insert_image(pymupdf.Rect(place_rect), stream=buf.getvalue(), keep_proportion=False)


def full_page_scan(page):
    img = Image.new("RGB", (400, 560), "white")
    for x in range(40, 360):
        img.putpixel((x, 100), (0, 0, 0))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    page.insert_image(page.rect, stream=buf.getvalue())


def multi_ink_raster(page, place_rect, ink_fracs):
    """One white image containing several separate ink patches."""
    w, h = 600, 400
    img = Image.new("RGB", (w, h), "white")
    for fx0, fy0, fx1, fy1 in ink_fracs:
        for x in range(int(fx0 * w), int(fx1 * w)):
            for y in range(int(fy0 * h), int(fy1 * h)):
                img.putpixel((x, y), (0, 0, 0))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    page.insert_image(pymupdf.Rect(place_rect), stream=buf.getvalue(), keep_proportion=False)
