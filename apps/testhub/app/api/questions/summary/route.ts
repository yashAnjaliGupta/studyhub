import { NextResponse } from 'next/server';
import { prisma } from '@repo/db/client';
import {
  cachedJson,
  QBANK_SUMMARY_KEY,
  SUMMARY_TTL_SECONDS,
} from '../../../../lib/cache';
import {
  buildQuestionSummary,
  type QuestionBankSummary,
  type QuestionSummaryRow,
} from '../../../../lib/questions-query';

export const dynamic = 'force-dynamic';

export async function loadQuestionBankSummary(): Promise<QuestionBankSummary> {
  const rows = await prisma.$queryRaw<QuestionSummaryRow[]>`
    SELECT
      q.subject AS subject,
      t.subject AS "topicSubject",
      p.subject AS "paperSubject",
      q."topicId" AS "topicId",
      t.name AS "topicName",
      q.type AS type,
      COUNT(*)::int AS count
    FROM "Question" q
    INNER JOIN "Paper" p ON p.id = q."paperId"
    LEFT JOIN "Topic" t ON t.id = q."topicId"
    WHERE p."examType" NOT ILIKE '%CBSE%'
      AND p.title NOT ILIKE '%CBSE%'
      AND (q.subject IS NULL OR q.subject NOT ILIKE '%CBSE%')
      AND (t.subject IS NULL OR t.subject NOT ILIKE '%CBSE%')
    GROUP BY q.subject, t.subject, p.subject, q."topicId", t.name, q.type
  `;

  return buildQuestionSummary(rows);
}

export async function GET() {
  try {
    const { value, cache } = await cachedJson(
      QBANK_SUMMARY_KEY,
      SUMMARY_TTL_SECONDS,
      loadQuestionBankSummary
    );
    return NextResponse.json({
      success: true,
      cache,
      ...value,
    });
  } catch (err: any) {
    console.error('[QuestionsSummaryAPI] Error building summary:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to load question bank summary' },
      { status: 500 }
    );
  }
}
