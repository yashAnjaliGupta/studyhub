"""Answers must come only from a key printed in the document (inline or a key table)."""
from app.normalizers.answer_key import AnswerKey, resolve_answer


def test_inline_answers_are_scoped_to_their_question():
    text = (
        "Q1. Speed of light?\n(1) a\n(2) b\n(3) c\n(4) d\nAnswer:  (2)\n"
        "Q2. Mass of electron?\n(1) a\n(2) b\nAnswer: (4)\n"
        "Q3. No key printed for this one.\n(1) a\n(2) b\n"
    )
    key = AnswerKey.from_text(text)
    assert key.lookup(None, 1) == "(2)"
    assert key.lookup(None, 2) == "(4)"
    assert key.lookup(None, 3) is None


def test_answer_key_table_supports_multi_correct_ranges_and_large_numbers():
    text = (
        "Q.1 question text\n" * 3
        + "ANSWER KEY\n1. (A)  2. (B, D)  3. ACD  4. 2.30 to 2.40  5. 12  150. (C)  180. (D)\n"
    )
    key = AnswerKey.from_text(text)
    assert key.lookup(None, 1) == "(A)"
    assert key.lookup(None, 2) == "(B, D)"
    assert key.lookup(None, 3) == "ACD"
    assert key.lookup(None, 4) == "2.30 to 2.40"
    assert key.lookup(None, 150) == "(C)"
    assert key.lookup(None, 180) == "(D)"


def test_answer_key_table_is_split_per_subject_when_numbering_restarts():
    text = (
        "ANSWER KEY\nPHYSICS\n1. (A) 2. (B) 3. (C) 4. (D) 5. (A)\n"
        "CHEMISTRY\n1. (D) 2. (C) 3. (B) 4. (A) 5. (D)\n"
    )
    key = AnswerKey.from_text(text)
    assert key.lookup("Physics", 1) == "(A)"
    assert key.lookup("Chemistry", 1) == "(D)"


def test_text_that_merely_mentions_answer_key_is_not_a_key():
    key = AnswerKey.from_text("The answer key will be published later on the website.\nQ.1 text")
    assert key.lookup(None, 1) is None


def test_resolve_single_choice_digit_maps_to_letter():
    r = resolve_answer("(2)", has_options=True, numeric_question=False)
    assert r.options == ("B",) and r.value is None


def test_resolve_multi_correct_letters():
    assert resolve_answer("(B, D)", True, False).options == ("B", "D")
    assert resolve_answer("ACD", True, False).options == ("A", "C", "D")
    assert resolve_answer("A and C", True, False).options == ("A", "C")


def test_resolve_numeric_value_and_range():
    exact = resolve_answer("673", has_options=False, numeric_question=True)
    assert exact.value == 673 and exact.low == 673 and exact.high == 673
    rng = resolve_answer("2.30 to 2.40", has_options=False, numeric_question=True)
    assert (rng.low, rng.high) == (2.30, 2.40)
    assert abs(rng.value - 2.35) < 1e-9


def test_resolve_numeric_answer_in_parentheses_for_question_without_options():
    r = resolve_answer("(3)", has_options=False, numeric_question=False)
    assert r.options == () and r.value == 3


def test_resolve_unusable_keys_return_none():
    assert resolve_answer("", True, False) is None
    assert resolve_answer("Bonus", True, False) is None
    assert resolve_answer("Dropped", True, False) is None


def test_bold_markdown_inline_answer_from_text_extractor():
    text = "Q.3 Stem text\n\n(A) a (B) b (C) c (D) d\n\n**Answer: A, C**\n\nQ.4 Next\n\n**Answer:** **[2.35 to 2.45]**\n"
    key = AnswerKey.from_text(text, subject="Physics")
    assert key.lookup("Physics", 3) == "A, C"
    assert resolve_answer(key.lookup("Physics", 4), has_options=False, numeric_question=True).high == 2.45
