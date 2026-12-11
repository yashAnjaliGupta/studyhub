import { NextResponse } from 'next/server';
import { prisma } from '@repo/db/client';
import { getSessionUserId, rateLimit, tooManyRequests, unauthorized } from '@repo/auth';
import { redis } from '../../../../../lib/redis';
import {
  PERSONALIZED_REPORT_VERSION,
  buildBaselineReport,
  diagnosticReportCacheKey,
  generatePersonalizedReport,
} from '../../../../../lib/diagnostic-report-service';

function isUsableReport(parsed: any): boolean {
  const hasInvalidSubject = (parsed?.subjects || []).some(
    (s: any) => s.subject === 'JEE Main' || s.subject?.includes('JEE') || s.subject === 'General'
  );
  const hasOldHardcodedChecklist = (parsed?.questions || []).some(
    (q: any) => q?.actionableChecklist?.[0] === 'Diagram and write given values with standard SI units before calculating.'
  );
  return !hasInvalidSubject && !hasOldHardcodedChecklist && Boolean(parsed?.overview?.studentArchetype);
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return unauthorized();

    const { id } = await params;
    const decodedId = decodeURIComponent(id || '').trim();
    if (!decodedId) {
      return NextResponse.json({ error: 'Missing attempt or paper id' }, { status: 400 });
    }

    // 1. User-scoped Redis cache
    try {
      const cached = await redis.get(diagnosticReportCacheKey(decodedId, userId));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed?.overview?.questionsAttempted > 0 && isUsableReport(parsed)) {
          return NextResponse.json({ status: 'SUCCESS', source: 'redis_cache', report: parsed });
        }
      }
    } catch { }

    // 2. PostgreSQL, only reports for this student's attempts
    try {
      const dbGuidance = await prisma.aIGuidanceReport.findFirst({
        where: {
          reportVersion: PERSONALIZED_REPORT_VERSION,
          attempt: { studentId: userId, OR: [{ id: decodedId }, { paperId: decodedId }] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (dbGuidance?.reportJson) {
        const parsed = typeof dbGuidance.reportJson === 'string' ? JSON.parse(dbGuidance.reportJson) : dbGuidance.reportJson;
        if (isUsableReport(parsed)) {
          return NextResponse.json({ status: 'SUCCESS', source: 'postgres_db', report: dbGuidance.reportJson });
        }
      }
    } catch { }

    // 3. Deterministic baseline from the user's own attempt
    const report = await buildBaselineReport(decodedId, userId);
    if (!report) {
      return NextResponse.json({ error: 'Attempt data not found' }, { status: 404 });
    }
    return NextResponse.json({ status: 'SUCCESS', source: 'deterministic_engine', report });
  } catch (err: any) {
    console.error('[DiagnosticReportAPI] GET error:', err);
    return NextResponse.json({ error: 'Failed to generate diagnostic report' }, { status: 500 });
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return unauthorized();

    const limit = await rateLimit(`diagnostic-report:${userId}`, 10, 3600);
    if (!limit.allowed) return tooManyRequests(limit.retryAfterSec);

    const { id } = await params;
    const decodedId = decodeURIComponent(id || '').trim();
    if (!decodedId) {
      return NextResponse.json({ error: 'Missing attempt or paper id' }, { status: 400 });
    }

    const report = await generatePersonalizedReport(decodedId, userId);
    if (!report) {
      return NextResponse.json({ error: 'Attempt data not found' }, { status: 404 });
    }
    return NextResponse.json({ status: 'SUCCESS', source: 'llm_synthesized', report });
  } catch (err: any) {
    console.error('[DiagnosticReportAPI] POST error:', err);
    return NextResponse.json({ error: 'Failed to generate diagnostic report' }, { status: 500 });
  }
}

export const dynamic = 'force-dynamic';
