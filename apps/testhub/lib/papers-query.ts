export interface PaperSummaryRow {
  exam: string;
  subject: string | null;
  className: string | null;
  year: number;
  papers: number;
  extracted: number;
}

export interface PaperSource {
  exam: string;
  subject: string | null;
}

export interface PaperBucket {
  exam: string;
  className: string;
  year: number;
  count: number;
}

export interface PaperSubjectSummary {
  subject: string;
  sources: PaperSource[];
  exams: string[];
  classes: string[];
  totalPapers: number;
  extractedPapers: number;
  years: Array<{ year: number; paperCount: number }>;
  buckets: PaperBucket[];
}

export interface PapersSummary {
  totalQuestionPapers: number;
  availableYears: number[];
  availableClasses: string[];
  availableExams: string[];
  subjects: PaperSubjectSummary[];
}

export const BOOK_EXCLUSION_FILTERS = [
  { exam: { equals: 'books', mode: 'insensitive' as const } },
  { s3Key: { contains: 'books', mode: 'insensitive' as const } },
  { fileName: { startsWith: 'Chapter_', mode: 'insensitive' as const } },
  { fileName: { startsWith: 'Prelims', mode: 'insensitive' as const } },
];

export function cleanSubjectName(rawSubject?: string | null): string {
  if (!rawSubject) return '';
  return rawSubject.trim().replace(/_/g, ' ');
}

export function extractYearFromPath(s3Key: string, fileName: string): number {
  const combined = `${s3Key || ''} ${fileName || ''}`;
  const match = combined.match(/\b(20[0-2][0-9])\b/);
  if (match) {
    const parsed = parseInt(match[1], 10);
    if (parsed >= 2000 && parsed <= 2030) return parsed;
  }
  return 2024;
}

export function displaySubject(
  rawSubject: string | null,
  rawExam: string | null
): string {
  const examName = (rawExam || 'Other').trim().replace(/_/g, ' ');
  const cleaned = cleanSubjectName(rawSubject);
  if (!cleaned || cleaned === 'General') {
    return examName;
  }
  return cleaned;
}

export function buildPapersSummary(rows: PaperSummaryRow[]): PapersSummary {
  const allYears = new Set<number>();
  const allClasses = new Set<string>();
  const allExams = new Set<string>();
  let totalQuestionPapers = 0;

  const subjectMap = new Map<
    string,
    {
      subject: string;
      sourceKeys: Set<string>;
      sources: PaperSource[];
      exams: Set<string>;
      classes: Set<string>;
      totalPapers: number;
      extractedPapers: number;
      yearsMap: Map<number, number>;
      bucketsMap: Map<string, PaperBucket>;
    }
  >();

  for (const row of rows) {
    const rawExam = (row.exam || 'Other').trim();
    const examName = rawExam.replace(/_/g, ' ');
    const className = row.className || 'Class X';
    const subj = displaySubject(row.subject, row.exam);
    const papers = Number(row.papers) || 0;
    const extracted = Number(row.extracted) || 0;
    const year = Number(row.year) || 2024;

    totalQuestionPapers += papers;
    allYears.add(year);
    allClasses.add(className);
    allExams.add(examName);

    let entry = subjectMap.get(subj);
    if (!entry) {
      entry = {
        subject: subj,
        sourceKeys: new Set(),
        sources: [],
        exams: new Set(),
        classes: new Set(),
        totalPapers: 0,
        extractedPapers: 0,
        yearsMap: new Map(),
        bucketsMap: new Map(),
      };
      subjectMap.set(subj, entry);
    }

    const sourceKey = `${row.exam}\0${row.subject ?? ''}`;
    if (!entry.sourceKeys.has(sourceKey)) {
      entry.sourceKeys.add(sourceKey);
      entry.sources.push({ exam: row.exam, subject: row.subject });
    }

    entry.exams.add(examName);
    entry.classes.add(className);
    entry.totalPapers += papers;
    entry.extractedPapers += extracted;
    entry.yearsMap.set(year, (entry.yearsMap.get(year) ?? 0) + papers);

    const bucketKey = `${examName}\0${className}\0${year}`;
    const existingBucket = entry.bucketsMap.get(bucketKey);
    if (existingBucket) {
      existingBucket.count += papers;
    } else {
      entry.bucketsMap.set(bucketKey, {
        exam: examName,
        className,
        year,
        count: papers,
      });
    }
  }

  const subjects: PaperSubjectSummary[] = Array.from(subjectMap.values())
    .map((entry) => ({
      subject: entry.subject,
      sources: entry.sources,
      exams: Array.from(entry.exams).sort(),
      classes: Array.from(entry.classes).sort(),
      totalPapers: entry.totalPapers,
      extractedPapers: entry.extractedPapers,
      years: Array.from(entry.yearsMap.entries())
        .map(([year, paperCount]) => ({ year, paperCount }))
        .sort((a, b) => b.year - a.year),
      buckets: Array.from(entry.bucketsMap.values()),
    }))
    .sort((a, b) => b.totalPapers - a.totalPapers);

  return {
    totalQuestionPapers,
    availableYears: Array.from(allYears).sort((a, b) => b - a),
    availableClasses: Array.from(allClasses).sort(),
    availableExams: Array.from(allExams).sort(),
    subjects,
  };
}

export interface PapersListParams {
  sources?: PaperSource[];
  year?: number;
  className?: string;
  exam?: string;
  q?: string;
}

export function papersListWhere(p: PapersListParams): Record<string, unknown> {
  const andClauses: Record<string, unknown>[] = [
    { NOT: BOOK_EXCLUSION_FILTERS },
  ];

  if (p.sources !== undefined) {
    if (p.sources.length === 0) {
      andClauses.push({ id: -1 });
    } else {
      andClauses.push({
        OR: p.sources.map((s) => ({ exam: s.exam, subject: s.subject })),
      });
    }
  }

  if (p.year !== undefined && Number.isFinite(p.year)) {
    andClauses.push({ year: p.year });
  }

  if (p.className) {
    andClauses.push({
      className: { equals: p.className, mode: 'insensitive' },
    });
  }

  if (p.exam) {
    const underscored = p.exam.replace(/ /g, '_');
    if (underscored !== p.exam) {
      andClauses.push({
        OR: [
          { exam: { equals: p.exam, mode: 'insensitive' } },
          { exam: { equals: underscored, mode: 'insensitive' } },
        ],
      });
    } else {
      andClauses.push({
        exam: { equals: p.exam, mode: 'insensitive' },
      });
    }
  }

  if (p.q) {
    andClauses.push({
      OR: [
        { fileName: { contains: p.q, mode: 'insensitive' } },
        { subject: { contains: p.q, mode: 'insensitive' } },
        { exam: { contains: p.q, mode: 'insensitive' } },
        { className: { contains: p.q, mode: 'insensitive' } },
      ],
    });
  }

  return { AND: andClauses };
}
