export interface QuestionSummaryRow {
  subject: string | null;
  topicSubject?: string | null;
  paperSubject?: string | null;
  topicId: string | null;
  topicName: string | null;
  type: string;
  count: number;
}

export interface TopicSummary {
  topicId: string | null;
  name: string;
  questionCount: number;
  mcq: number;
  numerical: number;
}

export interface SubjectQuestionSummary {
  subject: string;
  questionCount: number;
  topics: TopicSummary[];
}

export interface QuestionBankSummary {
  totalQuestions: number;
  totalTopics: number;
  subjects: SubjectQuestionSummary[];
}

const EXAM_NAMES = new Set(['JEE Main', 'JEE Advanced', 'NEET', 'CBSE']);

export function resolveAcademicSubject(
  subject: string | null | undefined,
  topicSubject?: string | null,
  paperSubject?: string | null
): string {
  for (const candidate of [subject, topicSubject, paperSubject]) {
    const trimmed = candidate?.trim();
    if (trimmed && !EXAM_NAMES.has(trimmed)) {
      return trimmed;
    }
  }
  return 'Mathematics';
}

export function buildQuestionSummary(
  rows: QuestionSummaryRow[]
): QuestionBankSummary {
  let totalQuestions = 0;

  const subjectMap = new Map<
    string,
    {
      questionCount: number;
      topicsMap: Map<string, TopicSummary>;
    }
  >();

  for (const row of rows) {
    const count = Number(row.count) || 0;
    if (count <= 0) continue;

    const subject = resolveAcademicSubject(
      row.subject,
      row.topicSubject,
      row.paperSubject
    );
    const topicId = row.topicId ?? null;
    const topicName = topicId ? row.topicName || 'General Concepts' : 'General Concepts';
    const topicKey = topicId ?? '__general__';

    totalQuestions += count;

    let subjEntry = subjectMap.get(subject);
    if (!subjEntry) {
      subjEntry = { questionCount: 0, topicsMap: new Map() };
      subjectMap.set(subject, subjEntry);
    }
    subjEntry.questionCount += count;

    let topicEntry = subjEntry.topicsMap.get(topicKey);
    if (!topicEntry) {
      topicEntry = {
        topicId,
        name: topicName,
        questionCount: 0,
        mcq: 0,
        numerical: 0,
      };
      subjEntry.topicsMap.set(topicKey, topicEntry);
    }
    topicEntry.questionCount += count;
    if (row.type === 'numerical') {
      topicEntry.numerical += count;
    } else {
      topicEntry.mcq += count;
    }
  }

  let totalTopics = 0;
  const subjects: SubjectQuestionSummary[] = Array.from(subjectMap.entries())
    .map(([subject, entry]) => {
      const topics = Array.from(entry.topicsMap.values()).sort(
        (a, b) => b.questionCount - a.questionCount
      );
      totalTopics += topics.length;
      return {
        subject,
        questionCount: entry.questionCount,
        topics,
      };
    })
    .sort((a, b) => b.questionCount - a.questionCount);

  return {
    totalQuestions,
    totalTopics,
    subjects,
  };
}

export interface QuestionsListParams {
  topicId: string | null;
  subject: string;
  type?: 'mcq' | 'numerical';
  q?: string;
}

export function questionsListWhere(
  p: QuestionsListParams
): Record<string, unknown> {
  const andClauses: Record<string, unknown>[] = [
    {
      paper: {
        NOT: {
          OR: [
            { examType: { contains: 'CBSE', mode: 'insensitive' } },
            { title: { contains: 'CBSE', mode: 'insensitive' } },
          ],
        },
      },
    },
    {
      NOT: [
        { subject: { contains: 'CBSE', mode: 'insensitive' } },
      ],
    },
  ];

  if (p.topicId !== null) {
    andClauses.push({ topicId: p.topicId });
  } else {
    andClauses.push({ topicId: null });
    if (p.subject) {
      andClauses.push({
        OR: [
          { subject: { equals: p.subject, mode: 'insensitive' } },
          { paper: { subject: { equals: p.subject, mode: 'insensitive' } } },
        ],
      });
    }
  }

  if (p.type === 'numerical') {
    andClauses.push({ type: 'numerical' });
  } else if (p.type === 'mcq') {
    andClauses.push({ type: { not: 'numerical' } });
  }

  if (p.q) {
    andClauses.push({
      OR: [
        { text: { contains: p.q, mode: 'insensitive' } },
        { paper: { title: { contains: p.q, mode: 'insensitive' } } },
      ],
    });
  }

  return { AND: andClauses };
}
