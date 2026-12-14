import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQuestionSummary,
  questionsListWhere,
} from './questions-query.ts';

describe('buildQuestionSummary', () => {
  it('aggregates per-subject totals, General Concepts for null topic, exam-name fallback, and mcq/numerical splits', () => {
    const rows = [
      {
        subject: 'Physics',
        topicSubject: 'Physics',
        topicId: 't1',
        topicName: 'Kinematics',
        type: 'mcq_single',
        count: 12,
      },
      {
        subject: 'Physics',
        topicSubject: 'Physics',
        topicId: 't1',
        topicName: 'Kinematics',
        type: 'numerical',
        count: 3,
      },
      {
        subject: 'Physics',
        topicSubject: null,
        topicId: null,
        topicName: null,
        type: 'mcq_single',
        count: 4,
      },
      {
        subject: 'JEE Main',
        topicSubject: 'Physics',
        topicId: 't2',
        topicName: 'Electrostatics',
        type: 'numerical',
        count: 5,
      },
      {
        subject: 'Chemistry',
        topicSubject: 'Chemistry',
        topicId: 't3',
        topicName: 'Thermodynamics',
        type: 'mcq_single',
        count: 8,
      },
    ];

    const summary = buildQuestionSummary(rows);

    assert.equal(summary.totalQuestions, 32);
    assert.equal(summary.totalTopics, 4);
    assert.equal(summary.subjects.length, 2);

    assert.equal(summary.subjects[0].subject, 'Physics');
    assert.equal(summary.subjects[0].questionCount, 24);
    assert.deepEqual(summary.subjects[0].topics, [
      { topicId: 't1', name: 'Kinematics', questionCount: 15, mcq: 12, numerical: 3 },
      { topicId: 't2', name: 'Electrostatics', questionCount: 5, mcq: 0, numerical: 5 },
      { topicId: null, name: 'General Concepts', questionCount: 4, mcq: 4, numerical: 0 },
    ]);

    assert.equal(summary.subjects[1].subject, 'Chemistry');
    assert.equal(summary.subjects[1].questionCount, 8);
  });
});

describe('questionsListWhere', () => {
  it('builds where for topicId, type numerical, and search q with CBSE exclusions', () => {
    const where = questionsListWhere({
      topicId: 'topic-123',
      subject: 'Physics',
      type: 'numerical',
      q: 'velocity',
    }) as { AND: unknown[] };

    assert.ok(Array.isArray(where.AND));
    assert.ok(where.AND.some((c: any) => c.topicId === 'topic-123'));
    assert.ok(where.AND.some((c: any) => c.type === 'numerical'));
    assert.ok(
      where.AND.some(
        (c: any) =>
          Array.isArray(c.OR) &&
          c.OR.some((o: any) => o.text?.contains === 'velocity') &&
          c.OR.some((o: any) => o.paper?.title?.contains === 'velocity')
      )
    );
    assert.ok(where.AND.some((c: any) => c.paper?.NOT !== undefined));
  });

  it('builds where for null topicId (General Concepts bucket) with subject match', () => {
    const where = questionsListWhere({
      topicId: null,
      subject: 'Physics',
      type: 'mcq',
    }) as { AND: unknown[] };

    assert.ok(where.AND.some((c: any) => c.topicId === null));
    assert.ok(
      where.AND.some(
        (c: any) =>
          Array.isArray(c.OR) &&
          c.OR.some((o: any) => o.subject?.equals === 'Physics')
      )
    );
    assert.ok(where.AND.some((c: any) => c.type?.not === 'numerical'));
  });

  it('preserves special characters like commas and slashes in topic/search strings', () => {
    const where = questionsListWhere({
      topicId: 't-work',
      subject: 'Physics',
      q: 'Work, Energy and Power / 2D',
    }) as { AND: any[] };

    const qClause = where.AND.find((c) => Array.isArray(c.OR) && c.OR[0]?.text);
    assert.equal(qClause.OR[0].text.contains, 'Work, Energy and Power / 2D');
  });
});
