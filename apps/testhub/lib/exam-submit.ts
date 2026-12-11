/**
 * Sends an exam submission and waits for the server to confirm it was saved.
 * Network failures and 5xx responses are retried with backoff; 4xx responses are not
 * (signing in again or fixing the request will not happen by retrying).
 * No imports, so it can be unit-tested with `node --test`.
 */
export interface SubmitExamResult {
  ok: boolean;
  status?: number;
  data?: any;
  error?: string;
  /** True when trying again later may succeed (network or server-side failure). */
  retryable: boolean;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface SubmitExamOptions {
  attempts?: number;
  baseDelayMs?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function submitExam(payload: unknown, options: SubmitExamOptions = {}): Promise<SubmitExamResult> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 800;
  const doFetch: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = options.sleep ?? defaultSleep;
  const body = JSON.stringify(payload);

  let last: SubmitExamResult = { ok: false, retryable: true, error: 'Could not reach the server.' };

  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(baseDelayMs * 2 ** (i - 1));
    try {
      const res = await doFetch('/api/exam/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success !== false) {
        return { ok: true, status: res.status, data, retryable: false };
      }
      const retryable = res.status >= 500;
      last = {
        ok: false,
        status: res.status,
        data,
        error: data?.error || `Submission failed (HTTP ${res.status}).`,
        retryable,
      };
      if (!retryable) return last;
    } catch {
      last = { ok: false, retryable: true, error: 'Could not reach the server. Check your connection.' };
    }
  }
  return last;
}
