"""
Answer keys printed in the document are the only source of correct answers.

Two places are read:
  * inline answers under each question ("Answer: (2)", "Ans. B")
  * an answer-key table ("ANSWER KEY" ... "1. (A) 2. (B, D) ..."), optionally split by subject
    headings, which matters when numbering restarts per subject (JEE Advanced).

Nothing here guesses: a question with no printed answer gets no answer.
"""
import re
from dataclasses import dataclass
from typing import Dict, Optional, Tuple

SUBJECT_NAMES = ["Physics", "Chemistry", "Mathematics", "Maths", "Biology", "Botany", "Zoology"]
_SUBJECT_HEADING = re.compile(r"(?im)^\s*(?:PART\s*[-:]?\s*[IVX\d]+\s*[-:]?\s*)?(" + "|".join(SUBJECT_NAMES) + r")\s*:?\s*$")
_QUESTION_START = re.compile(r"(?m)^\s*(?:Q\s*\.?\s*|Question\s+)(\d{1,3})\b")
# TextExtractor wraps bold runs in **...**; printed answers are usually bold
_INLINE_ANSWER = re.compile(r"(?im)^\s*(?:\*\*)?\s*(?:Correct\s+)?(?:Answer|Ans)s?\s*[.:\-]\s*(?:\*\*\s*)*(.+?)\s*(?:\*\*)?\s*$")
_KEY_HEADING = re.compile(r"(?im)^\s*(?:ANSWER\s*KEYS?|ANSWERS)\s*:?\s*$|\bANSWER\s*KEYS?\b\s*$")
_VALUE = r"(?:\([A-Da-d1-4](?:\s*[,&]\s*[A-Da-d1-4])*\)|[A-D]{1,4}(?![a-z])|-?\d+(?:\.\d+)?(?:\s*(?:to|–|—)\s*-?\d+(?:\.\d+)?)?)"
_KEY_PAIR = re.compile(r"(?:Q\s*\.?\s*)?\b(\d{1,3})\s*[.):\-]?\s+(" + _VALUE + r")")
_MIN_KEY_ENTRIES = 5
_DIGIT_TO_LETTER = {"1": "A", "2": "B", "3": "C", "4": "D"}
_UNUSABLE = re.compile(r"(?i)^(?:bonus|dropped|deleted|cancelled|none|-+|\*+)$")


def canonical_subject(name: Optional[str]) -> Optional[str]:
    if not name:
        return None
    n = name.strip().title()
    return "Mathematics" if n in ("Maths", "Math") else n


@dataclass
class AnswerKey:
    inline: Dict[Tuple[Optional[str], int], str]
    table: Dict[Optional[str], Dict[int, str]]

    @classmethod
    def from_text(cls, text: str, subject: Optional[str] = None) -> "AnswerKey":
        return cls(inline=_inline_answers(text, subject), table=_key_table(text))

    @classmethod
    def empty(cls) -> "AnswerKey":
        return cls(inline={}, table={})

    def merged_with(self, other: "AnswerKey") -> "AnswerKey":
        table = {k: dict(v) for k, v in self.table.items()}
        for subj, entries in other.table.items():
            table.setdefault(subj, {}).update(entries)
        return AnswerKey(inline={**self.inline, **other.inline}, table=table)

    def lookup(self, subject: Optional[str], number: int, allow_unscoped_table: bool = True) -> Optional[str]:
        """Raw printed answer for a question, or None. Inline answers win over the key table."""
        subj = canonical_subject(subject)
        for key in ((subj, number), (None, number)):
            if key in self.inline:
                return self.inline[key]
        if subj in self.table and number in self.table[subj]:
            return self.table[subj][number]
        if allow_unscoped_table and None in self.table:
            return self.table[None].get(number)
        return None

    def __len__(self) -> int:
        return len(self.inline) + sum(len(v) for v in self.table.values())


def _inline_answers(text: str, subject: Optional[str]) -> Dict[Tuple[Optional[str], int], str]:
    out: Dict[Tuple[Optional[str], int], str] = {}
    starts = list(_QUESTION_START.finditer(text))
    for i, m in enumerate(starts):
        block = text[m.end(): starts[i + 1].start() if i + 1 < len(starts) else len(text)]
        a = _INLINE_ANSWER.search(block)
        if a:
            out[(canonical_subject(subject), int(m.group(1)))] = a.group(1).strip()
    return out


def _key_table(text: str) -> Dict[Optional[str], Dict[int, str]]:
    heading = None
    for m in _KEY_HEADING.finditer(text):
        heading = m  # use the last heading: keys are printed at the end
    if not heading:
        return {}
    section = text[heading.end():]
    table: Dict[Optional[str], Dict[int, str]] = {}
    subject: Optional[str] = None
    pos = 0
    marks = list(_SUBJECT_HEADING.finditer(section))
    chunks = []
    for m in marks:
        chunks.append((subject, section[pos:m.start()]))
        subject, pos = canonical_subject(m.group(1)), m.end()
    chunks.append((subject, section[pos:]))
    for subj, chunk in chunks:
        for num, val in _KEY_PAIR.findall(chunk):
            table.setdefault(subj, {})[int(num)] = val.strip()
    if sum(len(v) for v in table.values()) < _MIN_KEY_ENTRIES:
        return {}
    return table


@dataclass(frozen=True)
class ResolvedAnswer:
    options: Tuple[str, ...] = ()
    value: Optional[float] = None
    low: Optional[float] = None
    high: Optional[float] = None
    raw: str = ""

    @property
    def is_numeric(self) -> bool:
        return self.value is not None


_NUM = r"-?\d+(?:\.\d+)?"
_RANGE = re.compile(rf"^({_NUM})\s*(?:to|–|—|-|,)\s*({_NUM})$", re.I)


def resolve_answer(raw: Optional[str], has_options: bool, numeric_question: bool) -> Optional[ResolvedAnswer]:
    """Turns a printed answer into option letters or a numeric value/range."""
    if raw is None:
        return None
    s = raw.replace("**", "").strip().strip(".").strip()
    if not s or _UNUSABLE.match(s.strip("()[] ")):
        return None
    inner = s.strip("()[] ").strip()

    if has_options and not numeric_question:
        if re.fullmatch(r"[A-D]{1,4}", inner):
            return ResolvedAnswer(options=tuple(sorted(set(inner))), raw=raw)
        letters = re.findall(r"\b([A-Da-d])\b", inner)
        if letters and not re.search(r"\d", inner):
            return ResolvedAnswer(options=tuple(sorted({l.upper() for l in letters})), raw=raw)
        digits = re.fullmatch(r"[1-4](?:\s*[,&]\s*[1-4]|\s+(?:and|&)\s+[1-4])*", inner)
        if digits:
            found = re.findall(r"[1-4]", inner)
            return ResolvedAnswer(options=tuple(sorted({_DIGIT_TO_LETTER[d] for d in found})), raw=raw)

    rng = _RANGE.match(inner)
    if rng:
        lo, hi = sorted((float(rng.group(1)), float(rng.group(2))))
        return ResolvedAnswer(value=(lo + hi) / 2, low=lo, high=hi, raw=raw)
    if re.fullmatch(_NUM, inner):
        v = float(inner)
        return ResolvedAnswer(value=v, low=v, high=v, raw=raw)
    return None
