"""Answers come only from the printed key: the LLM's own isCorrect/answer is ignored."""
from app.normalizers.answer_key import AnswerKey
from app.normalizers.assembler import CanonicalAssembler
from app.normalizers.workers import QuestionWorker

SECTION = {"questionType": "SINGLE_CHOICE", "marksPerQuestion": 4, "negativeMarks": 1, "instructions": []}


def _llm_json(number, options=True, q_type="SINGLE_CHOICE", **extra):
    q = {"number": number, "type": q_type, "topic": "", "question": "Stem", "images": [], "sourcePages": [1]}
    q["options"] = [{"label": l, "text": l.lower(), "image": None, "isCorrect": l == "A"} for l in "ABCD"] if options else []
    q.update(extra)
    return {"questions": [q]}


def _parse(parsed, key, section=SECTION, subject="Physics"):
    return QuestionWorker._parse_questions_from_json(
        parsed_json=parsed, section_info=section, page_assets=[], answer_key=key, subject_name=subject
    )


def _correct_labels(q):
    return sorted(o.label for o in q.options if o.isCorrect)


def test_llm_marked_option_is_ignored_without_key():
    q = _parse(_llm_json(3, answer="A"), AnswerKey.empty())[3]
    assert _correct_labels(q) == []
    assert q.correctOptionIds == [] and q.answer is None
    assert q.reviewStatus == "REVIEW_REQUIRED" and q.metadata["answerSource"] == "none"


def test_inline_answer_sets_correct_options():
    key = AnswerKey.from_text("Q.3 Which is right?\n(A) a\n(B) b\n(C) c\n(D) d\nAnswer: (B, D)\n", subject="Physics")
    q = _parse(_llm_json(3), key)[3]
    assert _correct_labels(q) == ["B", "D"]
    assert len(q.correctOptionIds) == 2
    assert q.reviewStatus == "NOT_REVIEWED" and q.metadata["answerSource"] == "key"


def test_numbered_answer_maps_to_letter():
    key = AnswerKey.from_text("Q.5 Pick one\n(1) a\n(2) b\n(3) c\n(4) d\nAns. 3\n", subject="Physics")
    q = _parse(_llm_json(5), key)[5]
    assert _correct_labels(q) == ["C"]


def test_numeric_range_answer():
    key = AnswerKey.from_text("Q.12 Find the value.\nAnswer: 2.30 to 2.40\n", subject="Physics")
    section = dict(SECTION, questionType="NUMERICAL")
    q = _parse(_llm_json(12, options=False, q_type="NUMERICAL", answer="9.81"), key, section)[12]
    assert q.numericalAnswer["range"] == [2.3, 2.4]
    assert abs(q.numericalAnswer["value"] - 2.35) < 1e-9


def test_model_numeric_answer_ignored_without_key():
    section = dict(SECTION, questionType="NUMERICAL")
    q = _parse(_llm_json(12, options=False, q_type="NUMERICAL", answer="9.81"), AnswerKey.empty(), section)[12]
    assert q.numericalAnswer is None and q.reviewStatus == "REVIEW_REQUIRED"


def test_bonus_question_gets_no_answer():
    key = AnswerKey.from_text("Q.4 Stem\nAnswer: Bonus\n", subject="Physics")
    q = _parse(_llm_json(4), key)[4]
    assert _correct_labels(q) == [] and q.reviewStatus == "REVIEW_REQUIRED"


def test_numbering_restart_detected():
    main = [{"sections": [{"startQuestion": 1, "endQuestion": 30}]}, {"sections": [{"startQuestion": 31, "endQuestion": 60}]}]
    adv = [{"sections": [{"startQuestion": 1, "endQuestion": 17}]}, {"sections": [{"startQuestion": 1, "endQuestion": 17}]}]
    assert CanonicalAssembler._numbering_is_unique(main)
    assert not CanonicalAssembler._numbering_is_unique(adv)


def test_located_answers_scoped_by_section_pages_and_override_text_order():
    printed = {(1, 1): "C", (2, 2): "A", (11, 1): "D"}           # Physics Q1-2 on pp.1-2, Chemistry Q1 on p.11
    text = "Q.1 Stem\nQ.2 Stem\nAnswer: C\n"                    # text order put Q1's answer under Q2
    phys = CanonicalAssembler._section_answer_key(text, "PHYSICS", 1, 10, printed, {}, False)
    chem = CanonicalAssembler._section_answer_key("", "Chemistry", 11, 20, printed, {}, False)
    assert phys.lookup("PHYSICS", 1) == "C" and phys.lookup("Physics", 2) == "A"
    assert chem.lookup("Chemistry", 1) == "D" and chem.lookup("Chemistry", 2) is None


def test_unscoped_table_withheld_when_numbering_restarts():
    key = AnswerKey(inline={}, table={None: {1: "A", 2: "B"}})
    shared = {k: v for k, v in key.table.items() if k is not None}
    sec = CanonicalAssembler._section_answer_key("", "Chemistry", None, None, {}, shared, False)
    assert sec.lookup("Chemistry", 1) is None
