import { NextResponse } from 'next/server';
import { prisma, Prisma } from '@repo/db/client';
import { parsePageParams, pageMeta } from '../../../lib/pagination';
import {
  cachedJson,
  PAPERS_SUMMARY_KEY,
  SUMMARY_TTL_SECONDS,
} from '../../../lib/cache';
import {
  displaySubject,
  extractYearFromPath,
  papersListWhere,
  type PaperSource,
} from '../../../lib/papers-query';
import { loadPapersSummary } from './summary/route';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const { page, pageSize, skip } = parsePageParams(searchParams);

    const subjectParam = searchParams.get('subject')?.trim() || '';
    const yearRaw = searchParams.get('year')?.trim() || '';
    const className = searchParams.get('className')?.trim() || undefined;
    const exam = searchParams.get('exam')?.trim() || undefined;
    const q = searchParams.get('q')?.trim() || undefined;

    let year: number | undefined;
    if (yearRaw) {
      const parsedYear = Number.parseInt(yearRaw, 10);
      if (Number.isFinite(parsedYear)) {
        year = parsedYear;
      }
    }

    let sources: PaperSource[] | undefined;
    if (subjectParam) {
      const { value: summary } = await cachedJson(
        PAPERS_SUMMARY_KEY,
        SUMMARY_TTL_SECONDS,
        loadPapersSummary
      );
      const matchedSubject =
        summary.subjects.find((s) => s.subject === subjectParam) ??
        summary.subjects.find(
          (s) => s.subject.toLowerCase() === subjectParam.toLowerCase()
        );
      sources = matchedSubject ? matchedSubject.sources : [];
    }

    const where = papersListWhere({
      sources,
      year,
      className,
      exam,
      q,
    }) as Prisma.FileWhereInput;

    const [total, files] = await prisma.$transaction([
      prisma.file.count({ where }),
      prisma.file.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: [{ year: 'desc' }, { fileName: 'asc' }],
        select: {
          id: true,
          fileName: true,
          exam: true,
          className: true,
          subject: true,
          year: true,
          s3Key: true,
          fileSize: true,
          status: true,
        },
      }),
    ]);

    const fileNames = files.map((f) => f.fileName.trim()).filter(Boolean);
    const extractedPapers =
      fileNames.length > 0
        ? await prisma.paper.findMany({
            where: {
              title: { in: fileNames, mode: 'insensitive' },
            },
            select: {
              id: true,
              title: true,
              subject: true,
              examType: true,
              year: true,
              totalMarks: true,
              durationMin: true,
              _count: {
                select: { questions: true },
              },
            },
          })
        : [];

    const papersByTitle = new Map<string, (typeof extractedPapers)[number]>();
    for (const p of extractedPapers) {
      papersByTitle.set(p.title.trim().toLowerCase(), p);
    }

    const studyhubBaseUrl = (
      process.env.NEXT_PUBLIC_STUDYHUB_URL || 'https://studyhub.yashguptaiiit.in'
    ).replace(/\/+$/, '');

    const items = files.map((f) => {
      const match = papersByTitle.get(f.fileName.trim().toLowerCase());
      const rawExam = (f.exam || 'Other').trim();
      const examName = rawExam.replace(/_/g, ' ');
      const cleanSubject = displaySubject(f.subject, f.exam);
      const resolvedYear =
        f.year && f.year >= 2000 && f.year <= 2030
          ? f.year
          : match?.year
          ? match.year
          : extractYearFromPath(f.s3Key, f.fileName);

      const resolvedClass = f.className || 'Class X';
      const rawSubject = f.subject || cleanSubject;
      const pdfViewerUrl = `${studyhubBaseUrl}/${encodeURIComponent(rawExam)}/${encodeURIComponent(resolvedClass)}/${encodeURIComponent(rawSubject)}/${encodeURIComponent(f.fileName)}`;

      return {
        id: f.id,
        fileName: f.fileName,
        cleanTitle: f.fileName.replace(/\.pdf$/i, '').replace(/_/g, ' '),
        exam: examName,
        rawExam,
        className: resolvedClass,
        subject: cleanSubject,
        rawSubject,
        year: resolvedYear,
        fileSize: f.fileSize,
        status: f.status,
        isExtracted: Boolean(match && match._count.questions > 0),
        questionCount: match ? match._count.questions : 0,
        totalMarks: match?.totalMarks || (cleanSubject === 'Mathematics' ? 80 : 100),
        durationMin: match?.durationMin || 180,
        paperId: match?.id || null,
        pdfViewerUrl,
      };
    });

    return NextResponse.json({
      success: true,
      items,
      ...pageMeta(total, page, pageSize),
    });
  } catch (error) {
    console.error('Error fetching papers:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch question papers' },
      { status: 500 }
    );
  }
}
