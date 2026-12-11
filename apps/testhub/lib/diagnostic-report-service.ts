import { prisma } from '@repo/db/client';
import {
  ANTHROPIC_HAIKU_MODEL,
  getBedrockClient,
  hasAnthropicApiKey,
  invokeAnthropicMessages,
} from '@repo/ai';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { redis } from './redis';
import { evaluateAttempt } from './exam-session';
import { getPaperFromDatabase } from './paper-service';
import { getDynamicPaper } from './dynamic-paper-provider';
import { buildDeterministicDiagnosticReport } from './diagnostic-engine';
import type { CompleteDiagnosticReport } from './diagnostic-types';

export const PERSONALIZED_REPORT_VERSION = 'v2.2-personalized';
const REPORT_TTL_SECONDS = 86400 * 14;

/** Cache key for a user's cached session of their latest attempt on a paper. */
export function paperAttemptCacheKey(paperId: string, userId: string): string {
  return `paper:${paperId}:user:${userId}:latest_attempt`;
}

/** Cache key for a user's diagnostic report (id may be an attempt id or a paper id). */
export function diagnosticReportCacheKey(id: string, userId: string): string {
  return `report:${userId}:${id}`;
}

/**
 * Loads the attempt session for `id` (attempt id or paper id), only if it belongs to `userId`.
 */
export async function getOwnedAttemptSession(id: string, userId: string): Promise<any | null> {
  const decodedId = decodeURIComponent(id).trim();

  // 1. Redis: attempt-keyed entry (must carry the owner's userId) or the user's paper-keyed entry
  try {
    const byAttempt = await redis.get(`exam:${decodedId}:analysis`);
    if (byAttempt) {
      const parsed = JSON.parse(byAttempt);
      if (parsed?.userId === userId && parsed.answers && Object.keys(parsed.answers).length > 0) {
        return parsed;
      }
    }
    const byPaper = await redis.get(paperAttemptCacheKey(decodedId, userId));
    if (byPaper) {
      const parsed = JSON.parse(byPaper);
      if (parsed?.answers && Object.keys(parsed.answers).length > 0) {
        return parsed;
      }
    }
  } catch { }

  // 2. PostgreSQL, scoped to the student
  try {
    const attempt = await prisma.examAttempt.findFirst({
      where: { studentId: userId, OR: [{ id: decodedId }, { paperId: decodedId }] },
      orderBy: { createdAt: 'desc' },
    });
    if (attempt && attempt.config) {
      const config = attempt.config as any;
      return {
        attemptId: attempt.id,
        paperId: attempt.paperId,
        userId,
        startedAt: attempt.startedAt.getTime(),
        submittedAt: attempt.submittedAt?.getTime() || Date.now(),
        answers: config.answers || {},
        review: config.review || [],
        visited: config.visited || [],
        telemetry: config.telemetry || {},
        subjectTimeSpent: config.subjectTimeSpent || {},
      };
    }
  } catch { }

  return null;
}

async function loadPaperForSession(id: string, sessionData: any) {
  const paperRef = String(sessionData?.paperId || id);
  let paper = await getPaperFromDatabase(paperRef);
  if (!paper || !paper.questions || paper.questions.length === 0) {
    paper = getDynamicPaper(paperRef);
  }
  return paper;
}

/** Deterministic report only (no LLM). Returns null when the user has no attempt for `id`. */
export async function buildBaselineReport(id: string, userId: string): Promise<CompleteDiagnosticReport | null> {
  const sessionData = await getOwnedAttemptSession(id, userId);
  if (!sessionData) return null;
  const paper = await loadPaperForSession(id, sessionData);
  const evaluation = evaluateAttempt(paper, sessionData);
  const report = buildDeterministicDiagnosticReport(evaluation, paper, sessionData);
  try {
    await redis.set(diagnosticReportCacheKey(id, userId), JSON.stringify(report), 'EX', REPORT_TTL_SECONDS);
  } catch { }
  return report;
}

/**
 * Builds the report, enriches it with the LLM, and stores it in Redis and PostgreSQL.
 * Returns null when the user has no attempt for `id`.
 */
export async function generatePersonalizedReport(id: string, userId: string): Promise<CompleteDiagnosticReport | null> {
  const sessionData = await getOwnedAttemptSession(id, userId);
  if (!sessionData) return null;

  const paper = await loadPaperForSession(id, sessionData);
  const evaluation = evaluateAttempt(paper, sessionData);
  let report = buildDeterministicDiagnosticReport(evaluation, paper, sessionData);
  report = await enrichDiagnosticReportWithLLM(report);

  const reportJson = JSON.stringify(report);
  try {
    await redis.set(diagnosticReportCacheKey(id, userId), reportJson, 'EX', REPORT_TTL_SECONDS);
    const attemptId = String(sessionData.attemptId || id);
    if (attemptId !== id) {
      await redis.set(diagnosticReportCacheKey(attemptId, userId), reportJson, 'EX', REPORT_TTL_SECONDS);
    }

    // Only persist against an attempt row the user owns
    const owned = await prisma.examAttempt.findFirst({ where: { id: attemptId, studentId: userId }, select: { id: true } });
    if (owned) {
      await prisma.aIGuidanceReport.upsert({
        where: { attemptId_reportVersion: { attemptId, reportVersion: PERSONALIZED_REPORT_VERSION } },
        create: {
          attemptId,
          reportVersion: PERSONALIZED_REPORT_VERSION,
          inputVersion: 'v2',
          status: 'completed',
          reportJson: report as any,
        },
        update: { reportJson: report as any, status: 'completed' },
      });
    }
  } catch (persistErr) {
    console.warn('[DiagnosticReport] Persistence warning:', persistErr);
  }

  return report;
}

/**
 * Enrich baseline report using Anthropic Claude Haiku 5.5 first, then AWS Bedrock LLM with structured JSON output
 */
async function enrichDiagnosticReportWithLLM(
  baseReport: CompleteDiagnosticReport
): Promise<CompleteDiagnosticReport> {
  try {
    const candidateModels = [
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'anthropic.claude-3-5-sonnet-20240620-v1:0',
      'anthropic.claude-3-haiku-20240307-v1:0',
      'us.anthropic.claude-3-5-sonnet-20241022-v2:0',
      'amazon.nova-lite-v1:0',
    ];

    const criticalQsSnippet = baseReport.questions
      .slice(0, 10)
      .map(
        (q) =>
          `Q${q.sequenceNum} [${q.subject} - ${q.topic}]: ${q.outcome}, ${q.timeSpentSeconds}s dwell. Selected: ${q.userAnswerText}, Correct: ${q.correctAnswerText}. Tags: ${q.tags.join(', ')}`
      )
      .join('\n');

    const prompt = `
You are a master JEE/NEET competitive exam strategist and cognitive mentor.
Synthesize an elite diagnostic evaluation in valid JSON matching this exact structure:

EXAM PERFORMANCE:
- Exam: ${baseReport.paperTitle}
- Score: ${baseReport.overview.totalScore} / ${baseReport.overview.maxScore} (${baseReport.overview.percentage}%)
- Accuracy: ${baseReport.overview.accuracyRate}%
- Time Spent: ${baseReport.overview.totalTimeMinutes} mins (Utilization: ${baseReport.overview.timeUtilizationPercent}%)
- Estimated Marks Recoverable from unforced errors: +${baseReport.overview.marksRecoverable} marks
- Net Answer Switch Impact: ${baseReport.journey.switchAnalysis.netMarksImpact} marks across ${baseReport.journey.switchAnalysis.totalSwitches} switches

CRITICAL MISTAKE QUESTIONS:
${criticalQsSnippet}

SUBJECT BREAKDOWNS:
${baseReport.subjects.map((s) => `- ${s.subject}: ${s.scoreAwarded}/${s.maxScore} marks, ${s.accuracyPercent}% accuracy, ${s.timeSpentMinutes}m spent`).join('\n')}

OUTPUT FORMAT: Return ONLY valid JSON with this shape (no markdown fences, no extra text):
{
  "studentArchetype": "E.g., The Methodical Solver with Second-Guess Vulnerability",
  "executiveSummary": "Comprehensive, multi-paragraph personalized diagnosis detailing: 1) Cognitive archetype & temperament analysis, 2) Exact mark leak breakdown (lost to rush errors, second-guessing switches, and time traps), 3) Pacing and subject efficiency comparison, 4) Immediate 3-rule protocol for the next mock.",
  "topStrengths": ["Strength 1", "Strength 2", "Strength 3"],
  "topOpportunities": ["Opportunity 1", "Opportunity 2", "Opportunity 3"],
  "threeGoldenRules": ["Rule 1 for next exam", "Rule 2 for next exam", "Rule 3 for next exam"],
  "subjectDiagnoses": {
    "Physics": "Strategic diagnosis paragraph for Physics",
    "Chemistry": "Strategic diagnosis paragraph for Chemistry",
    "Mathematics": "Strategic diagnosis paragraph for Mathematics"
  },
  "questionInsights": [
    {
      "sequenceNum": 12,
      "whatHappened": "What specifically occurred during the solving attempt",
      "whereDidItGoWrong": "Root cause concept or calculation trap",
      "actionableChecklist": ["Action 1 specific to this question and error pattern", "Action 2", "Action 3"]
    }
  ]
}
`;

    const applyEnrichmentText = (text: string) => {
      const cleaned = text.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleaned);

      // Merge LLM insights into base report
      if (parsed.studentArchetype) baseReport.overview.studentArchetype = parsed.studentArchetype;
      if (parsed.executiveSummary) baseReport.overview.executiveSummary = parsed.executiveSummary;
      if (Array.isArray(parsed.topStrengths) && parsed.topStrengths.length > 0) baseReport.overview.topStrengths = parsed.topStrengths;
      if (Array.isArray(parsed.topOpportunities) && parsed.topOpportunities.length > 0) baseReport.overview.topOpportunities = parsed.topOpportunities;
      if (Array.isArray(parsed.threeGoldenRules) && parsed.threeGoldenRules.length > 0) baseReport.overview.threeGoldenRules = parsed.threeGoldenRules;

      if (parsed.subjectDiagnoses) {
        baseReport.subjects.forEach((subj) => {
          if (parsed.subjectDiagnoses[subj.subject]) {
            subj.diagnosis = parsed.subjectDiagnoses[subj.subject];
          }
        });
      }

      if (Array.isArray(parsed.questionInsights)) {
        parsed.questionInsights.forEach((insight: any) => {
          const matchedQ = baseReport.questions.find((q) => q.sequenceNum === insight.sequenceNum);
          if (matchedQ) {
            if (insight.whatHappened) matchedQ.whatHappened = insight.whatHappened;
            if (insight.whereDidItGoWrong) matchedQ.whereDidItGoWrong = insight.whereDidItGoWrong;
            if (Array.isArray(insight.actionableChecklist)) matchedQ.actionableChecklist = insight.actionableChecklist;
          }
        });
      }
    };

    // 1. Primary: Direct Anthropic API (Claude Haiku 5.5)
    let enriched = false;
    if (hasAnthropicApiKey()) {
      try {
        const text = await invokeAnthropicMessages({
          model: ANTHROPIC_HAIKU_MODEL,
          messages: [{ role: 'user', content: prompt }],
          maxTokens: 1800,
          temperature: 0.3,
        });
        if (text) {
          applyEnrichmentText(text);
          console.log(`[DiagnosticReportAPI] Successfully enriched diagnostic report with Anthropic model ${ANTHROPIC_HAIKU_MODEL}`);
          enriched = true;
        }
      } catch (anthropicErr: any) {
        console.warn(`[DiagnosticReportAPI] Anthropic ${ANTHROPIC_HAIKU_MODEL} failed, falling back to AWS Bedrock:`, anthropicErr?.message || anthropicErr);
      }
    }

    // 2. Fallback: AWS Bedrock
    if (!enriched) {
      const client = getBedrockClient();
      for (const mId of candidateModels) {
        try {
          const cmd = new ConverseCommand({
            modelId: mId,
            messages: [{ role: 'user', content: [{ text: prompt }] }],
            inferenceConfig: {
              maxTokens: 1800,
              temperature: 0.3,
              topP: 0.9,
            },
          });
          const res = await client.send(cmd);
          const text = res.output?.message?.content?.[0]?.text;
          if (text) {
            applyEnrichmentText(text);
            console.log(`[DiagnosticReportAPI] Successfully enriched diagnostic report with LLM model ${mId}`);
            break;
          }
        } catch (err: any) {
          console.warn(`[DiagnosticReportAPI] Model ${mId} failed:`, err?.message || err);
        }
      }
    }
  } catch (err) {
    console.error('[DiagnosticReportAPI] LLM enrichment error:', err);
  }

  return baseReport;
}
