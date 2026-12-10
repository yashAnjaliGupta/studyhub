import { Resend } from "resend";

export interface FeedbackEmailPayload {
  id: string;
  submittedAt: string;
  overallRating: number | null;
  categories: string[];
  aspectRatings: {
    usability: number | null;
    rendering: number | null;
    analytics: number | null;
  };
  wouldRecommend: string | null;
  improvements: string;
  bugDetails: string;
  examId: string | null;
  email: string | null;
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderStars(rating: number | null): string {
  if (!rating) return "Not rated";
  return `${"★".repeat(rating)}${"☆".repeat(5 - rating)} (${rating}/5)`;
}

export async function sendFeedbackEmail(
  payload: FeedbackEmailPayload
): Promise<{ sent: boolean }> {
  const apiKey = process.env.RESEND_API_KEY;
  const toEmail = process.env.FEEDBACK_TO_EMAIL || "support@yashguptaiiit.in";
  const fromEmail =
    process.env.RESEND_FROM_EMAIL || "TestHub <support@yashguptaiiit.in>";

  if (!apiKey) {
    console.warn(
      "[Resend Warning] RESEND_API_KEY not configured. Feedback logged only:",
      payload.id
    );
    return { sent: false };
  }

  const resend = new Resend(apiKey);
  const ratingBadge = payload.overallRating
    ? `${payload.overallRating}/5 ★`
    : "No Rating";
  const subject = `[TestHub Feedback] ${ratingBadge}${
    payload.examId ? ` • Paper #${payload.examId}` : ""
  }`;

  const categoriesHtml =
    payload.categories.length > 0
      ? payload.categories.map((c) => escapeHtml(c)).join(", ")
      : "None selected";

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px;background:#f4f7fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1c2d45;">
  <div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #d9e1ec;border-radius:12px;overflow:hidden;">
    <div style="background:#0c192c;padding:20px 24px;color:#ffffff;">
      <p style="margin:0;font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#60a5fa;">TestHub Exam Portal</p>
      <h1 style="margin:6px 0 0;font-size:20px;font-weight:700;">New Portal Feedback Received</h1>
    </div>
    <div style="padding:24px;">
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <tr>
          <td style="padding:8px 0;color:#68778b;width:180px;">Overall Rating</td>
          <td style="padding:8px 0;font-weight:700;color:#c66a00;">${escapeHtml(renderStars(payload.overallRating))}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#68778b;">Categories</td>
          <td style="padding:8px 0;">${categoriesHtml}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#68778b;">Navigation &amp; Timer</td>
          <td style="padding:8px 0;">${payload.aspectRatings.usability ? `${payload.aspectRatings.usability}/5` : "—"}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#68778b;">Math &amp; Question Clarity</td>
          <td style="padding:8px 0;">${payload.aspectRatings.rendering ? `${payload.aspectRatings.rendering}/5` : "—"}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#68778b;">Results &amp; AI Plan</td>
          <td style="padding:8px 0;">${payload.aspectRatings.analytics ? `${payload.aspectRatings.analytics}/5` : "—"}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#68778b;">Would Recommend</td>
          <td style="padding:8px 0;">${payload.wouldRecommend ? escapeHtml(payload.wouldRecommend) : "—"}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#68778b;">Paper / Exam ID</td>
          <td style="padding:8px 0;">${payload.examId ? escapeHtml(payload.examId) : "—"}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#68778b;">User Email</td>
          <td style="padding:8px 0;">${payload.email ? escapeHtml(payload.email) : "Anonymous"}</td>
        </tr>
      </table>

      ${
        payload.improvements
          ? `<div style="margin-top:20px;padding:14px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;">
              <p style="margin:0 0 6px;font-size:12px;font-weight:700;text-transform:uppercase;color:#102a56;">Experience &amp; Suggestions</p>
              <p style="margin:0;font-size:14px;line-height:1.6;white-space:pre-wrap;">${escapeHtml(payload.improvements)}</p>
            </div>`
          : ""
      }

      ${
        payload.bugDetails
          ? `<div style="margin-top:14px;padding:14px 16px;background:#fff8ed;border:1px solid #f5ddb6;border-radius:8px;">
              <p style="margin:0 0 6px;font-size:12px;font-weight:700;text-transform:uppercase;color:#a95d00;">Reported Bug / Question Issue</p>
              <p style="margin:0;font-size:14px;line-height:1.6;white-space:pre-wrap;">${escapeHtml(payload.bugDetails)}</p>
            </div>`
          : ""
      }

      <p style="margin:20px 0 0;font-size:11px;color:#94a3b8;">
        Ref: ${escapeHtml(payload.id)} • Submitted at ${escapeHtml(payload.submittedAt)}
      </p>
    </div>
  </div>
</body>
</html>`;

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const replyTo =
    payload.email && emailRegex.test(payload.email) ? payload.email : undefined;

  const { error } = await resend.emails.send({
    from: fromEmail,
    to: toEmail,
    replyTo,
    subject,
    html,
  });

  if (error) {
    console.error("[Resend Feedback Error]", error);
    throw new Error(error.message || "Failed to send feedback email via Resend.");
  }

  return { sent: true };
}
