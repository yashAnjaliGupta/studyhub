import { NextResponse } from 'next/server';
import { prisma } from '@repo/db/client';
import { getSessionUserId, unauthorized } from '@repo/auth';
import { redis } from '../../../../../lib/redis';
import { paperAttemptCacheKey } from '../../../../../lib/diagnostic-report-service';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return unauthorized();

    const { id } = await params;
    if (!id) {
      return NextResponse.json({ error: 'Missing attempt or paper id' }, { status: 400 });
    }

    const decodedId = decodeURIComponent(id).trim();

    // 1. Redis: this user's latest attempt on the paper, or the attempt itself if they own it
    try {
      let parsed: any = null;
      const byPaper = await redis.get(paperAttemptCacheKey(decodedId, userId));
      if (byPaper) {
        parsed = JSON.parse(byPaper);
      } else {
        const byAttempt = await redis.get(`exam:${decodedId}:analysis`);
        const candidate = byAttempt ? JSON.parse(byAttempt) : null;
        if (candidate?.userId === userId) parsed = candidate;
      }
      if (parsed) {
        const target = parsed;

        return NextResponse.json({
          status: 'SUCCESS',
          source: 'redis',
          attemptId: target.attemptId || decodedId,
          paperId: target.paperId || decodedId,
          paperTitle: target.paperTitle,
          durationSeconds: target.durationSeconds || 10800,
          timeSpentSeconds: target.timeSpentSeconds || (target.humanReadableReport?.scores?.totalTimeSpentMinutes ? target.humanReadableReport.scores.totalTimeSpentMinutes * 60 : 3600),
          answers: target.answers || {},
          review: target.review || [],
          visited: target.visited || [],
          telemetry: target.telemetry || {},
          subjectTimeSpent: target.subjectTimeSpent || {},
          humanReadableReport: target.humanReadableReport || target.report || target,
        });
      }
    } catch {}

    // 2. Query PostgreSQL (only this student's attempts)
    const attempt = await prisma.examAttempt.findFirst({
      where: {
        studentId: userId,
        OR: [
          { id: decodedId },
          { paperId: decodedId },
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: {
        guidanceReports: true,
      },
    });

    if (!attempt) {
      return NextResponse.json({ status: 'NOT_FOUND', message: 'No attempt found' }, { status: 404 });
    }

    const config = (attempt.config as any) || {};
    const guidance = attempt.guidanceReports?.[0];

    return NextResponse.json({
      status: 'SUCCESS',
      source: 'database',
      attemptId: attempt.id,
      paperId: attempt.paperId,
      startedAt: attempt.startedAt.getTime(),
      submittedAt: attempt.submittedAt?.getTime() || Date.now(),
      score: config.score,
      maxScore: config.maxScore,
      accuracyRate: config.accuracyRate,
      answers: config.answers || {},
      review: config.review || [],
      visited: config.visited || [],
      telemetry: config.telemetry || {},
      subjectTimeSpent: config.subjectTimeSpent || {},
      humanReadableReport: config.humanReadableReport || guidance?.reportJson || null,
      aiReport: (guidance as any)?.coachingPlan || (guidance as any)?.reportJson?.coachingPlan || null,
    });
  } catch (error: any) {
    console.error('[AttemptAPI] Error loading attempt:', error);
    return NextResponse.json({ error: 'Failed to load attempt' }, { status: 500 });
  }
}

export const dynamic = 'force-dynamic';
