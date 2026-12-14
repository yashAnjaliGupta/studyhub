import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOK_EXCLUSION_FILTERS,
  buildPapersSummary,
  displaySubject,
  papersListWhere,
} from './papers-query.ts';

describe('displaySubject', () => {
  it('replaces underscores with spaces', () => {
    assert.equal(displaySubject('JEE_Main', 'JEE'), 'JEE Main');
  });

  it('falls back to exam when subject is General or empty/null', () => {
    assert.equal(displaySubject('General', 'NEET'), 'NEET');
    assert.equal(displaySubject(null, 'JEE_Advanced'), 'JEE Advanced');
    assert.equal(displaySubject('  ', 'JEE_Main'), 'JEE Main');
  });
});

describe('buildPapersSummary', () => {
  it('aggregates totals, years descending, sources including General rows, and buckets', () => {
    const rows = [
      { exam: 'JEE', subject: 'JEE_Main', className: 'common', year: 2024, papers: 10, extracted: 4 },
      { exam: 'JEE', subject: 'JEE_Main', className: 'common', year: 2023, papers: 5, extracted: 2 },
      { exam: 'NEET', subject: 'General', className: 'Class XII', year: 2024, papers: 8, extracted: 1 },
      { exam: 'NEET', subject: 'NEET', className: 'Class XII', year: 2022, papers: 4, extracted: 0 },
      { exam: 'CBSE', subject: 'Physics', className: 'Class XII', year: 2024, papers: 3, extracted: 0 },
    ];

    const summary = buildPapersSummary(rows);

    assert.equal(summary.totalQuestionPapers, 30);
    assert.deepEqual(summary.availableYears, [2024, 2023, 2022]);
    assert.deepEqual(summary.availableClasses, ['Class XII', 'common']);
    assert.deepEqual(summary.availableExams, ['CBSE', 'JEE', 'NEET']);

    assert.equal(summary.subjects.length, 3);
    assert.equal(summary.subjects[0].subject, 'JEE Main');
    assert.equal(summary.subjects[0].totalPapers, 15);
    assert.equal(summary.subjects[0].extractedPapers, 6);
    assert.deepEqual(summary.subjects[0].years, [
      { year: 2024, paperCount: 10 },
      { year: 2023, paperCount: 5 },
    ]);

    const neet = summary.subjects.find((s) => s.subject === 'NEET');
    assert.ok(neet);
    assert.equal(neet.totalPapers, 12);
    assert.deepEqual(neet.sources, [
      { exam: 'NEET', subject: 'General' },
      { exam: 'NEET', subject: 'NEET' },
    ]);

    for (const s of summary.subjects) {
      const bucketSum = s.buckets.reduce((acc, b) => acc + b.count, 0);
      assert.equal(bucketSum, s.totalPapers);
    }
  });
});

describe('papersListWhere', () => {
  it('builds a Prisma FileWhereInput for sources, year, className, exam, and q', () => {
    const where = papersListWhere({
      sources: [
        { exam: 'NEET', subject: 'General' },
        { exam: 'NEET', subject: 'NEET' },
      ],
      year: 2024,
      className: 'Class XII',
      q: 'physics',
    });

    assert.deepEqual(where, {
      AND: [
        { NOT: BOOK_EXCLUSION_FILTERS },
        {
          OR: [
            { exam: 'NEET', subject: 'General' },
            { exam: 'NEET', subject: 'NEET' },
          ],
        },
        { year: 2024 },
        { className: { equals: 'Class XII', mode: 'insensitive' } },
        {
          OR: [
            { fileName: { contains: 'physics', mode: 'insensitive' } },
            { subject: { contains: 'physics', mode: 'insensitive' } },
            { exam: { contains: 'physics', mode: 'insensitive' } },
            { className: { contains: 'physics', mode: 'insensitive' } },
          ],
        },
      ],
    });
  });

  it('matches nothing when sources is empty', () => {
    const where = papersListWhere({ sources: [] });
    assert.deepEqual(where, {
      AND: [{ NOT: BOOK_EXCLUSION_FILTERS }, { id: -1 }],
    });
  });
});
