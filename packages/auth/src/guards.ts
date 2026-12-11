import { getServerSession, type Session } from "next-auth";
import { authOptions } from "./index";

/**
 * The id used as ExamAttempt.studentId and in cache keys: the database user id,
 * or the email for older sessions that carry no id.
 */
export function sessionUserId(session: Session | null): string | null {
  if (!session?.user) return null;
  const id = (session.user as { id?: string | number }).id;
  if (id !== undefined && id !== null && String(id) !== "") return String(id);
  return session.user.email || null;
}

/** Signed-in user's id, or null. */
export async function getSessionUserId(): Promise<string | null> {
  return sessionUserId(await getServerSession(authOptions));
}

/** Admin emails from ADMIN_EMAIL (comma-separated). Empty when unset: nobody is admin. */
export function getAdminEmails(): string[] {
  return (process.env.ADMIN_EMAIL || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminSession(session: Session | null): boolean {
  const email = session?.user?.email?.trim().toLowerCase();
  return Boolean(email && getAdminEmails().includes(email));
}

export function unauthorized(message = "Please sign in to continue."): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

export function forbidden(message = "You do not have permission to do this."): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
}
