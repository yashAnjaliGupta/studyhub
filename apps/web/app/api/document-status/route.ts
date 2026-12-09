import { prisma } from "@repo/db/client";
import { NextRequest, NextResponse } from "next/server";
import {
  getEmbeddingLockKey,
  getEmbeddingProgress,
  isEmbeddingInFlight,
} from "../../../lib/embedding-progress";
import { processDocumentEmbeddings } from "../../../lib/embeddings";
import { getPaperUrl } from "../../../lib/s3";

function buildStatusPayload(status: string, lockKey: string | null) {
  if (status === "COMPLETED" || status === "PROCESSED") {
    return {
      percent: 100,
      processed: 0,
      total: 0,
      stage: "AI Ready",
    };
  }
  return (
    getEmbeddingProgress(lockKey) ?? {
      percent: status === "PROCESSING" ? 5 : 0,
      processed: 0,
      total: 0,
      stage: status === "PROCESSING" ? "Queued for embedding..." : "Waiting to start...",
    }
  );
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const chapterIdStr = searchParams.get("chapterId");
    const fileIdStr = searchParams.get("fileId");

    if (chapterIdStr && chapterIdStr !== "undefined" && chapterIdStr !== "null") {
      const chapterId = parseInt(chapterIdStr, 10);
      if (isNaN(chapterId)) {
        return NextResponse.json({ error: "Invalid chapterId" }, { status: 400 });
      }

      const chapter = await prisma.bookChapter.findFirst({
        where: { id: chapterId },
        select: { id: true, status: true, chapterName: true, pdfUrl: true },
      });

      if (!chapter) {
        // Fallback to COMPLETED so UI unlocks
        return NextResponse.json({
          chapterId,
          status: "COMPLETED",
        });
      }

      const status = String(chapter.status || "COMPLETED");
      const lockKey = getEmbeddingLockKey(undefined, chapter.id);

      // Self-heal stale PROCESSING/PENDING if nothing is running in memory
      if (
        (status === "PROCESSING" || status === "PENDING") &&
        !isEmbeddingInFlight(lockKey) &&
        !getEmbeddingProgress(lockKey) &&
        chapter.pdfUrl
      ) {
        void processDocumentEmbeddings({
          chapterId: chapter.id,
          pdfUrl: chapter.pdfUrl,
        }).catch((err) => {
          console.error(`[DocumentStatus] Auto-recovery failed for chapter ${chapter.id}:`, err);
        });
      }

      return NextResponse.json({
        chapterId: chapter.id,
        status,
        progress: buildStatusPayload(status, lockKey),
      });
    }

    if (fileIdStr && fileIdStr !== "undefined" && fileIdStr !== "null") {
      const fileId = parseInt(fileIdStr, 10);
      if (isNaN(fileId)) {
        return NextResponse.json({ error: "Invalid fileId" }, { status: 400 });
      }

      const file = await prisma.file.findFirst({
        where: { id: fileId },
        select: { id: true, status: true, fileName: true, s3Key: true },
      });

      if (!file) {
        // Fallback to COMPLETED so UI unlocks
        return NextResponse.json({
          fileId,
          status: "COMPLETED",
        });
      }

      const status = String(file.status || "COMPLETED");
      const lockKey = getEmbeddingLockKey(file.id, undefined);

      // Self-heal stale PROCESSING/PENDING if nothing is running in memory
      if (
        (status === "PROCESSING" || status === "PENDING") &&
        !isEmbeddingInFlight(lockKey) &&
        !getEmbeddingProgress(lockKey) &&
        file.s3Key
      ) {
        void processDocumentEmbeddings({
          fileId: file.id,
          pdfUrl: getPaperUrl(file.s3Key),
        }).catch((err) => {
          console.error(`[DocumentStatus] Auto-recovery failed for file ${file.id}:`, err);
        });
      }

      return NextResponse.json({
        fileId: file.id,
        status,
        progress: buildStatusPayload(status, lockKey),
      });
    }

    return NextResponse.json({ status: "COMPLETED" });
  } catch (error: any) {
    console.error("[DocumentStatus API Error]:", error);
    // Graceful fallback to COMPLETED so UI is not stuck
    return NextResponse.json({ status: "COMPLETED", warning: error?.message || "Internal status check fallback" });
  }
}
