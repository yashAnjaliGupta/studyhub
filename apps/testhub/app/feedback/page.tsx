'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState, type FormEvent } from 'react';
import { useSession } from 'next-auth/react';
import {
  CheckCircle2,
  MessageSquareHeart,
  Send,
  Star,
  AlertCircle,
  Sparkles,
  RotateCcw,
} from 'lucide-react';
import { PageContainer, PageHeading, Panel } from '../../components/ui';

const FEEDBACK_CATEGORIES = [
  'Exam Interface & Timer',
  'Question & Math Rendering',
  'Results & Scorecard',
  'Detailed Analysis',
  'AI Study Plan',
  'Performance / Speed',
  'Other',
] as const;

const RATING_LABELS: Record<number, string> = {
  1: 'Needs major work',
  2: 'Below expectations',
  3: 'Good overall',
  4: 'Very good',
  5: 'Excellent',
};

function AspectRatingRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (val: number) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/60 px-4 py-3">
      <span className="text-sm font-medium text-[#1c2d45]">{label}</span>
      <div className="flex items-center gap-1.5" role="group" aria-label={label}>
        {[1, 2, 3, 4, 5].map((num) => {
          const active = value === num;
          return (
            <button
              key={num}
              type="button"
              onClick={() => onChange(active ? 0 : num)}
              className={`grid size-8 place-items-center rounded-md text-xs font-bold transition ${
                active
                  ? 'bg-[#0875f9] text-white shadow-xs'
                  : 'border border-[#d9e1ec] bg-white text-[#68778b] hover:border-[#0875f9] hover:text-[#0875f9]'
              }`}
            >
              {num}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function FeedbackFormContent() {
  const searchParams = useSearchParams();
  const { data: session } = useSession();

  const initialExamId = searchParams.get('examId') || '';

  const [overallRating, setOverallRating] = useState<number>(0);
  const [hoverRating, setHoverRating] = useState<number>(0);
  const [categories, setCategories] = useState<string[]>([]);
  const [usabilityRating, setUsabilityRating] = useState<number>(0);
  const [renderingRating, setRenderingRating] = useState<number>(0);
  const [analyticsRating, setAnalyticsRating] = useState<number>(0);
  const [wouldRecommend, setWouldRecommend] = useState<string>('');
  const [improvements, setImprovements] = useState<string>('');
  const [bugDetails, setBugDetails] = useState<string>('');
  const [examId, setExamId] = useState<string>(initialExamId);
  const [email, setEmail] = useState<string>('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(null);

  useEffect(() => {
    if (session?.user?.email && !email) {
      setEmail(session.user.email);
    }
  }, [session?.user?.email, email]);

  const toggleCategory = (cat: string) => {
    setCategories((prev) =>
      prev.includes(cat) ? prev.filter((item) => item !== cat) : [...prev, cat]
    );
  };

  const resetForm = () => {
    setOverallRating(0);
    setHoverRating(0);
    setCategories([]);
    setUsabilityRating(0);
    setRenderingRating(0);
    setAnalyticsRating(0);
    setWouldRecommend('');
    setImprovements('');
    setBugDetails('');
    setError(null);
    setSubmittedId(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (overallRating === 0 && !improvements.trim() && !bugDetails.trim()) {
      setError('Please select an overall star rating or share written feedback before submitting.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          overallRating,
          categories,
          usabilityRating,
          renderingRating,
          analyticsRating,
          wouldRecommend,
          improvements,
          bugDetails,
          examId,
          email,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Could not submit feedback.');
      }
      setSubmittedId(data.id || 'submitted');
    } catch (err: any) {
      setError(err?.message || 'Something went wrong. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  if (submittedId) {
    return (
      <PageContainer className="max-w-3xl">
        <Panel className="p-8 sm:p-10 text-center">
          <div className="mx-auto grid size-14 place-items-center rounded-full bg-[#e7f8ee] text-[#258747]">
            <CheckCircle2 className="size-8" />
          </div>
          <h1 className="mt-5 text-2xl font-bold text-[#102a56]">
            Thank you for your feedback!
          </h1>
          <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-[#68778b]">
            Your input helps us improve the TestHub CBT exam experience, math rendering, and AI study diagnostics.
          </p>
          <p className="mt-3 text-xs font-mono text-slate-400">Reference ID: {submittedId}</p>

          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={resetForm}
              className="inline-flex items-center gap-2 rounded-lg border border-[#d9e1ec] bg-white px-4 py-2.5 text-sm font-semibold text-[#1c2d45] hover:bg-slate-50 transition"
            >
              <RotateCcw className="size-4" />
              Submit Another Response
            </button>
            <Link
              href="/papers"
              className="rounded-lg bg-[#0875f9] px-5 py-2.5 text-sm font-bold text-white hover:bg-blue-700 transition"
            >
              Browse Question Papers
            </Link>
          </div>
        </Panel>
      </PageContainer>
    );
  }

  const displayedRating = hoverRating || overallRating;

  return (
    <PageContainer className="max-w-5xl">
      <PageHeading
        eyebrow="Exam Portal Feedback"
        title="Help us improve TestHub"
        description="Share your experience with the CBT exam simulator, question rendering, results scorecard, and AI study guidance."
        action={
          <Link
            href="/papers"
            className="rounded-lg border border-[#d9e1ec] bg-white px-4 py-2 text-sm font-semibold text-[#0875f9] hover:bg-blue-50 transition"
          >
            Back to Papers
          </Link>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <Panel className="p-5 sm:p-7">
          <form onSubmit={handleSubmit} className="space-y-6">
            {error && (
              <div className="flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {/* 1. Overall Star Rating */}
            <div>
              <label className="block text-sm font-bold text-[#102a56]">
                1. How was your overall experience with the exam portal?
              </label>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1.5">
                  {[1, 2, 3, 4, 5].map((star) => {
                    const filled = star <= displayedRating;
                    return (
                      <button
                        key={star}
                        type="button"
                        onClick={() => setOverallRating(star)}
                        onMouseEnter={() => setHoverRating(star)}
                        onMouseLeave={() => setHoverRating(0)}
                        aria-label={`Rate ${star} out of 5`}
                        className="rounded-lg p-1.5 transition hover:scale-110 focus:outline-none"
                      >
                        <Star
                          className={`size-7 transition ${
                            filled
                              ? 'fill-[#f7941d] text-[#f7941d]'
                              : 'text-slate-300 hover:text-[#f7941d]/60'
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
                {displayedRating > 0 && (
                  <span className="rounded-full bg-[#fff8ed] px-3 py-1 text-xs font-bold text-[#c66a00]">
                    {displayedRating}/5 — {RATING_LABELS[displayedRating]}
                  </span>
                )}
              </div>
            </div>

            {/* 2. Areas of Feedback */}
            <div>
              <label className="block text-sm font-bold text-[#102a56]">
                2. Which parts of the portal are you reviewing?
              </label>
              <p className="mt-0.5 text-xs text-[#68778b]">Select all that apply</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {FEEDBACK_CATEGORIES.map((cat) => {
                  const selected = categories.includes(cat);
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => toggleCategory(cat)}
                      className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                        selected
                          ? 'bg-[#0875f9] text-white shadow-xs'
                          : 'border border-[#d9e1ec] bg-white text-[#1c2d45] hover:border-[#0875f9] hover:text-[#0875f9]'
                      }`}
                    >
                      {cat}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 3. Aspect Ratings */}
            <div>
              <label className="block text-sm font-bold text-[#102a56]">
                3. Rate specific aspects (optional, 1 = poor, 5 = excellent)
              </label>
              <div className="mt-3 space-y-2.5">
                <AspectRatingRow
                  label="Exam navigation & timer usability"
                  value={usabilityRating}
                  onChange={setUsabilityRating}
                />
                <AspectRatingRow
                  label="Question clarity, options & math formatting"
                  value={renderingRating}
                  onChange={setRenderingRating}
                />
                <AspectRatingRow
                  label="Results scorecard, analysis & AI study plan"
                  value={analyticsRating}
                  onChange={setAnalyticsRating}
                />
              </div>
            </div>

            {/* 4. Would Recommend */}
            <div>
              <label className="block text-sm font-bold text-[#102a56]">
                4. Would you recommend TestHub to other aspirants?
              </label>
              <div className="mt-3 flex flex-wrap gap-2.5">
                {['Yes, definitely', 'Maybe', 'Not yet'].map((opt) => {
                  const active = wouldRecommend === opt;
                  return (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setWouldRecommend(active ? '' : opt)}
                      className={`rounded-lg px-4 py-2 text-xs font-semibold transition ${
                        active
                          ? 'bg-[#102a56] text-white'
                          : 'border border-[#d9e1ec] bg-white text-[#1c2d45] hover:bg-slate-50'
                      }`}
                    >
                      {opt}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 5. Written Feedback */}
            <div>
              <label htmlFor="fb-improvements" className="block text-sm font-bold text-[#102a56]">
                5. What worked well, and what should we improve?
              </label>
              <textarea
                id="fb-improvements"
                rows={4}
                maxLength={2000}
                value={improvements}
                onChange={(e) => setImprovements(e.target.value)}
                placeholder="Tell us about your test-taking experience, missing features, or UI improvements..."
                className="mt-2 w-full rounded-lg border border-[#d9e1ec] bg-white px-3.5 py-2.5 text-sm text-[#1c2d45] placeholder:text-slate-400 focus:border-[#0875f9] focus:outline-none focus:ring-2 focus:ring-[#0875f9]/15"
              />
              <p className="mt-1 text-right text-[11px] text-slate-400">
                {improvements.length}/2000
              </p>
            </div>

            {/* 6. Bug / Question Issue */}
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="fb-bug" className="block text-sm font-bold text-[#102a56]">
                  Any bug or question issue? (optional)
                </label>
                <textarea
                  id="fb-bug"
                  rows={3}
                  maxLength={1000}
                  value={bugDetails}
                  onChange={(e) => setBugDetails(e.target.value)}
                  placeholder="e.g. Question #14 option symbol or timer glitch..."
                  className="mt-2 w-full rounded-lg border border-[#d9e1ec] bg-white px-3.5 py-2.5 text-sm text-[#1c2d45] placeholder:text-slate-400 focus:border-[#0875f9] focus:outline-none focus:ring-2 focus:ring-[#0875f9]/15"
                />
              </div>

              <div className="space-y-4">
                <div>
                  <label htmlFor="fb-exam-id" className="block text-sm font-bold text-[#102a56]">
                    Paper / Exam ID (optional)
                  </label>
                  <input
                    id="fb-exam-id"
                    type="text"
                    value={examId}
                    onChange={(e) => setExamId(e.target.value)}
                    placeholder="e.g. 2209"
                    className="mt-2 w-full rounded-lg border border-[#d9e1ec] bg-white px-3.5 py-2 text-sm text-[#1c2d45] placeholder:text-slate-400 focus:border-[#0875f9] focus:outline-none focus:ring-2 focus:ring-[#0875f9]/15"
                  />
                </div>
                <div>
                  <label htmlFor="fb-email" className="block text-sm font-bold text-[#102a56]">
                    Email for follow-up (optional)
                  </label>
                  <input
                    id="fb-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    className="mt-2 w-full rounded-lg border border-[#d9e1ec] bg-white px-3.5 py-2 text-sm text-[#1c2d45] placeholder:text-slate-400 focus:border-[#0875f9] focus:outline-none focus:ring-2 focus:ring-[#0875f9]/15"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-5">
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-2 rounded-lg bg-[#0875f9] px-6 py-2.5 text-sm font-bold text-white shadow-xs transition hover:bg-blue-700 disabled:opacity-60"
              >
                <Send className="size-4" />
                {submitting ? 'Submitting...' : 'Submit Feedback'}
              </button>
            </div>
          </form>
        </Panel>

        {/* Sidebar */}
        <div className="space-y-4">
          <Panel className="p-5 bg-[#edf4ff] border-blue-200">
            <div className="flex items-center gap-2 text-[#0875f9]">
              <MessageSquareHeart className="size-5" />
              <h2 className="text-sm font-bold">Why your feedback matters</h2>
            </div>
            <p className="mt-2 text-sm leading-6 text-[#365579]">
              Every report directly shapes our CBT simulator, math equation rendering, and AI study guidance.
            </p>
          </Panel>

          <Panel className="p-5">
            <div className="flex items-center gap-2 text-[#102a56]">
              <Sparkles className="size-4 text-[#f7941d]" />
              <h2 className="text-sm font-bold">Quick tips</h2>
            </div>
            <ul className="mt-3 space-y-2 text-xs leading-5 text-[#68778b]">
              <li>• Include the Paper ID if you spotted a rendering or answer-key issue.</li>
              <li>• Mention your device or browser if you noticed layout or scrolling glitches.</li>
              <li>• Let us know what analytics or practice modes you want next.</li>
            </ul>
          </Panel>
        </div>
      </div>
    </PageContainer>
  );
}

export default function FeedbackPage() {
  return (
    <Suspense
      fallback={
        <PageContainer className="max-w-5xl py-16 text-center text-sm text-[#68778b]">
          Loading feedback form...
        </PageContainer>
      }
    >
      <FeedbackFormContent />
    </Suspense>
  );
}
