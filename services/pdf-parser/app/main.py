import sys
import os
import time
import io
import re
import json
import shutil
import logging
import tempfile
import hmac
import socket
import ipaddress
from urllib.parse import urljoin, urlparse
from pathlib import Path
from typing import Optional
try:
    import pymupdf
except ImportError:
    import fitz as pymupdf
from fastapi import FastAPI, UploadFile, File, Form, HTTPException, BackgroundTasks, Depends, Header
from fastapi.middleware.cors import CORSMiddleware
try:
    from dotenv import load_dotenv
except ImportError:
    def load_dotenv(*args, **kwargs):
        pass

# Configure clean, structured logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [%(name)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)
logger = logging.getLogger("pdf_parser.main")

# Load environment variables (AWS Bedrock credentials, CDN URLs)
_file_path = Path(__file__).resolve()
_service_env = _file_path.parent.parent / ".env"
_parents = _file_path.parents
_repo_root = _parents[3] if len(_parents) > 3 else _file_path.parent.parent
_testhub_env = _repo_root / "apps" / "testhub" / ".env"
_root_env = _repo_root / ".env"

if _service_env.exists():
    load_dotenv(dotenv_path=_service_env)
if _testhub_env.exists():
    load_dotenv(dotenv_path=_testhub_env)
if _root_env.exists():
    load_dotenv(dotenv_path=_root_env)

active_providers = []
anthropic_key = (os.environ.get("ANTHROPIC_API_KEY") or "").strip()
if anthropic_key and anthropic_key != "your-anthropic-api-key":
    active_providers.append("Anthropic Claude Haiku 5.5")
if os.environ.get("AWS_ACCESS_KEY_ID"):
    active_providers.append(f"AWS Bedrock ({os.environ.get('AWS_REGION', 'us-east-1')})")
if os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY"):
    active_providers.append("Google Gemini API")

if active_providers:
    logger.info(f"[PDF PARSER] High-fidelity LLM engines active: {', '.join(active_providers)}")
else:
    logger.warning("[PDF PARSER] No LLM credentials found (ANTHROPIC_API_KEY, AWS_ACCESS_KEY_ID, or GEMINI_API_KEY).")


from .schemas import (
    ParseRequest,
    ParseResponse,
    ExamPaper,
    ExtractPageDiagramsRequest,
    ExtractPageDiagramsResponse,
)
from .extractors.layout_detector import LayoutDetector
from .extractors.text_extractor import TextExtractor
from .extractors.diagram_extractor import DiagramExtractor
from .normalizers.assembler import CanonicalAssembler
from .normalizers.answer_key import AnswerKey

# --- Security settings -------------------------------------------------------
# PARSER_API_TOKEN: shared secret; when set, every parse endpoint requires header X-Parser-Token.
# PARSER_ALLOWED_ORIGINS: comma-separated CORS origins (browsers should not call this service).
# PARSER_ALLOW_PRIVATE_URLS=true: allow pdfUrl to point at localhost/private IPs (local dev only).
# PARSER_LOCAL_PDF_ROOT: directory pdfPath must stay inside (default: repository root).
# PARSER_MAX_PDF_MB: maximum PDF size for downloads and uploads (default 50).
PARSER_API_TOKEN = (os.environ.get("PARSER_API_TOKEN") or "").strip()
ALLOW_PRIVATE_URLS = (os.environ.get("PARSER_ALLOW_PRIVATE_URLS") or "").strip().lower() == "true"
LOCAL_PDF_ROOT = os.path.realpath(os.environ.get("PARSER_LOCAL_PDF_ROOT") or str(_repo_root))
MAX_PDF_BYTES = int(float(os.environ.get("PARSER_MAX_PDF_MB") or "50") * 1024 * 1024)
ALLOWED_ORIGINS = [
    o.strip().rstrip("/")  # browsers send the origin without a trailing slash
    for o in (os.environ.get("PARSER_ALLOWED_ORIGINS") or "http://localhost:3000,http://localhost:3001").split(",")
    if o.strip()
]

if not PARSER_API_TOKEN:
    logger.warning("[PDF PARSER] PARSER_API_TOKEN is not set: parse endpoints are unauthenticated. Set it in production.")


def require_parser_token(x_parser_token: Optional[str] = Header(default=None)) -> None:
    if not PARSER_API_TOKEN:
        return
    if not x_parser_token or not hmac.compare_digest(x_parser_token, PARSER_API_TOKEN):
        raise HTTPException(status_code=401, detail="Invalid or missing parser token")


def resolve_local_pdf(pdf_path: str) -> str:
    """Only allow existing .pdf files inside LOCAL_PDF_ROOT."""
    real = os.path.realpath(pdf_path)
    if not real.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="pdfPath must be a .pdf file")
    if os.path.commonpath([real, LOCAL_PDF_ROOT]) != LOCAL_PDF_ROOT:
        raise HTTPException(status_code=400, detail="pdfPath is outside the allowed directory")
    if not os.path.isfile(real):
        raise HTTPException(status_code=404, detail="PDF file not found")
    return real


def validate_public_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=400, detail="pdfUrl must be an http(s) URL")
    if ALLOW_PRIVATE_URLS:
        return
    try:
        infos = socket.getaddrinfo(parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80))
    except socket.gaierror:
        raise HTTPException(status_code=400, detail="pdfUrl host could not be resolved")
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_global:
            raise HTTPException(status_code=400, detail="pdfUrl points to a private or internal address")


async def download_pdf(url: str, dest_path: str, timeout: float = 60.0) -> None:
    """Download with per-hop URL validation and a size cap."""
    import httpx

    target = url
    async with httpx.AsyncClient(follow_redirects=False, timeout=timeout) as client:
        for _ in range(4):
            validate_public_url(target)
            async with client.stream("GET", target) as res:
                if res.status_code in (301, 302, 303, 307, 308) and res.headers.get("location"):
                    target = urljoin(target, res.headers["location"])
                    continue
                if res.status_code != 200:
                    raise HTTPException(status_code=400, detail=f"Failed to download PDF (HTTP {res.status_code})")
                size = 0
                with open(dest_path, "wb") as f:
                    async for chunk in res.aiter_bytes():
                        size += len(chunk)
                        if size > MAX_PDF_BYTES:
                            raise HTTPException(status_code=413, detail="PDF exceeds the maximum allowed size")
                        f.write(chunk)
                return
    raise HTTPException(status_code=400, detail="Too many redirects while downloading PDF")


app = FastAPI(
    title="StudyHub PDF Parsing & Ingestion Microservice",
    version="1.0.0",
    description="High-performance, layout-aware STEM document parser and schema normalizer for TestHub."
)

# Enable CORS for Next.js apps
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "X-Parser-Token"],
)

@app.get("/")
def root():
    return {
        "status": "healthy",
        "service": "pdf-parser",
        "version": "1.0.0",
        "endpoints": {
            "health": "/health",
            "docs": "/docs",
            "parse_paper": "/api/v1/parse-paper",
            "upload_and_parse": "/api/v1/upload-and-parse"
        }
    }

@app.get("/health")
def health_check():
    return {
        "status": "healthy",
        "service": "pdf-parser",
        "version": "1.0.0"
    }

async def process_pdf_document(
    doc: pymupdf.Document,
    paper_title: str,
    paper_id: str,
    exam_type: str = "JEE_MAIN",
    year: int = 2024,
    output_diagrams_dir: Optional[str] = None
) -> ParseResponse:
    start_time = time.time()
    errors = []

    logger.info(f"\n{'='*70}\n[PDF PARSER] INGESTION STARTED: '{paper_title}' (ID: {paper_id})\n  Exam: {exam_type} | Year: {year} | Total Pages: {len(doc)}\n{'='*70}")

    try:
        # Stage 1: Layout & Watermark Analysis
        t0 = time.time()
        layout = LayoutDetector(doc)
        layout_summary = layout.get_summary()
        logger.info(f"[Stage 1] Layout & Watermark Analysis complete in {round((time.time() - t0)*1000, 1)}ms: {layout_summary.get('columns')} layout, {len(layout_summary.get('watermarks', []))} watermarks detected")

        # Stage 2: Reading-order Text Extraction
        t0 = time.time()
        text_extractor = TextExtractor(doc, layout)
        full_text = text_extractor.extract_all_clean_text()
        logger.info(f"[Stage 2] Reading-order Text Extraction complete in {round((time.time() - t0)*1000, 1)}ms ({len(full_text)} characters, {len(full_text.split())} words)")

        # Stage 3: Diagram & Asset Extraction (Canonical Registry)
        t0 = time.time()
        diagram_extractor = DiagramExtractor(doc, paper_id, output_diagrams_dir)
        all_diagrams = []
        for i in range(len(doc)):
            all_diagrams.extend(diagram_extractor.extract_page_diagrams(i))

        registered_assets = diagram_extractor.register_all_diagrams(all_diagrams)
        if diagram_extractor.scanned_pages:
            scanned = sorted(set(diagram_extractor.scanned_pages))  # already 1-based
            layout_summary["scannedPages"] = scanned
            errors.append(
                f"Pages {scanned} are scanned images with no text layer; questions on them need OCR and were not extracted."
            )
        answer_key = AnswerKey.from_text(full_text)
        logger.info(f"[Stage 3] Diagram Extraction complete in {round((time.time() - t0)*1000, 1)}ms: {len(registered_assets)} assets registered, {len(answer_key) + len(diagram_extractor.printed_answers)} printed answers found")

        # Stage 4: Planner-Worker Pipeline Assembly
        t0 = time.time()
        canonical_paper = await CanonicalAssembler.assemble_paper_async(
            full_text=full_text,
            total_pages=len(doc),
            registered_assets=registered_assets,
            answer_key=answer_key,
            printed_answers=diagram_extractor.printed_answers,
            exam_type_hint=exam_type,
            year_hint=year,
            paper_title_hint=paper_title
        )
        logger.info(f"[Stage 4] Planner-Worker Pipeline Assembly complete in {round((time.time() - t0)*1000, 1)}ms")

        # Retrieve and log Document Blueprint
        blueprint_dict = canonical_paper.metadata.get("blueprint")
        if blueprint_dict:
            logger.info(f"\n[PLANNER BLUEPRINT RESULT]\n{json.dumps(blueprint_dict, indent=2)}")

        duration_ms = round((time.time() - start_time) * 1000, 2)

        # Print Final Summary
        logger.info(f"\n{'='*70}\n[FINAL PAPER SUMMARY] Parsed '{paper_title}' in {duration_ms}ms:")
        logger.info(f"  • Total Questions: {len(canonical_paper.questions)}")
        for subj in canonical_paper.subjects:
            sec_details = [f"{sec.title}: {len(sec.questions)} Qs" for sec in subj.sections]
            logger.info(f"    - {subj.name} ({len(subj.questions)} Qs): {', '.join(sec_details)}")
        logger.info(f"{'='*70}\n")

        return ParseResponse(
            success=True,
            paper=canonical_paper,
            errors=errors,
            processingTimeMs=duration_ms,
            detectedLayout=layout_summary,
            plannerBlueprint=blueprint_dict,
            generatedPdfPath=None,
            debugJsonPath=None
        )

    except Exception as e:
        logger.error(f"[PDF PARSER ERROR] Failed to process document: {e}", exc_info=True)
        duration_ms = round((time.time() - start_time) * 1000, 2)
        return ParseResponse(
            success=False,
            paper=None,
            errors=[str(e)],
            processingTimeMs=duration_ms,
            detectedLayout=None
        )

def extract_exam_type_from_path(url_or_path: str, default: str = "Exam") -> str:
    """
    Dynamically extracts the exam/test category from the URL or directory structure,
    without hardcoding specific exam names.
    Examples:
      http://localhost:3000/JEE/common/JEE_Advanced/2025_1_English.pdf -> "JEE_Advanced"
      http://localhost:3000/UPSC/CSE_Prelims/2024.pdf -> "CSE_Prelims"
      http://localhost:3000/GATE/CS/2023.pdf -> "CS"
      http://localhost:3000/NEET/2024/Code_A.pdf -> "NEET"
    """
    if not url_or_path:
        return default
    clean_path = url_or_path.split("?")[0].split("#")[0].replace("\\", "/")
    parts = [p.strip() for p in clean_path.split("/") if p.strip()]

    # Drop protocol, hostname, or port if URL
    dir_parts = [p for p in parts if not (p.endswith(":") or ":" in p)]

    # Exclude filename (last part with extension)
    if dir_parts and "." in dir_parts[-1]:
        dir_parts = dir_parts[:-1]

    generic_words = {"common", "papers", "paper", "files", "file", "uploads", "upload", "static", "media", "data", "input", "output", "pdf", "pdfs", "documents", "admin"}
    meaningful = [p for p in dir_parts if p.lower() not in generic_words and not p.isdigit()]

    if not meaningful:
        return default

    return meaningful[-1]

def extract_year_from_string(s: str, default: int = 2025) -> int:
    m = re.search(r'\b(20[0-3]\d|19[89]\d)\b', s)
    return int(m.group(1)) if m else default

@app.post("/api/v1/parse-paper", response_model=ParseResponse, dependencies=[Depends(require_parser_token)])
async def parse_paper_endpoint(
    req: ParseRequest
):
    if not req.pdfPath and not req.pdfUrl:
        raise HTTPException(status_code=400, detail="Must provide either pdfPath or pdfUrl")

    local_path = resolve_local_pdf(req.pdfPath) if req.pdfPath else None

    # Handle remote download if URL provided
    temp_dir = None
    if req.pdfUrl and not local_path:
        temp_dir = tempfile.mkdtemp()
        local_path = os.path.join(temp_dir, "input.pdf")
        try:
            await download_pdf(req.pdfUrl, local_path, timeout=120.0)
        except Exception:
            shutil.rmtree(temp_dir, ignore_errors=True)
            raise

    url_name = os.path.splitext(os.path.basename(req.pdfUrl.split("?")[0]))[0] if req.pdfUrl else ""
    local_name = os.path.splitext(os.path.basename(local_path))[0]
    file_stem = url_name or local_name
    if file_stem.lower() in ("input", "paper"):
        file_stem = req.paperId or "Exam Paper"

    context_path = req.pdfUrl or local_path or ""

    # Dynamically determine examType: use explicit request param if provided, else extract from path
    if req.examType and req.examType.strip():
        exam_type_str = req.examType.strip()
    else:
        exam_type_str = extract_exam_type_from_path(context_path, default="Exam")

    # Paper title: name = filename without extension (e.g. 2025_1_English)
    paper_title = req.paperTitle or req.examName or file_stem

    # Paper ID: prefer explicit paperId, else file_stem
    paper_id = req.paperId or file_stem

    # Year: prefer explicit year, else extract 4-digit year from path/filename
    year = req.year or extract_year_from_string(f"{context_path} {file_stem}", default=2025)

    # Determine public directory destination if in StudyHub repo
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../../"))
    testhub_diagrams = os.path.join(repo_root, "apps", "testhub", "public", "diagrams")
    if not os.path.exists(testhub_diagrams):
        testhub_diagrams = None

    try:
        doc = pymupdf.open(local_path)
        resp = await process_pdf_document(
            doc=doc,
            paper_title=paper_title,
            paper_id=paper_id,
            exam_type=exam_type_str,
            year=year,
            output_diagrams_dir=testhub_diagrams
        )
        return resp
    finally:
        if temp_dir and os.path.exists(temp_dir):
            shutil.rmtree(temp_dir, ignore_errors=True)

@app.post("/api/v1/upload-and-parse", response_model=ParseResponse, dependencies=[Depends(require_parser_token)])
async def upload_and_parse_endpoint(
    file: UploadFile = File(...),
    examType: Optional[str] = Form(None),
    examName: Optional[str] = Form(None),
    year: Optional[int] = Form(None),
    paperId: Optional[str] = Form(None)
):
    # Derive clean file stem from the uploaded filename
    raw_filename = file.filename or "paper"
    file_stem = os.path.splitext(raw_filename)[0]

    final_exam_type = examType.strip() if (examType and examType.strip()) else extract_exam_type_from_path(raw_filename, default="Exam")
    paper_title = examName or file_stem
    paper_id = paperId or file_stem
    final_year = year or extract_year_from_string(f"{raw_filename} {file_stem}", default=2025)

    contents = await file.read(MAX_PDF_BYTES + 1)
    if len(contents) > MAX_PDF_BYTES:
        raise HTTPException(status_code=413, detail="PDF exceeds the maximum allowed size")
    doc = pymupdf.open(stream=contents, filetype="pdf")

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../../"))
    testhub_diagrams = os.path.join(repo_root, "apps", "testhub", "public", "diagrams")
    if not os.path.exists(testhub_diagrams):
        testhub_diagrams = None

    return await process_pdf_document(
        doc=doc,
        paper_title=paper_title,
        paper_id=paper_id,
        exam_type=final_exam_type,
        year=final_year,
        output_diagrams_dir=testhub_diagrams
    )


@app.post("/api/v1/extract-page-diagrams", response_model=ExtractPageDiagramsResponse, dependencies=[Depends(require_parser_token)])
async def extract_page_diagrams_endpoint(req: ExtractPageDiagramsRequest):
    if not req.pdfPath and not req.pdfUrl:
        raise HTTPException(status_code=400, detail="Must provide either pdfPath or pdfUrl")

    local_path = resolve_local_pdf(req.pdfPath) if req.pdfPath else None
    temp_dir = None
    if req.pdfUrl and not local_path:
        temp_dir = tempfile.mkdtemp()
        local_path = os.path.join(temp_dir, "input.pdf")
        try:
            await download_pdf(req.pdfUrl, local_path, timeout=60.0)
        except HTTPException as e:
            shutil.rmtree(temp_dir, ignore_errors=True)
            return ExtractPageDiagramsResponse(success=False, errors=[str(e.detail)])

    if not local_path or not os.path.exists(local_path):
        if temp_dir and os.path.exists(temp_dir):
            shutil.rmtree(temp_dir, ignore_errors=True)
        return ExtractPageDiagramsResponse(
            success=False,
            errors=[f"PDF file not found at: {local_path}"],
        )

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../../"))
    testhub_diagrams = os.path.join(repo_root, "apps", "testhub", "public", "diagrams")
    if not os.path.exists(testhub_diagrams):
        testhub_diagrams = None

    try:
        doc = pymupdf.open(local_path)
        total_pages = len(doc)
        if total_pages == 0:
            return ExtractPageDiagramsResponse(success=False, errors=["Empty PDF document"])

        candidate_indices = []
        if req.pageNumber and 1 <= req.pageNumber <= total_pages:
            candidate_indices.append(req.pageNumber - 1)
        else:
            # Locate page by questionNumber or text snippet
            snippet = ""
            if req.questionText:
                words = [w for w in re.split(r"\s+", req.questionText.strip()) if len(w) >= 4]
                snippet = " ".join(words[:5]).lower()

            q_pattern = (
                re.compile(rf"(?:^|\n)\s*(?:Q\.?\s*)?{req.questionNumber}[\.\)\:]\s", re.MULTILINE)
                if req.questionNumber is not None
                else None
            )
            for idx in range(total_pages):
                page_txt = doc[idx].get_text("text") or ""
                if snippet and snippet in " ".join(page_txt.split()).lower():
                    candidate_indices.append(idx)
                elif q_pattern and q_pattern.search(page_txt):
                    candidate_indices.append(idx)

            if not candidate_indices:
                candidate_indices = list(range(min(total_pages, 15)))

        extractor = DiagramExtractor(doc, req.paperId, output_base_dir=testhub_diagrams)
        all_diagrams = []
        matched_page = candidate_indices[0] + 1 if candidate_indices else None
        page_text = doc[candidate_indices[0]].get_text("text") if candidate_indices else None

        for p_idx in candidate_indices:
            diags = extractor.extract_page_diagrams(p_idx)
            if req.questionNumber is not None:
                matched_diags = [d for d in diags if d.assigned_question == req.questionNumber]
                if matched_diags:
                    all_diagrams.extend(matched_diags)
                    matched_page = p_idx + 1
                    page_text = doc[p_idx].get_text("text")
                    break
            else:
                all_diagrams.extend(diags)

        # If spatial anchor didn't match questionNumber on candidate page, return all diagrams from that page
        if not all_diagrams and candidate_indices:
            p_idx = candidate_indices[0]
            all_diagrams = extractor.extract_page_diagrams(p_idx)

        assets = extractor.register_all_diagrams(all_diagrams) if all_diagrams else []
        return ExtractPageDiagramsResponse(
            success=True,
            assets=assets,
            matchedPageNumber=matched_page,
            pageText=page_text,
        )
    except Exception as e:
        logger.error(f"[PDF PARSER] Targeted diagram extraction failed: {e}", exc_info=True)
        return ExtractPageDiagramsResponse(success=False, errors=[str(e)])
    finally:
        if temp_dir and os.path.exists(temp_dir):
            shutil.rmtree(temp_dir, ignore_errors=True)

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8001, reload=True)
