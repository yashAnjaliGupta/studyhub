import { NextResponse } from 'next/server';
import { sendFeedbackEmail } from '@repo/auth/feedback';

interface FeedbackPayload {
  overallRating?: number;
  categories?: string[];
  usabilityRating?: number;
  renderingRating?: number;
  analyticsRating?: number;
  wouldRecommend?: string;
  improvements?: string;
  bugDetails?: string;
  examId?: string;
  email?: string;
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as FeedbackPayload;

    const overallRating = Number(body.overallRating || 0);
    const improvements = typeof body.improvements === 'string' ? body.improvements.trim() : '';
    const bugDetails = typeof body.bugDetails === 'string' ? body.bugDetails.trim() : '';

    if ((overallRating < 1 || overallRating > 5) && !improvements && !bugDetails) {
      return NextResponse.json(
        { error: 'Please provide an overall rating or written feedback before submitting.' },
        { status: 400 }
      );
    }

    const submission = {
      id: `fb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      submittedAt: new Date().toISOString(),
      overallRating: overallRating >= 1 && overallRating <= 5 ? overallRating : null,
      categories: Array.isArray(body.categories) ? body.categories.slice(0, 10) : [],
      aspectRatings: {
        usability: body.usabilityRating || null,
        rendering: body.renderingRating || null,
        analytics: body.analyticsRating || null,
      },
      wouldRecommend: body.wouldRecommend || null,
      improvements,
      bugDetails,
      examId: typeof body.examId === 'string' ? body.examId.trim() : null,
      email: typeof body.email === 'string' ? body.email.trim() : null,
    };

    console.info('[TestHub Feedback]', JSON.stringify(submission));

    await sendFeedbackEmail(submission);

    return NextResponse.json({ success: true, id: submission.id }, { status: 200 });
  } catch (error: any) {
    console.error('[TestHub Feedback API] Error:', error?.message || error);
    return NextResponse.json(
      { error: 'Failed to submit feedback. Please try again.' },
      { status: 500 }
    );
  }
}

export const dynamic = 'force-dynamic';
