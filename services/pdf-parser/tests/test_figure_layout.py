"""Figure detection and question/option assignment on synthetic pages."""
import pymupdf
from app.extractors.figure_layout import analyze_page
from tests.pdf_builder import new_page, text, figure, fraction_bar, radical, box, table, padded_raster, full_page_scan, multi_ink_raster


def keys(result):
    return sorted(((f.question, f.sub, f.option) for f in result.figures),
                  key=lambda k: tuple("" if v is None else str(v) for v in k))


def test_equation_strokes_inline_with_text_are_not_figures():
    doc, page = new_page()
    text(page, 60, 100, "Q.1")
    text(page, 95, 100, "Let f(x) = ")
    fraction_bar(page, 160, 190, 97)          # fraction bar inside the sentence
    text(page, 165, 92, "1", 8); text(page, 165, 107, "n", 8)
    text(page, 200, 100, "and g(x) = ")
    radical(page, 262, 100)                    # square-root strokes inline
    text(page, 285, 100, "x + 1 for all x.")
    res = analyze_page(page)
    assert res.figures == []


def test_stem_figure_belongs_to_question_above_it():
    doc, page = new_page()
    text(page, 60, 100, "Q.1"); text(page, 95, 100, "A block slides down the incline shown in the figure.")
    figure(page, (200, 120, 360, 230))
    text(page, 60, 300, "Q.2"); text(page, 95, 300, "Find the speed.")
    res = analyze_page(page)
    assert keys(res) == [(1, None, None)]


def test_boxed_option_labels_in_a_grid_aat_style():
    doc, page = new_page()
    text(page, 84, 80, "(ix)"); text(page, 110, 80, "Which figure shows the locus of the point?")
    text(page, 60, 60, "Q.1"); text(page, 95, 60, "Answer the following.")
    figure(page, (230, 95, 360, 200))                  # stem figure
    for lbl, (bx, by), fig in [
        ("A", (110, 300), (150, 260, 250, 350)),
        ("B", (330, 300), (370, 260, 470, 350)),
        ("C", (110, 420), (150, 380, 250, 470)),
        ("D", (330, 420), (370, 380, 470, 470)),
    ]:
        box(page, (bx - 4, by - 12, bx + 12, by + 4))
        text(page, bx, by, lbl)
        figure(page, fig)
    res = analyze_page(page)
    assert keys(res) == [(1, "ix", None), (1, "ix", "A"), (1, "ix", "B"), (1, "ix", "C"), (1, "ix", "D")]


def test_trailing_option_labels_chemistry_style():
    """JEE Advanced chemistry: a row of structures, then '(A)' at the bottom-left of that row."""
    doc, page = new_page()
    text(page, 65, 60, "Q.3"); text(page, 99, 60, "Consider the reaction scheme and choose the correct option(s).")
    figure(page, (120, 80, 420, 150))                  # the reaction scheme (stem)
    rows = [("A", 260), ("B", 370), ("C", 480), ("D", 590)]
    for lbl, y in rows:
        for x in (122, 200, 280):
            figure(page, (x, y, x + 55, y + 55))
        text(page, 99, y + 80, f"({lbl})")
    res = analyze_page(page)
    assert keys(res) == [(3, None, None), (3, None, "A"), (3, None, "B"), (3, None, "C"), (3, None, "D")]


def test_leading_option_labels_with_figures_to_their_right_main_style():
    doc, page = new_page()
    text(page, 60, 60, "Q46."); text(page, 95, 60, "Which compound undergoes the fastest SN2 reaction?")
    for i, y in enumerate((100, 190, 280, 370), start=1):
        text(page, 80, y + 20, f"({i})")
        figure(page, (110, y, 200, y + 70))
    res = analyze_page(page)
    assert keys(res) == [(46, None, "A"), (46, None, "B"), (46, None, "C"), (46, None, "D")]


def test_two_column_page_assigns_by_column():
    doc, page = new_page()
    for i in range(8):
        text(page, 40, 80 + i * 14, "left column body text line here")
        text(page, 320, 80 + i * 14, "right column body text line here")
    text(page, 40, 70, "Q.1"); text(page, 320, 70, "Q.2")
    figure(page, (330, 200, 450, 280))                  # right column, same height as Q.1's band
    text(page, 40, 400, "Q.3"); text(page, 320, 400, "Q.4")
    res = analyze_page(page)
    assert keys(res) == [(2, None, None)]


def test_number_dot_numbering_and_stray_q_in_sentence():
    doc, page = new_page()
    text(page, 50, 80, "1."); text(page, 70, 80, "Two charges Q1 and Q2 are placed as shown.")
    figure(page, (150, 100, 300, 190))
    text(page, 50, 260, "2."); text(page, 70, 260, "A ring of radius R carries charge Q2.")
    figure(page, (150, 280, 300, 370))
    res = analyze_page(page)
    assert keys(res) == [(1, None, None), (2, None, None)]


def test_padded_raster_is_trimmed_to_visible_ink():
    doc, page = new_page()
    text(page, 60, 80, "Q.1"); text(page, 95, 80, "Identify the pattern.")
    padded_raster(page, (40, 120, 520, 280), ink_frac=(0.1, 0.2, 0.3, 0.8))
    res = analyze_page(page)
    assert len(res.figures) == 1
    r = res.figures[0].rect
    # ink spans x 40+0.1*480=88 .. 40+0.3*480=184, y 120+0.2*160=152 .. 120+0.8*160=248
    assert 80 <= r.x0 <= 92 and 180 <= r.x1 <= 192
    assert 144 <= r.y0 <= 156 and 244 <= r.y1 <= 256


def test_scanned_page_is_flagged_and_yields_no_crops():
    doc, page = new_page()
    full_page_scan(page)
    res = analyze_page(page)
    assert res.scanned is True and res.figures == []


def test_table_with_text_cells_is_not_a_figure():
    doc, page = new_page()
    text(page, 60, 80, "Q.2"); text(page, 95, 80, "Match the columns.")
    table(page, 95, 100, cols=2, rows=5)
    res = analyze_page(page)
    assert res.figures == []


def test_figure_before_first_question_continues_previous_page_question():
    doc, page = new_page()
    figure(page, (150, 70, 300, 160))
    text(page, 60, 260, "Q.8"); text(page, 95, 260, "Next question.")
    res = analyze_page(page, carry_question=7)
    assert keys(res) == [(7, None, None)]
    assert res.last_question == 8


def test_overlapping_padded_option_images_become_separate_options():
    """AAT 2025: each option image is a wide padded strip; the strips overlap each other."""
    doc, page = new_page()
    text(page, 60, 60, "Q.1"); text(page, 95, 60, "Which shape is the hypocycloid?")
    for lbl, bx in (("A", 110), ("B", 330)):
        box(page, (bx - 4, 188, bx + 12, 204))
        text(page, bx, 200, lbl)
    padded_raster(page, (40, 150, 520, 250), ink_frac=(0.25, 0.1, 0.42, 0.9), transparent=True)   # ink x 160..242
    padded_raster(page, (180, 150, 660, 250), ink_frac=(0.38, 0.1, 0.55, 0.9), transparent=True)  # ink x 362..444
    res = analyze_page(page)
    assert keys(res) == [(1, None, "A"), (1, None, "B")]
    a, b = sorted(res.figures, key=lambda f: f.rect.x0)
    assert a.rect.x1 < 260 and b.rect.x0 > 340


def test_figure_inside_a_question_border_box_is_kept_and_box_dropped():
    """AAT draws a rectangle around each question; the figure inside must survive on its own."""
    doc, page = new_page()
    box(page, (50, 40, 545, 420))
    text(page, 60, 60, "Q.4"); text(page, 95, 60, "A right circular cone is cut by planes as shown.")
    figure(page, (220, 90, 380, 260))
    text(page, 70, 300, "(A) Plane AA'   (P) Hyperbola")
    res = analyze_page(page)
    assert keys(res) == [(4, None, None)]
    f = res.figures[0]
    assert f.rect.x0 > 150 and f.rect.x1 < 450 and f.rect.y1 < 290


def test_raster_inside_a_question_border_box_is_kept():
    doc, page = new_page()
    box(page, (50, 40, 545, 420))
    text(page, 60, 60, "Q.4"); text(page, 95, 60, "Identify the section shown.")
    padded_raster(page, (200, 100, 440, 300), ink_frac=(0.1, 0.1, 0.9, 0.9))
    res = analyze_page(page)
    assert keys(res) == [(4, None, None)]


def test_small_icon_inside_a_sentence_is_not_a_figure():
    doc, page = new_page()
    text(page, 60, 80, "Q.1"); text(page, 95, 80, "Mark the correct option with a tick")
    padded_raster(page, (285, 70, 300, 84), ink_frac=(0.0, 0.0, 1.0, 1.0))
    text(page, 305, 80, "mark in the box.")
    res = analyze_page(page)
    assert res.figures == []


def test_point_labels_just_outside_a_drawing_are_included_in_the_crop():
    doc, page = new_page()
    text(page, 60, 60, "Q.4"); text(page, 95, 60, "The cone is cut by planes AA', BB' and DD'.")
    figure(page, (220, 100, 380, 260))
    text(page, 208, 150, "A")            # label 12pt left of the drawing
    res = analyze_page(page)
    assert len(res.figures) == 1 and res.figures[0].rect.x0 <= 209


def test_question_number_glued_to_first_word_jee_advanced_2018():
    doc, page = new_page()
    text(page, 65, 60, "Q.10A spring-block system rests on a frictionless floor.")
    figure(page, (200, 80, 360, 180))
    text(page, 65, 300, "Q.11Three identical capacitors are connected as shown.")
    figure(page, (200, 320, 360, 420))
    res = analyze_page(page)
    assert keys(res) == [(10, None, None), (11, None, None)]


def test_uppercase_roman_list_items_are_not_sub_questions():
    doc, page = new_page()
    text(page, 65, 60, "Q.4"); text(page, 99, 60, "Match List-I with List-II.")
    for i, r in enumerate(("(I)", "(II)", "(III)", "(IV)")):
        text(page, 99, 90 + i * 16, f"{r} item text in list one")
    figure(page, (200, 180, 360, 280))
    res = analyze_page(page)
    assert keys(res) == [(4, None, None)]


def test_option_grid_with_labels_slightly_offset_vertically_jee_2018():
    doc, page = new_page()
    text(page, 65, 60, "Q.15"); text(page, 99, 60, "The compound Y is")
    # (A) and (B) on one visual row, B's label 10pt lower; structures up and to the right of labels
    for lbl, (lx, ly), fig in [("A", (60, 150), (90, 100, 150, 145)), ("B", (300, 160), (330, 105, 390, 150)),
                               ("C", (60, 260), (90, 210, 150, 255)), ("D", (300, 270), (330, 215, 390, 260))]:
        text(page, lx, ly, f"({lbl})")
        figure(page, fig)
    res = analyze_page(page)
    assert keys(res) == [(15, None, "A"), (15, None, "B"), (15, None, "C"), (15, None, "D")]


def test_paragraph_figure_belongs_to_the_question_after_it():
    doc, page = new_page()
    text(page, 200, 60, "PARAGRAPH \"A\"")
    text(page, 60, 80, "An organic acid P undergoes the following reactions.")
    figure(page, (120, 95, 420, 160))
    text(page, 65, 200, "Q.17"); text(page, 99, 200, "The compound R is")
    res = analyze_page(page, carry_question=16)
    assert keys(res) == [(17, None, None)]


def test_stacked_option_images_hanging_below_labels_main_clean_pdf():
    """Cleaned JEE Main PDFs: '(1)' then an image starting at the label's top, images 8pt apart."""
    doc, page = new_page()
    text(page, 40, 60, "Q47."); text(page, 75, 60, "Identify the major products A and B.")
    for i, top in enumerate((100, 144, 188, 232), start=1):
        text(page, 55, top + 10, f"({i})")
        padded_raster(page, (72, top, 232, top + 36), ink_frac=(0.05, 0.05, 0.95, 0.95))
    res = analyze_page(page)
    assert keys(res) == [(47, None, "A"), (47, None, "B"), (47, None, "C"), (47, None, "D")]


def test_one_image_with_separated_ink_is_one_figure():
    doc, page = new_page()
    text(page, 40, 60, "Q82."); text(page, 75, 60, "Let the positive integers be written in the form")
    # a number triangle: digits are separate small patches, 30-60pt apart, all in one image
    multi_ink_raster(page, (150, 80, 350, 200), [(0.48, 0.05, 0.52, 0.12), (0.30, 0.45, 0.34, 0.52),
                                                 (0.66, 0.45, 0.70, 0.52), (0.10, 0.85, 0.14, 0.92),
                                                 (0.86, 0.85, 0.90, 0.92)])
    res = analyze_page(page)
    assert len(res.figures) == 1
    r = res.figures[0].rect
    assert r.width > 140 and r.height > 90


def test_sub_question_label_glued_to_text_and_text_options_aat_2023():
    doc, page = new_page()
    text(page, 60, 60, "Q.1"); text(page, 95, 60, "Answer all parts.")
    text(page, 91, 90, "(x)A plane P intersects a right circular cone as shown.")
    figure(page, (120, 110, 400, 200))
    for i, lbl in enumerate("ABCD"):
        text(page, 115, 240 + i * 20, f"{lbl}         1-Elliptical, 2-Parabolic")
        box(page, (111, 229 + i * 20, 127, 244 + i * 20))
    res = analyze_page(page)
    assert keys(res) == [(1, "x", None)]


def test_matching_list_a_to_e_is_not_answer_options():
    doc, page = new_page()
    text(page, 60, 60, "Q.2"); text(page, 95, 60, "Match the temples in Column I with Column II.")
    for i, lbl in enumerate("ABCDE"):
        y = 100 + i * 80
        text(page, 70, y, f"({lbl})")
        figure(page, (110, y + 5, 170, y + 65))
    res = analyze_page(page)
    assert all(f.option is None for f in res.figures) and len(res.figures) == 5


def test_numbered_list_two_with_figures_does_not_cancel_lettered_options():
    """JEE Advanced matrix match: List-II items (1)-(5) carry figures; answer options (A)-(D) are text."""
    doc, page = new_page()
    text(page, 65, 60, "Q.17"); text(page, 99, 60, "Match List-I with List-II.")
    for i in range(1, 6):
        y = 90 + (i - 1) * 60
        text(page, 300, y + 25, f"({i})")
        figure(page, (330, y, 400, y + 50))
    for i, lbl in enumerate("ABCD"):
        text(page, 99, 420 + i * 16, f"({lbl}) P -> 3; Q -> 1; R -> 4; S -> 2")
    res = analyze_page(page)
    assert len(res.figures) == 5 and all(f.option is None for f in res.figures)


def test_adjacent_option_images_in_table_cells_stay_separate_jee_2025():
    doc, page = new_page()
    text(page, 65, 60, "Q.3"); text(page, 99, 60, "Which graph shows the induced emf?")
    for lbl, (lx, ly), img in [("A", (99, 324), (130, 313, 310, 372)), ("B", (320, 324), (348, 313, 499, 379)),
                               ("C", (99, 394), (130, 384, 274, 448)), ("D", (320, 394), (348, 384, 543, 448))]:
        text(page, lx, ly, f"({lbl})")
        padded_raster(page, img, ink_frac=(0.02, 0.02, 0.98, 0.98))
    res = analyze_page(page)
    assert keys(res) == [(3, None, "A"), (3, None, "B"), (3, None, "C"), (3, None, "D")]


def test_stem_figure_above_one_row_of_short_text_options():
    doc, page = new_page()
    text(page, 65, 60, "Q.2"); text(page, 99, 60, "In a scattering experiment, the maximum deviation is")
    figure(page, (150, 80, 420, 250))
    text(page, 99, 275, "(A)"); text(page, 125, 275, "x")
    text(page, 200, 275, "(B)"); text(page, 225, 275, "y")
    text(page, 300, 275, "(C)"); text(page, 325, 275, "z")
    text(page, 400, 275, "(D)"); text(page, 425, 275, "w")
    res = analyze_page(page)
    assert keys(res) == [(2, None, None)]


def test_reaction_scheme_crop_takes_in_arrows_and_product_letters():
    doc, page = new_page()
    text(page, 65, 60, "Q.7"); text(page, 99, 60, "For the reaction sequence given below, the correct statement(s) is(are)")
    figure(page, (100, 80, 150, 120))                    # starting material
    text(page, 160, 105, "P", 14)
    sh = page.new_shape(); sh.draw_line((178, 100), (260, 100)); sh.finish(color=(0, 0, 0), width=1); sh.commit()
    text(page, 185, 93, "Finkelstein reaction", 8)
    text(page, 266, 105, "Q", 14)
    res = analyze_page(page)
    assert len(res.figures) == 1
    r = res.figures[0].rect
    assert r.x0 <= 100 and r.x1 >= 270


def test_reaction_scheme_with_arrowheads_and_vertical_step():
    doc, page = new_page()
    text(page, 65, 60, "Q.7"); text(page, 99, 60, "For the reaction sequence given below, the correct statement(s) is(are)")
    figure(page, (100, 80, 150, 115))
    sh = page.new_shape()
    for a, b, head in (((140, 100), (172, 100), [(168, 98.4), (172, 100), (168, 101.6)]),
                       ((201, 101), (300, 101), [(296, 99.4), (300, 101), (296, 102.6)]),
                       ((188, 111), (188, 145), [(186.4, 141), (188, 145), (189.6, 141)])):
        sh.draw_line(a, b); sh.draw_polyline(head)
    sh.finish(color=(0, 0, 0), width=1); sh.commit()
    text(page, 185, 106, "P", 14); text(page, 205, 97, "Finkelstein reaction", 8)
    text(page, 305, 106, "Q", 14); text(page, 194, 136, "Swarts reaction", 8); text(page, 184, 162, "R", 14)
    text(page, 99, 190, "(In the options, X is any atom other than carbon and hydrogen, and it is different in P, Q and R)")
    res = analyze_page(page)
    assert len(res.figures) == 1
    r = res.figures[0].rect
    assert r.x0 <= 100 and r.x1 >= 314 and r.y1 >= 160 and r.y1 < 178


def test_printed_answers_owned_by_question_in_reading_order():
    doc, page = new_page()
    text(page, 65, 80, "Q.1"); text(page, 99, 80, "First question stem")
    text(page, 99, 120, "Answer: C")
    text(page, 65, 160, "Q.2"); text(page, 99, 160, "Second question stem")
    text(page, 99, 200, "Answer: [2.35 to 2.45]")
    res = analyze_page(page)
    assert res.answers == [(1, "C"), (2, "[2.35 to 2.45]")]
