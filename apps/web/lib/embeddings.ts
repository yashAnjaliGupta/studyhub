import { prisma, type PrismaClient } from "@repo/db/client";
import {
  sanitizeText,
  chunkText,
  TitanV2EmbeddingProvider,
  getBedrockClient,
  type EmbeddingProvider,
  type PageChunk,
  type PageText,
} from "@repo/ai";
import {
  clearEmbeddingProgress,
  getEmbeddingLockKey,
  isEmbeddingInFlight,
  markEmbeddingInFlight,
  setEmbeddingProgress,
  unmarkEmbeddingInFlight,
} from "./embedding-progress";

export {
  sanitizeText,
  chunkText,
  TitanV2EmbeddingProvider,
  type EmbeddingProvider,
  type PageChunk,
  type PageText,
};

export async function extractPdfPagesText(pdfBuffer: Buffer): Promise<PageText[]> {
  if (typeof globalThis.DOMMatrix === "undefined") {
    try {
      const canvas = await import("@napi-rs/canvas");
      if (canvas.DOMMatrix) (globalThis as any).DOMMatrix = canvas.DOMMatrix;
      if (canvas.DOMPoint) (globalThis as any).DOMPoint = canvas.DOMPoint;
      if (canvas.DOMRect) (globalThis as any).DOMRect = canvas.DOMRect;
      if (canvas.Path2D) (globalThis as any).Path2D = canvas.Path2D;
      if (canvas.ImageData) (globalThis as any).ImageData = canvas.ImageData;
    } catch (e) {
      console.warn("[Embeddings] Could not load @napi-rs/canvas polyfill:", e);
    }
  }

  // Preload pdfjs-dist worker onto globalThis so serverless bundles (e.g. Vercel /var/task)
  // don't fail trying to dynamically import pdf.worker.mjs at runtime.
  if (!(globalThis as any).pdfjsWorker?.WorkerMessageHandler) {
    try {
      const workerMod = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
      if (!(globalThis as any).pdfjsWorker && workerMod) {
        (globalThis as any).pdfjsWorker = workerMod;
      }
    } catch (e) {
      console.warn("[Embeddings] Could not preload pdf.worker.mjs:", e);
    }
  }

  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: pdfBuffer });
  const pdfResult = await parser.getText();

  const pages: PageText[] = [];

  for (const pageItem of pdfResult.pages || []) {
    const trimmed = sanitizeText(pageItem.text || "").trim();
    const chunks = chunkText(trimmed);

    pages.push({
      pageNumber: pageItem.num,
      text: trimmed,
      chunks,
    });
  }

  pages.sort((a, b) => a.pageNumber - b.pageNumber);
  return pages;
}

export async function processDocumentEmbeddings({
  fileId,
  chapterId,
  pdfUrl,
  provider = new TitanV2EmbeddingProvider(),
}: {
  fileId?: number;
  chapterId?: number;
  pdfUrl: string;
  provider?: EmbeddingProvider;
}): Promise<void> {
  const lockKey = getEmbeddingLockKey(fileId, chapterId) ?? pdfUrl;
  if (isEmbeddingInFlight(lockKey)) {
    console.log(`[Embeddings] Skipping duplicate run for ${lockKey} (already in flight).`);
    return;
  }
  markEmbeddingInFlight(lockKey);

  try {
    console.log(`[Embeddings] Starting extraction & vector generation for ${fileId ? `fileId: ${fileId}` : `chapterId: ${chapterId}`}`);
    setEmbeddingProgress(lockKey, {
      percent: 5,
      processed: 0,
      total: 0,
      stage: "Downloading PDF...",
    });

    // 1. Fetch PDF buffer (with 30s timeout so hung downloads don't stick in PROCESSING)
    const res = await fetch(pdfUrl, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) {
      throw new Error(`Failed to fetch PDF from ${pdfUrl}: ${res.statusText}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const pdfBuffer = Buffer.from(arrayBuffer);

    // 2. Extract pages & chunks
    setEmbeddingProgress(lockKey, {
      percent: 10,
      processed: 0,
      total: 0,
      stage: "Extracting text & chunks...",
    });
    const pages = await extractPdfPagesText(pdfBuffer);
    console.log(`[Embeddings] Extracted ${pages.length} pages from PDF`);

    type FlatChunk = {
      pageNumber: number;
      chunkIndex: number;
      text: string;
    };

    const flatChunks: FlatChunk[] = [];
    for (const page of pages) {
      if (!page.text || page.text.trim().length === 0) continue;
      for (const chunk of page.chunks) {
        const cleanChunkText = sanitizeText(chunk.text).trim();
        if (cleanChunkText.length > 0) {
          flatChunks.push({
            pageNumber: page.pageNumber,
            chunkIndex: chunk.index,
            text: cleanChunkText,
          });
        }
      }
    }

    if (flatChunks.length === 0) {
      console.warn(`[Embeddings] No text chunks found in document`);
      await updateDocStatus(prisma, fileId, chapterId, "COMPLETED");
      return;
    }

    // 3. Batch generate embeddings using Provider (15 concurrent chunks per batch)
    console.log(`[Embeddings] Generating embeddings for ${flatChunks.length} chunks via ${provider.name}...`);
    setEmbeddingProgress(lockKey, {
      percent: 12,
      processed: 0,
      total: flatChunks.length,
      stage: "Generating AI embeddings...",
    });

    const chunkTexts = flatChunks.map((c) => c.text);
    const embeddings = await provider.generateBatchEmbeddings(chunkTexts, 15, (completed, total) => {
      const ratio = total > 0 ? completed / total : 1;
      setEmbeddingProgress(lockKey, {
        percent: 12 + ratio * 73, // 12% -> 85%
        processed: completed,
        total,
        stage: `Generating AI embeddings (${completed}/${total})...`,
      });
    });

    // 4. Save PageEmbedding records into Database in batched multi-row inserts
    console.log(`[Embeddings] Saving ${embeddings.length} vector embeddings to pgvector DB...`);
    setEmbeddingProgress(lockKey, {
      percent: 86,
      processed: flatChunks.length,
      total: flatChunks.length,
      stage: "Saving vectors to database...",
    });

    if (fileId) {
      await prisma.$executeRawUnsafe(`DELETE FROM "PageEmbedding" WHERE "fileId" = $1`, fileId);
    } else if (chapterId) {
      await prisma.$executeRawUnsafe(`DELETE FROM "PageEmbedding" WHERE "chapterId" = $1`, chapterId);
    }

    const DB_BATCH_SIZE = 50;
    const targetCol = fileId ? '"fileId"' : '"chapterId"';
    const targetId = fileId ?? chapterId;

    if (targetId !== undefined) {
      for (let start = 0; start < flatChunks.length; start += DB_BATCH_SIZE) {
        const end = Math.min(start + DB_BATCH_SIZE, flatChunks.length);
        const valuesClauses: string[] = [];
        const params: any[] = [];
        let pIdx = 1;

        for (let i = start; i < end; i++) {
          const chunk = flatChunks[i];
          const vectorArray = embeddings[i];
          if (!chunk || !vectorArray) continue;

          const vectorSqlStr = `[${vectorArray.join(",")}]`;
          const id = `emb_${Date.now()}_${i}_${Math.random().toString(36).substring(2, 7)}`;
          const sanitizedChunkText = sanitizeText(chunk.text);

          valuesClauses.push(
            `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, NULL, NULL, false, $${pIdx++}::vector, NOW())`
          );
          params.push(id, targetId, chunk.pageNumber, chunk.chunkIndex, sanitizedChunkText, vectorSqlStr);
        }

        if (valuesClauses.length > 0) {
          await prisma.$executeRawUnsafe(
            `INSERT INTO "PageEmbedding" ("id", ${targetCol}, "pageNumber", "chunkIndex", "text", "diagramSvg", "visualsJson", "hasVisuals", "embedding", "createdAt") VALUES ${valuesClauses.join(", ")}`,
            ...params
          );
          const ratio = flatChunks.length > 0 ? end / flatChunks.length : 1;
          setEmbeddingProgress(lockKey, {
            percent: 86 + ratio * 13, // 86% -> 99%
            processed: end,
            total: flatChunks.length,
            stage: `Saving vectors (${end}/${flatChunks.length})...`,
          });
        }
      }
    }

    // 5. Update Status to COMPLETED
    setEmbeddingProgress(lockKey, {
      percent: 100,
      processed: flatChunks.length,
      total: flatChunks.length,
      stage: "AI Ready",
    });
    await updateDocStatus(prisma, fileId, chapterId, "COMPLETED");
    console.log(`[Embeddings] Successfully completed embedding generation for ${fileId ? `fileId: ${fileId}` : `chapterId: ${chapterId}`}`);
  } catch (error) {
    console.error(`[Embeddings] Processing failed:`, error);
    clearEmbeddingProgress(lockKey);
    await updateDocStatus(prisma, fileId, chapterId, "FAILED");
  } finally {
    unmarkEmbeddingInFlight(lockKey);
  }
}

export async function updateDocStatus(
  prisma: PrismaClient,
  fileId?: number,
  chapterId?: number,
  status: "COMPLETED" | "FAILED" | "PROCESSING" = "COMPLETED"
) {
  if (fileId) {
    await prisma.file.update({
      where: { id: fileId },
      data: { status: status as any },
    });
  } else if (chapterId) {
    await prisma.bookChapter.update({
      where: { id: chapterId },
      data: { status },
    });
  }
}

/**
 * Detects if a text chunk describes a diagram, circuit, graph, or visual setup,
 * and uses Bedrock Claude to generate the inline vector SVG representation.
 */
export async function extractVisualSvgForChunk(_chunkText: string): Promise<{
  diagramSvg: string | null;
  visualsJson: any | null;
  hasVisuals: boolean;
}> {
  // SVG vector generation from PDF text has been deprecated in favor of authentic extracted raster images
  return { diagramSvg: null, visualsJson: null, hasVisuals: false };
}
