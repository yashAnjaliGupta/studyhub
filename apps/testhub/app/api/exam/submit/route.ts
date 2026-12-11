import { NextResponse, after } from 'next/server';
import { prisma } from '@repo/db/client';
import { redis } from '../../../../lib/redis';
import { getDynamicPaper } from '../../../../lib/dynamic-paper-provider';
import { JEE_MAIN_DEFAULT_PAPER } from '../../../../lib/jee-mock-paper';
import { classifyExamTelemetry } from '@repo/exam-core';
import type { Question } from '@repo/exam-core';
import { getSessionUserId, rateLimit, tooManyRequests, unauthorized } from '@repo/auth';
import {
  generatePersonalizedReport,
  paperAttemptCacheKey,
} from '../../../../lib/diagnostic-report-service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 503 the client treats as retryable; the answers stay on the device until a save succeeds. */
function saveFailed(attemptId?: string) {
  return NextResponse.json(
    {
      success: false,
      retryable: true,
      attemptId,
      error: 'We could not save your submission. Your answers are still on this device. Please try submitting again.',
    },
    { status: 503 }
  );
}

export async function POST(req: Request) {
  try {
    // Identity comes only from the server session, never from the request body
    const userId = await getSessionUserId();
    if (!userId) return unauthorized('Please sign in to submit your exam.');

    const limit = await rateLimit(`exam-submit:${userId}`, 30, 3600);
    if (!limit.allowed) return tooManyRequests(limit.retryAfterSec);

    const payload = await req.json();
    const {
      attemptId,
      paperId,
      paperTitle,
      answers = {},
      review = [],
      visited = [],
      telemetry = {},
      subjectTimeSpent = {},
      durationSeconds = 10800,
      timeSpentSeconds = 3600,
      violationsCount = 0,
      autoSubmitted = false,
      autoSubmitReason,
    } = payload;

    if (!paperId) {
      return NextResponse.json({ error: 'Missing paperId in submission payload' }, { status: 400 });
    }

    console.log(`[SubmitRoute] Processing exam submission: attemptId=${attemptId}, paperId=${paperId}, user=${userId}`);

    // 1. Fetch Paper and canonical Questions from PostgreSQL "Paper" table
    let dbPaper = null;
    try {
      dbPaper = await prisma.paper.findFirst({
        where: {
          OR: [
            { id: String(paperId) },
            { title: String(paperId) },
          ],
        },
        include: {
          questions: {
            include: { topic: true },
            orderBy: { sequenceNum: 'asc' },
          },
        },
      });
    } catch (dbErr: any) {
      // A failed lookup is a database outage, not "paper not found": never grade against a mock paper
      console.error('[SubmitRoute] Paper lookup failed:', dbErr?.message || dbErr);
      return saveFailed(typeof attemptId === 'string' ? attemptId : undefined);
    }

    let questions: Question[] = [];
    let activePaperTitle = paperTitle || 'Examination Paper';

    if (dbPaper && dbPaper.questions && dbPaper.questions.length > 0) {
      console.log(`[SubmitRoute] Found canonical Paper in PostgreSQL: "${dbPaper.title}" with ${dbPaper.questions.length} questions`);
      activePaperTitle = dbPaper.title;
      questions = dbPaper.questions.map((q, idx) => {
        const rawOptions = Array.isArray(q.options) ? (q.options as any[]) : [];
        const correctIds = q.correctOptionIds || [];

        return {
          id: q.id,
          text: q.text || '',
          type: q.type || 'mcq_single',
          sequenceNum: q.sequenceNum ?? (idx + 1),
          subject: q.subject || dbPaper.subject,
          topicId: q.topic?.name || 'General Topic',
          marks: q.marks || 4,
          negativeMarks: q.negativeMarks ?? 1,
          options: rawOptions.map((opt: any) => ({
            id: opt.id,
            label: opt.label || '',
            text: opt.text || '',
            isCorrect: Boolean(opt.isCorrect || correctIds.includes(opt.id)),
          })),
          correctOptionId: correctIds[0] || rawOptions.find((o: any) => o.isCorrect)?.id,
          numericalAnswer: q.numericalAnswer,
        };
      });
    } else {
      // Fallback for mock papers or unseeded development tests
      const fallbackPaper = getDynamicPaper(paperId) || JEE_MAIN_DEFAULT_PAPER;
      activePaperTitle = fallbackPaper.title;
      questions = (fallbackPaper.questions || []).map((q: any, idx: number) => ({
        id: q.id || `q_${idx + 1}`,
        text: q.text || '',
        type: q.type || 'mcq_single',
        sequenceNum: q.sequenceNum ?? (idx + 1),
        subject: q.subject || fallbackPaper.subject,
        topicId: q.topic || 'General Topic',
        marks: q.marks || 4,
        negativeMarks: q.negativeMarks ?? 1,
        options: (q.options || []).map((opt: any) => ({
          id: opt.id,
          label: opt.label,
          text: opt.text,
          isCorrect: Boolean(opt.isCorrect),
        })),
        correctOptionId: q.options?.find((o: any) => o.isCorrect)?.id,
        numericalAnswer: q.numericalAnswer,
      }));
    }

    // 2. Run deterministic behavioral classification (< 15ms in-memory)
    let effectiveAttemptId: string =
      typeof attemptId === 'string' && UUID_RE.test(attemptId) ? attemptId : crypto.randomUUID();

    // An attempt id that already belongs to another student is never reused
    const existingAttempt = await prisma.examAttempt
      .findUnique({ where: { id: effectiveAttemptId }, select: { studentId: true } })
      .catch(() => null);
    if (existingAttempt && existingAttempt.studentId !== userId) {
      effectiveAttemptId = crypto.randomUUID();
    }

    const { humanReadableReport, normalizedRecord } = classifyExamTelemetry({
      submission: {
        attemptId: effectiveAttemptId,
        userId: String(userId),
        paperId: String(paperId),
        paperTitle: activePaperTitle,
        submittedAt: Date.now(),
        durationSeconds,
        timeSpentSeconds,
        answers,
        telemetry,
        subjectTimeSpent,
        violationsCount,
        autoSubmitted,
        autoSubmitReason,
      },
      questions,
    });

    // 3. PostgreSQL is the record of the attempt. It must be saved before success is reported;
    //    otherwise the client keeps the answers on the device and offers a retry.
    //    Practice/mock papers that are not in the database have nothing to attach to and are not stored.
    const attemptConfig = {
      score: humanReadableReport.scores.totalAwarded,
      maxScore: humanReadableReport.scores.maxPossible,
      accuracyRate: humanReadableReport.scores.accuracyRate,
      answers,
      review,
      visited,
      telemetry,
      subjectTimeSpent,
      humanReadableReport: humanReadableReport as any,
    } as any;

    let persisted = false;
    if (dbPaper) {
      const now = new Date();
      try {
        await prisma.$transaction([
          prisma.examAttempt.upsert({
            where: { id: effectiveAttemptId },
            create: {
              id: effectiveAttemptId,
              studentId: userId,
              paperId: dbPaper.id,
              status: 'SUBMITTED',
              startedAt: new Date(now.getTime() - (timeSpentSeconds || 3600) * 1000),
              submittedAt: now,
              evaluatedAt: now,
              config: attemptConfig,
            },
            update: {
              status: 'SUBMITTED',
              submittedAt: now,
              evaluatedAt: now,
              config: attemptConfig,
            },
          }),
          prisma.aIGuidanceReport.upsert({
            where: {
              attemptId_reportVersion: {
                attemptId: effectiveAttemptId,
                reportVersion: 'v1.0-telemetry',
              },
            },
            create: {
              attemptId: effectiveAttemptId,
              reportVersion: 'v1.0-telemetry',
              inputVersion: 'v1',
              status: 'completed',
              reportJson: humanReadableReport as any,
            },
            update: {
              reportJson: humanReadableReport as any,
              status: 'completed',
            },
          }),
        ]);
        persisted = true;
        console.log(`[SubmitRoute] Saved ExamAttempt & GuidanceReport for attempt ${effectiveAttemptId}`);
      } catch (pgErr: any) {
        console.error(`[SubmitRoute] Failed to save attempt ${effectiveAttemptId}:`, pgErr?.message || pgErr);
        return saveFailed(effectiveAttemptId);
      }
    }

    // Redis is only a cache (TTL 7 days); a failure here must not fail a saved submission.
    try {
      const sessionJson = JSON.stringify({
        userId,
        attemptId: effectiveAttemptId,
        paperId: dbPaper?.id || paperId,
        paperTitle: activePaperTitle,
        answers,
        review,
        visited,
        telemetry,
        subjectTimeSpent,
        humanReadableReport,
      });
      await Promise.all([
        redis.set(`student:${userId}:latest_exam_analysis`, sessionJson, 'EX', 86400 * 7),
        redis.set(`exam:${effectiveAttemptId}:analysis`, sessionJson, 'EX', 86400 * 7),
        redis.set(paperAttemptCacheKey(String(paperId), userId), sessionJson, 'EX', 86400 * 7),
      ]);
    } catch (cacheErr: any) {
      console.warn('[SubmitRoute] Redis cache write failed (attempt is saved in PostgreSQL):', cacheErr?.message || cacheErr);
    }

    // 4. Pre-generate the diagnostic report after the response is sent
    after(async () => {
      try {
        await generatePersonalizedReport(effectiveAttemptId, userId);
      } catch (err: any) {
        console.warn('[SubmitRoute] Background diagnostic report failed:', err?.message || err);
      }
    });

    return NextResponse.json({
      success: true,
      persisted,
      attemptId: humanReadableReport.attemptId,
      score: humanReadableReport.scores.totalAwarded,
      accuracy: humanReadableReport.scores.accuracyRate,
      report: humanReadableReport,
    });
  } catch (error: any) {
    console.error('[SubmitRoute] Error processing exam submission:', error?.message || error);
    return NextResponse.json({ error: 'Failed to process exam submission' }, { status: 500 });
  }
}

export const dynamic = 'force-dynamic';
