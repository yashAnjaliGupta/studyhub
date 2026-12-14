import { NextResponse } from 'next/server';
import { prisma } from '@repo/db/client';
import {
  cachedJson,
  PAPERS_SUMMARY_KEY,
  SUMMARY_TTL_SECONDS,
} from '../../../../lib/cache';
import {
  buildPapersSummary,
  type PaperSummaryRow,
  type PapersSummary,
} from '../../../../lib/papers-query';

export const dynamic = 'force-dynamic';

export async function loadPapersSummary(): Promise<PapersSummary> {
  const rows = await prisma.$queryRaw<PaperSummaryRow[]>`
    SELECT
      f.exam AS exam,
      f.subject AS subject,
      f."className" AS "className",
      COALESCE(
        CASE WHEN f.year BETWEEN 2000 AND 2030 THEN f.year END,
        CASE WHEN p.year BETWEEN 2000 AND 2030 THEN p.year END,
        2024
      )::int AS year,
      COUNT(*)::int AS papers,
      COUNT(*) FILTER (WHERE COALESCE(p.q_count, 0) > 0)::int AS extracted
    FROM "File" f
    LEFT JOIN (
      SELECT
        LOWER(TRIM(pr.title)) AS norm_title,
        MAX(pr.year) AS year,
        MAX(COALESCE(qc.cnt, 0)) AS q_count
      FROM "Paper" pr
      LEFT JOIN (
        SELECT "paperId", COUNT(*)::int AS cnt
        FROM "Question"
        GROUP BY "paperId"
      ) qc ON qc."paperId" = pr.id
      GROUP BY LOWER(TRIM(pr.title))
    ) p ON p.norm_title = LOWER(TRIM(f."fileName"))
    WHERE NOT (
      LOWER(f.exam) = 'books'
      OR f."s3Key" ILIKE '%books%'
      OR f."fileName" ILIKE 'Chapter\\_%' ESCAPE '\\'
      OR f."fileName" ILIKE 'Prelims%'
    )
    GROUP BY f.exam, f.subject, f."className", 4
  `;

  return buildPapersSummary(rows);
}

export async function GET() {
  try {
    const { value, cache } = await cachedJson(
      PAPERS_SUMMARY_KEY,
      SUMMARY_TTL_SECONDS,
      loadPapersSummary
    );
    return NextResponse.json({
      success: true,
      cache,
      ...value,
    });
  } catch (error) {
    console.error('Error building papers summary:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to load papers summary' },
      { status: 500 }
    );
  }
}
