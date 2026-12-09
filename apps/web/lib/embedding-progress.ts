export interface EmbeddingProgress {
  percent: number;
  processed: number;
  total: number;
  stage: string;
  updatedAt: number;
}

declare global {
  var __studyhubEmbeddingProgress: Map<string, EmbeddingProgress> | undefined;
  var __studyhubInFlightEmbeddings: Set<string> | undefined;
}

const progressStore: Map<string, EmbeddingProgress> =
  globalThis.__studyhubEmbeddingProgress ?? new Map<string, EmbeddingProgress>();

if (!globalThis.__studyhubEmbeddingProgress) {
  globalThis.__studyhubEmbeddingProgress = progressStore;
}

const inFlightStore: Set<string> =
  globalThis.__studyhubInFlightEmbeddings ?? new Set<string>();

if (!globalThis.__studyhubInFlightEmbeddings) {
  globalThis.__studyhubInFlightEmbeddings = inFlightStore;
}

export function isEmbeddingInFlight(key: string | null): boolean {
  if (!key) return false;
  return inFlightStore.has(key);
}

export function markEmbeddingInFlight(key: string | null): void {
  if (!key) return;
  inFlightStore.add(key);
}

export function unmarkEmbeddingInFlight(key: string | null): void {
  if (!key) return;
  inFlightStore.delete(key);
}

export function getEmbeddingLockKey(fileId?: number, chapterId?: number): string | null {
  if (typeof fileId === "number" && !isNaN(fileId)) return `file:${fileId}`;
  if (typeof chapterId === "number" && !isNaN(chapterId)) return `chapter:${chapterId}`;
  return null;
}

export function setEmbeddingProgress(key: string | null, progress: Omit<EmbeddingProgress, "updatedAt">): void {
  if (!key) return;
  progressStore.set(key, {
    ...progress,
    percent: Math.max(0, Math.min(100, Math.round(progress.percent))),
    updatedAt: Date.now(),
  });
}

export function getEmbeddingProgress(key: string | null): EmbeddingProgress | null {
  if (!key) return null;
  return progressStore.get(key) ?? null;
}

export function clearEmbeddingProgress(key: string | null): void {
  if (!key) return;
  progressStore.delete(key);
}
