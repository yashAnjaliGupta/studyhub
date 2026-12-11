import os
import io
import re
import hashlib
import logging
try:
    import pymupdf
except ImportError:
    import fitz as pymupdf
from PIL import Image
from typing import List, Dict, Any, Optional, Tuple, Union
from ..schemas import Asset, AssetRef
from .figure_layout import analyze_page

logger = logging.getLogger("pdf_parser.diagrams")

class ExtractedDiagram:
    def __init__(
        self,
        page_num: int,
        bbox: Tuple[float, float, float, float],
        image_bytes: bytes,
        ext: str = "webp",
        assigned_question: Optional[int] = None,
        assigned_option: Optional[str] = None,
        caption_context: Optional[str] = None,
        assigned_subquestion: Optional[str] = None,
        kind: str = "raster",
    ):
        self.page_num = page_num
        self.bbox = bbox  # (x0, y0, x1, y1)
        self.image_bytes = image_bytes
        self.ext = ext
        self.assigned_question: Optional[int] = assigned_question
        self.assigned_option: Optional[str] = assigned_option
        self.assigned_subquestion: Optional[str] = assigned_subquestion
        self.caption_context: Optional[str] = caption_context
        self.kind = kind
        self.public_url: Optional[str] = None
        self.asset_id: Optional[str] = None


class DiagramExtractor:
    """
    Extracts figures (raster images and vector drawings) from PDF pages, decides which question,
    sub-question and option each belongs to (see figure_layout.analyze_page), renders each one to
    WebP and registers it in the canonical Asset registry.
    """

    RENDER_DPI = 160
    CROP_PADDING = 3

    def __init__(self, doc: pymupdf.Document, paper_id: str, output_base_dir: Optional[str] = None):
        self.doc = doc
        self.paper_id = paper_id
        self.output_base_dir = output_base_dir
        self.registered_assets: List[Asset] = []
        self.last_seen_q: Optional[int] = None
        self.last_seen_sub: Optional[str] = None
        self.scanned_pages: List[int] = []
        # Printed answers keyed by (page number, 1-based, where the question starts, question number)
        self.printed_answers: Dict[Tuple[int, int], str] = {}
        self._question_page: Dict[int, int] = {}
        self._init_s3()

    def _init_s3(self):
        self.s3_client = None
        self.bucket_name = os.environ.get("AWS_BUCKET_NAME")
        self.cdn_url = (os.environ.get("NEXT_PUBLIC_CDN_URL") or "").rstrip("/")
        self.aws_region = os.environ.get("AWS_REGION", "us-east-1")

        has_creds = bool(os.environ.get("AWS_ACCESS_KEY_ID") and os.environ.get("AWS_SECRET_ACCESS_KEY"))
        if self.bucket_name and has_creds and self.bucket_name != "your-s3-bucket-name":
            try:
                import boto3
                self.s3_client = boto3.client(
                    "s3",
                    region_name=self.aws_region,
                    aws_access_key_id=os.environ.get("AWS_ACCESS_KEY_ID"),
                    aws_secret_access_key=os.environ.get("AWS_SECRET_ACCESS_KEY"),
                )
            except Exception as e:
                logger.warning(f"[DiagramExtractor] S3 client initialization failed: {e}")

    def _upload_to_s3(self, key: str, image_bytes: bytes, content_type: str = "image/webp") -> Optional[str]:
        if not self.s3_client or not self.bucket_name:
            return None
        try:
            self.s3_client.put_object(
                Bucket=self.bucket_name,
                Key=key,
                Body=image_bytes,
                ContentType=content_type,
                CacheControl="public, max-age=31536000, immutable"
            )
            if self.cdn_url:
                return f"{self.cdn_url}/{key}"
            return f"https://{self.bucket_name}.s3.{self.aws_region}.amazonaws.com/{key}"
        except Exception as e:
            logger.warning(f"[DiagramExtractor] Failed to upload diagram to S3 key '{key}': {e}")
            return None

    def _render(self, page, rect: pymupdf.Rect) -> bytes:
        pad = self.CROP_PADDING
        clip = pymupdf.Rect(rect.x0 - pad, rect.y0 - pad, rect.x1 + pad, rect.y1 + pad) & page.rect
        pix = page.get_pixmap(clip=clip, dpi=self.RENDER_DPI, alpha=False)
        pil_img = Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB")
        buf = io.BytesIO()
        pil_img.save(buf, format="WEBP", quality=90)
        return buf.getvalue()

    def extract_page_diagrams(self, page_index: int) -> List[ExtractedDiagram]:
        page = self.doc[page_index]
        page_num = page_index + 1
        try:
            result = analyze_page(page, carry_question=self.last_seen_q, carry_sub=self.last_seen_sub)
        except Exception as e:
            logger.warning(f"[DiagramExtractor] Page {page_num} analysis failed: {e}", exc_info=True)
            return []

        self.last_seen_q, self.last_seen_sub = result.last_question, result.last_sub
        for m in result.markers:
            if m.kind == "question":
                self._question_page[m.value] = page_num
        for q, raw in result.answers:
            if q is not None and q in self._question_page:
                self.printed_answers.setdefault((self._question_page[q], q), raw)
        if result.scanned:
            self.scanned_pages.append(page_num)
            logger.warning(f"[DiagramExtractor] Page {page_num} is a scanned image with no text layer; figures not extracted.")
            return []

        diagrams: List[ExtractedDiagram] = []
        for fig in result.figures:
            try:
                image_bytes = self._render(page, fig.rect)
            except Exception as e:
                logger.warning(f"[DiagramExtractor] Failed to render figure on page {page_num}: {e}")
                continue
            diagrams.append(ExtractedDiagram(
                page_num=page_num,
                bbox=(fig.rect.x0, fig.rect.y0, fig.rect.x1, fig.rect.y1),
                image_bytes=image_bytes,
                ext="webp",
                assigned_question=fig.question,
                assigned_option=fig.option,
                assigned_subquestion=fig.sub,
                caption_context=fig.context,
                kind=fig.kind,
            ))
        return diagrams

    def register_all_diagrams(self, all_diagrams: List[ExtractedDiagram]) -> List[Asset]:
        """Saves diagrams to public storage and builds the canonical Asset registry with spatial context."""
        self.registered_assets = []
        page_counters: Dict[int, int] = {}
        s3_success_count = 0

        clean_paper_id = re.sub(r'[^a-zA-Z0-9_\-]', '_', self.paper_id)

        for diag in all_diagrams:
            p_num = diag.page_num
            idx = page_counters.get(p_num, 0) + 1
            page_counters[p_num] = idx

            asset_id = f"asset_p{p_num}_{idx}"
            diag.asset_id = asset_id
            # Content hash in the file name: re-extracted papers never collide with cached CDN files
            digest = hashlib.sha256(diag.image_bytes).hexdigest()[:10]
            filename = f"{asset_id}_{digest}.{diag.ext}"

            url = None

            # 1. Preferred Production Target: AWS S3 + CDN
            s3_key = f"diagrams/{clean_paper_id}/{filename}"
            s3_url = self._upload_to_s3(s3_key, diag.image_bytes, content_type=f"image/{diag.ext}")
            if s3_url:
                s3_success_count += 1

            # 2. Local filesystem output directory (if available in local monorepo)
            if self.output_base_dir:
                try:
                    target_dir = os.path.join(self.output_base_dir, clean_paper_id)
                    os.makedirs(target_dir, exist_ok=True)
                    file_path = os.path.join(target_dir, filename)
                    with open(file_path, "wb") as f:
                        f.write(diag.image_bytes)
                    if not s3_url:
                        url = f"/diagrams/{clean_paper_id}/{filename}"
                except Exception as io_err:
                    logger.warning(f"[DiagramExtractor] Failed to write local diagram file: {io_err}")

            if s3_url:
                url = s3_url
            elif not url:
                # 3. Fallback when neither S3 nor local disk directory is available
                import base64
                b64 = base64.b64encode(diag.image_bytes).decode("ascii")
                url = f"data:image/{diag.ext};base64,{b64}"

            diag.public_url = url

            desc_parts = [f"Diagram on page {p_num}"]
            if diag.assigned_question:
                where = f"physically situated inside Question {diag.assigned_question}"
                if diag.assigned_subquestion:
                    where += f", part ({diag.assigned_subquestion})"
                desc_parts.append(where)
            if diag.assigned_option:
                desc_parts.append(f"for Option ({diag.assigned_option})")
            if diag.caption_context:
                desc_parts.append(f"context: {diag.caption_context}")

            description = " | ".join(desc_parts)

            x0, y0, x1, y1 = diag.bbox
            self.registered_assets.append(Asset(
                id=asset_id,
                type="diagram",
                url=url,
                pageNumber=p_num,
                description=description,
                bbox=[round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)],
                metadata={
                    "assignedQuestion": diag.assigned_question,
                    "assignedOption": diag.assigned_option,
                    "assignedSubQuestion": diag.assigned_subquestion,
                    "kind": diag.kind,
                    "captionContext": diag.caption_context
                }
            ))

        if s3_success_count > 0:
            logger.info(
                f"[DiagramExtractor] Successfully uploaded {s3_success_count}/{len(all_diagrams)} diagrams "
                f"to S3 bucket '{self.bucket_name}' (CDN prefix: {self.cdn_url or 'S3 Direct'})"
            )

        return self.registered_assets
