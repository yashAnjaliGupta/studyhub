import { NextResponse } from 'next/server';
import { prisma, Prisma } from '@repo/db/client';
import { parsePageParams, pageMeta } from '../../../lib/pagination';
import {
  questionsListWhere,
  resolveAcademicSubject,
} from '../../../lib/questions-query';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const { page, pageSize, skip } = parsePageParams(searchParams);

    const subjectParam = searchParams.get('subject')?.trim() || '';
    const topicParam = searchParams.get('topic')?.trim() || '';
    const topicIdParam = searchParams.get('topicId')?.trim() || '';
    const rawType = searchParams.get('type')?.trim().toLowerCase();
    const typeFilter: 'mcq' | 'numerical' | undefined =
      rawType === 'mcq' || rawType === 'numerical' ? rawType : undefined;
    const q = searchParams.get('q')?.trim() || undefined;

    let resolvedTopic: { id: string | null; name: string; subject: string } | null = null;

    if (topicIdParam) {
      const found = await prisma.topic.findUnique({
        where: { id: topicIdParam },
        select: { id: true, name: true, subject: true },
      });
      if (found) {
        resolvedTopic = found;
      }
    } else if (topicParam) {
      const found = await prisma.topic.findFirst({
        where: {
          name: { equals: topicParam, mode: 'insensitive' },
          ...(subjectParam
            ? { subject: { equals: subjectParam, mode: 'insensitive' } }
            : {}),
        },
        select: { id: true, name: true, subject: true },
      });
      if (found) {
        resolvedTopic = found;
      } else if (topicParam.toLowerCase() === 'general concepts') {
        resolvedTopic = {
          id: null,
          name: 'General Concepts',
          subject: subjectParam || 'Mathematics',
        };
      }
    }

    if (!resolvedTopic) {
      return NextResponse.json({
        success: true,
        topic: {
          id: null,
          name: topicParam || 'Unknown',
          subject: subjectParam,
        },
        counts: { all: 0, mcq: 0, numerical: 0 },
        items: [],
        ...pageMeta(0, page, pageSize),
      });
    }

    const whereAll = questionsListWhere({
      topicId: resolvedTopic.id,
      subject: resolvedTopic.subject,
      q,
    }) as Prisma.QuestionWhereInput;

    const whereMcq = questionsListWhere({
      topicId: resolvedTopic.id,
      subject: resolvedTopic.subject,
      type: 'mcq',
      q,
    }) as Prisma.QuestionWhereInput;

    const whereNumerical = questionsListWhere({
      topicId: resolvedTopic.id,
      subject: resolvedTopic.subject,
      type: 'numerical',
      q,
    }) as Prisma.QuestionWhereInput;

    const wherePage =
      typeFilter === 'mcq'
        ? whereMcq
        : typeFilter === 'numerical'
        ? whereNumerical
        : whereAll;

    const [allCount, mcqCount, numericalCount, rows] = await prisma.$transaction([
      prisma.question.count({ where: whereAll }),
      prisma.question.count({ where: whereMcq }),
      prisma.question.count({ where: whereNumerical }),
      prisma.question.findMany({
        where: wherePage,
        include: {
          topic: true,
          paper: {
            select: {
              id: true,
              title: true,
              examType: true,
              year: true,
              subject: true,
            },
          },
        },
        orderBy: [
          { paper: { year: 'desc' } },
          { paperId: 'asc' },
          { sequenceNum: 'asc' },
        ],
        skip,
        take: pageSize,
      }),
    ]);

    const items = rows.map((row) => {
      const academicSubject = resolveAcademicSubject(
        row.subject,
        row.topic?.subject,
        row.paper?.subject
      );
      const topicName = row.topic?.name || 'General Concepts';
      return {
        id: row.id,
        sequenceNum: row.sequenceNum,
        text: row.text,
        type: row.type,
        marks: row.marks,
        negativeMarks: row.negativeMarks,
        imageUrl: row.imageUrl,
        diagramSvg: row.diagramSvg,
        pageNumber: row.pageNumber,
        solutionText: row.solutionText || null,
        solutionSvg: row.solutionSvg || null,
        correctOptionIds: row.correctOptionIds || [],
        numericalAnswer: row.numericalAnswer || null,
        options: (Array.isArray(row.options) ? (row.options as any[]) : []).map((opt) => ({
          id: opt.id,
          text: opt.text,
          imageUrl: opt.imageUrl,
          isCorrect: opt.isCorrect,
          sequenceNum: opt.sequenceNum,
        })),
        topic: {
          id: row.topic?.id ?? null,
          name: topicName,
          subject: row.topic?.subject || academicSubject,
        },
        paper: row.paper
          ? {
              id: row.paper.id,
              title: row.paper.title,
              examType: row.paper.examType,
              year: row.paper.year,
              subject: row.paper.subject,
            }
          : null,
      };
    });

    const total =
      typeFilter === 'mcq'
        ? mcqCount
        : typeFilter === 'numerical'
        ? numericalCount
        : allCount;

    return NextResponse.json({
      success: true,
      topic: resolvedTopic,
      counts: {
        all: allCount,
        mcq: mcqCount,
        numerical: numericalCount,
      },
      items,
      ...pageMeta(total, page, pageSize),
    });
  } catch (err: any) {
    console.error('[QuestionsAPI] Error querying questions:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to retrieve questions repository' },
      { status: 500 }
    );
  }
}
