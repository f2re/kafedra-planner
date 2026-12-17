#!/usr/bin/env python3
"""Managed OCR adapter for Kafedra Planner.

The script deliberately has no third-party Python dependencies. Tesseract and
Poppler are installed as target-OS packages; the bundled CPython only provides
a predictable orchestration/runtime layer and isolates recognition from the
system Python environment.
"""
from __future__ import print_function

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile


def clean_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip()


def language_candidates(languages):
    requested = str(languages or "rus+eng").strip() or "rus+eng"
    result = [requested]
    if "+" in requested:
        result.extend([requested.split("+", 1)[0], "eng"])
    elif requested != "eng":
        result.append("eng")
    unique = []
    for item in result:
        if item and item not in unique:
            unique.append(item)
    return unique


def parse_pages(value):
    if isinstance(value, (list, tuple)):
        raw = value
    else:
        raw = str(value or "").split(",")
    pages = []
    for item in raw:
        try:
            page = int(item)
        except (TypeError, ValueError):
            continue
        if page > 0 and page not in pages:
            pages.append(page)
    return sorted(pages)


def parse_tsv(tsv, page=1):
    rows = str(tsv or "").replace("\r\n", "\n").split("\n")
    if len(rows) < 2:
        return {"blocks": [], "text": "", "confidence": None}
    headers = rows[0].split("\t")
    index = dict((value, position) for position, value in enumerate(headers))
    required = {"level", "text", "page_num", "block_num", "par_num", "line_num", "left", "top", "width", "height", "conf"}
    if not required.issubset(set(index)):
        raise RuntimeError("Некорректный TSV Tesseract: отсутствуют обязательные столбцы")
    try:
        absolute_page = int(page) or 1
    except (TypeError, ValueError):
        absolute_page = 1
    groups = {}
    order = []
    page_bounds = {}
    for row in rows[1:]:
        if not row.strip():
            continue
        columns = row.split("\t")
        if len(columns) < len(headers):
            columns += [""] * (len(headers) - len(columns))
        try:
            level = int(columns[index["level"]] or 0)
        except ValueError:
            continue
        if level == 1:
            page_bounds[absolute_page] = {
                "width": int(float(columns[index["width"]] or 1)),
                "height": int(float(columns[index["height"]] or 1)),
            }
        if level != 5:
            continue
        text = clean_text(columns[index["text"]])
        if not text:
            continue
        page_number = absolute_page
        key = "%s:%s:%s:%s" % (
            page_number,
            columns[index["block_num"]] or "0",
            columns[index["par_num"]] or "0",
            columns[index["line_num"]] or "0",
        )
        try:
            confidence = float(columns[index["conf"]] or -1)
        except ValueError:
            confidence = -1.0
        word = {
            "text": text,
            "left": int(float(columns[index["left"]] or 0)),
            "top": int(float(columns[index["top"]] or 0)),
            "width": int(float(columns[index["width"]] or 0)),
            "height": int(float(columns[index["height"]] or 0)),
            "confidence": confidence,
        }
        if key not in groups:
            groups[key] = {"page": page_number, "words": []}
            order.append(key)
        groups[key]["words"].append(word)

    raw = [groups[key] for key in order]
    for group in raw:
        bounds = page_bounds.setdefault(group["page"], {"width": 1, "height": 1})
        for word in group["words"]:
            bounds["width"] = max(bounds["width"], word["left"] + word["width"])
            bounds["height"] = max(bounds["height"], word["top"] + word["height"])

    blocks = []
    page_line = {}
    for group in raw:
        words = group["words"]
        left = min(word["left"] for word in words)
        top = min(word["top"] for word in words)
        right = max(word["left"] + word["width"] for word in words)
        bottom = max(word["top"] + word["height"] for word in words)
        confidences = [word["confidence"] for word in words if word["confidence"] >= 0]
        page_line[group["page"]] = page_line.get(group["page"], 0) + 1
        bounds = page_bounds[group["page"]]
        offset = 0
        spans = []
        for word in words:
            # Offsets apply to the JavaScript string rendered by the editor.
            length = len(word["text"].encode("utf-16-le")) // 2
            spans.append({
                "start": offset, "end": offset + length,
                "confidence": word["confidence"] if word["confidence"] >= 0 else None,
                "x": word["left"], "y": word["top"],
                "width": word["width"], "height": word["height"],
            })
            offset += length + 1
        blocks.append({
            "type": "ocr_line",
            "text": " ".join(word["text"] for word in words),
            "locator": {"kind": "ocr_bbox", "page": group["page"], "line": page_line[group["page"]]},
            "geometry": {
                "x": left,
                "y": top,
                "width": max(1, right - left),
                "height": max(1, bottom - top),
                "pageWidth": bounds["width"],
                "pageHeight": bounds["height"],
            },
            "metadata": {
                "ocr": True,
                "words": spans,
                "confidence": round(sum(confidences) / len(confidences), 2) if confidences else None,
            },
        })
    confidence_values = [block["metadata"]["confidence"] for block in blocks if block["metadata"]["confidence"] is not None]
    return {
        "blocks": blocks,
        "text": "\n".join(block["text"] for block in blocks),
        "confidence": round(sum(confidence_values) / len(confidence_values), 2) if confidence_values else None,
    }


def command_error(exc):
    if isinstance(exc, FileNotFoundError):
        return "command_not_found"
    stderr = getattr(exc, "stderr", None)
    return clean_text(stderr or str(exc) or "ocr_failed")


def run_tesseract(path, languages, dpi, page):
    last_error = None
    for language in language_candidates(languages):
        try:
            completed = subprocess.run(
                ["tesseract", path, "stdout", "-l", language, "--dpi", str(dpi), "tsv"],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                universal_newlines=True,
                timeout=180,
            )
            parsed = parse_tsv(completed.stdout, page=page)
            return {
                "status": "used" if parsed["blocks"] else "empty",
                "engine": "tesseract-python",
                "languages": language,
                "confidence": parsed["confidence"],
                "text": parsed["text"],
                "blocks": parsed["blocks"],
                "error": None if parsed["blocks"] else "ocr_text_empty",
            }
        except (OSError, subprocess.SubprocessError) as exc:
            last_error = exc
            if isinstance(exc, FileNotFoundError):
                break
    return {
        "status": "unavailable" if isinstance(last_error, FileNotFoundError) else "failed",
        "engine": "tesseract-python",
        "languages": str(languages or ""),
        "confidence": None,
        "text": "",
        "blocks": [],
        "error": command_error(last_error),
    }


def recognize_image(path, languages, dpi):
    return run_tesseract(path, languages, dpi, 1)


def recognize_pdf(path, languages, dpi, max_pages, selected_pages=None):
    if not shutil.which("pdftoppm"):
        return {
            "status": "unavailable", "engine": "tesseract-python", "languages": languages,
            "confidence": None, "text": "", "blocks": [], "error": "pdftoppm:command_not_found"
        }
    max_pages = max(1, int(max_pages or 50))
    requested = parse_pages(selected_pages)
    with tempfile.TemporaryDirectory(prefix="kafedra-ocr-") as directory:
        prefix = os.path.join(directory, "page")
        try:
            subprocess.run(
                ["pdftoppm", "-png", "-r", str(dpi), "-f", "1", "-l", str(max_pages + 1), path, prefix],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                universal_newlines=True,
                timeout=300,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return {
                "status": "unavailable" if isinstance(exc, FileNotFoundError) else "failed",
                "engine": "tesseract-python", "languages": languages, "confidence": None,
                "text": "", "blocks": [], "error": "pdftoppm:%s" % command_error(exc),
            }
        rendered = []
        for name in os.listdir(directory):
            match = re.match(r"^page-(\d+)\.png$", name, re.I)
            if match:
                rendered.append((int(match.group(1)), name))
        rendered.sort()
        rendered_numbers = set(page for page, _ in rendered)
        requested_pages = requested or [page for page, _ in rendered if page <= max_pages]
        skipped_pages = [page for page in requested_pages if page > max_pages or page not in rendered_numbers]
        truncated = not requested and any(page > max_pages for page, _ in rendered)
        pages = [(page, name) for page, name in rendered if page <= max_pages and page in requested_pages]
        blocks = []
        results = []
        for page_number, name in pages:
            result = run_tesseract(os.path.join(directory, name), languages, dpi, page_number)
            result = dict(result)
            result["page"] = page_number
            results.append(result)
            blocks.extend(result["blocks"])
            if result["status"] == "unavailable":
                break
        confidences = [item["confidence"] for item in results if item["confidence"] is not None]
        recognized_pages = [item["page"] for item in results if item["status"] == "used"]
        empty_pages = [item["page"] for item in results if item["status"] == "empty"]
        failed_pages = [
            {"page": item["page"], "status": item["status"], "error": item.get("error")}
            for item in results if item["status"] in ("unavailable", "failed")
        ]
        total_pages = len(rendered) if len(rendered) <= max_pages else None
        coverage = {
            "requestedPages": requested_pages,
            "attemptedPages": [item["page"] for item in results],
            "recognizedPages": recognized_pages,
            "emptyPages": empty_pages,
            "failedPages": failed_pages,
            "skippedPages": skipped_pages,
            "totalPages": total_pages,
            "truncated": truncated,
            "complete": not failed_pages and not skipped_pages and not truncated,
        }
        used = bool(blocks)
        successful_attempt = bool(recognized_pages or empty_pages)
        first_failure = next((item for item in results if item["status"] in ("unavailable", "failed")), None)
        if not coverage["complete"] and successful_attempt:
            status = "partial"
        elif not coverage["complete"] and first_failure:
            status = first_failure["status"]
        elif not coverage["complete"]:
            status = "partial"
        else:
            status = "used" if used else (first_failure["status"] if first_failure else "empty")
        error_parts = [
            "page %s: %s" % (item["page"], item.get("error") or item["status"])
            for item in failed_pages
        ]
        if skipped_pages:
            error_parts.append("pages outside OCR limit: %s" % ",".join(str(page) for page in skipped_pages))
        if truncated:
            error_parts.append("document has pages after OCR limit %s" % max_pages)
        return {
            "status": status,
            "engine": "tesseract-python",
            "languages": next((item["languages"] for item in results if item.get("languages")), languages),
            "confidence": round(sum(confidences) / len(confidences), 2) if confidences else None,
            "text": "\n".join(block["text"] for block in blocks),
            "blocks": blocks,
            "coverage": coverage,
            "error": "; ".join(error_parts) if not coverage["complete"] else (None if used else (first_failure["error"] if first_failure else "ocr_text_empty")),
        }


def tesseract_languages():
    try:
        completed = subprocess.run(
            ["tesseract", "--list-langs"], check=True, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, universal_newlines=True, timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return [], command_error(exc)
    lines = [line.strip() for line in completed.stdout.splitlines() if line.strip()]
    return [line for line in lines if not line.lower().startswith("list of available")], None


def write_control_pdf(path):
    content = b"BT /F1 30 Tf 28 42 Td (TEST 123) Tj ET\n"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 260 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
        b"<< /Length %d >>\nstream\n" % len(content) + content + b"endstream",
    ]
    document = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for number, obj in enumerate(objects, 1):
        offsets.append(len(document))
        document.extend(("%d 0 obj\n" % number).encode("ascii"))
        document.extend(obj)
        document.extend(b"\nendobj\n")
    xref = len(document)
    document.extend(("xref\n0 %d\n" % (len(objects) + 1)).encode("ascii"))
    document.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        document.extend(("%010d 00000 n \n" % offset).encode("ascii"))
    document.extend(("trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)).encode("ascii"))
    with open(path, "wb") as stream:
        stream.write(document)


def smoke_pdf(pdf_path, image_prefix):
    """Render one control PDF page through Poppler and return a stable result."""
    image_path = image_prefix + ".png"
    if not shutil.which("pdftoppm"):
        return {"status": "blocked", "error": "pdftoppm_missing", "imagePath": None}
    try:
        subprocess.run(
            ["pdftoppm", "-singlefile", "-png", "-r", "220", pdf_path, image_prefix],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            universal_newlines=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"status": "blocked", "error": command_error(exc), "imagePath": None}
    ready = os.path.isfile(image_path) and os.path.getsize(image_path) > 0
    return {
        "status": "ready" if ready else "blocked",
        "error": None if ready else "control_pdf_render_missing",
        "imagePath": image_path if ready else None,
    }


def smoke_tesseract(image_path):
    """Recognize the rendered control image and verify a deterministic token."""
    if not image_path or not shutil.which("tesseract"):
        return {"status": "blocked", "error": "tesseract_missing", "text": ""}
    try:
        completed = subprocess.run(
            ["tesseract", image_path, "stdout", "-l", "eng", "--psm", "7", "--dpi", "220"],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            universal_newlines=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"status": "blocked", "error": command_error(exc), "text": ""}
    text = clean_text(completed.stdout)
    normalized = re.sub(r"[^A-Z0-9]+", "", text.upper())
    ready = "TEST" in normalized and "123" in normalized
    return {
        "status": "ready" if ready else "blocked",
        "error": None if ready else "control_ocr_text_mismatch",
        "text": text[:160],
    }


def control_ocr_self_test():
    with tempfile.TemporaryDirectory(prefix="kafedra-ocr-doctor-") as directory:
        pdf_path = os.path.join(directory, "control.pdf")
        image_prefix = os.path.join(directory, "control")
        write_control_pdf(pdf_path)
        pdf_result = smoke_pdf(pdf_path, image_prefix)
        tesseract_result = smoke_tesseract(pdf_result.get("imagePath"))
        ready = pdf_result["status"] == "ready" and tesseract_result["status"] == "ready"
        return {
            "status": "ready" if ready else "blocked",
            "smokePdf": {key: value for key, value in pdf_result.items() if key != "imagePath"},
            "smokeTesseract": tesseract_result,
        }


def doctor(languages, self_test=False):
    requested = [item for item in str(languages or "rus+eng").split("+") if item]
    available, error = tesseract_languages()
    missing = [item for item in requested if item not in available]
    checks = {
        "python": True,
        "tesseract": bool(shutil.which("tesseract")) and error is None,
        "pdftoppm": bool(shutil.which("pdftoppm")),
        "pdftotext": bool(shutil.which("pdftotext")),
        "languages": not missing,
    }
    control = {
        "status": "skipped",
        "smokePdf": {"status": "skipped", "error": None},
        "smokeTesseract": {"status": "skipped", "error": None, "text": ""},
    }
    if self_test:
        control = control_ocr_self_test() if all(checks.values()) else {
            "status": "blocked",
            "smokePdf": {"status": "blocked", "error": "control_ocr_prerequisites_missing"},
            "smokeTesseract": {"status": "blocked", "error": "control_ocr_prerequisites_missing", "text": ""},
        }
        checks["smokePdf"] = control["smokePdf"]["status"] == "ready"
        checks["smokeTesseract"] = control["smokeTesseract"]["status"] == "ready"
    return {
        "status": "ready" if all(checks.values()) else "blocked",
        "pythonVersion": "%s.%s.%s" % sys.version_info[:3],
        "pythonExecutable": sys.executable,
        "checks": checks,
        "requestedLanguages": requested,
        "availableLanguages": available,
        "missingLanguages": missing,
        "controlOcr": control,
        "error": error,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="Локальное OCR Kafedra Planner")
    sub = parser.add_subparsers(dest="command")
    image = sub.add_parser("image")
    image.add_argument("path")
    pdf = sub.add_parser("pdf")
    pdf.add_argument("path")
    doctor_parser = sub.add_parser("doctor")
    parse_parser = sub.add_parser("parse-tsv")
    parse_parser.add_argument("path", nargs="?", default="-")
    for target in (image, pdf, doctor_parser):
        target.add_argument("--languages", default="rus+eng")
    for target in (image, pdf):
        target.add_argument("--dpi", type=int, default=250)
    pdf.add_argument("--max-pages", type=int, default=50)
    pdf.add_argument("--pages", default="")
    doctor_parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if not args.command:
        parser.error("не указана команда")
    if args.command == "image":
        result = recognize_image(args.path, args.languages, args.dpi)
    elif args.command == "pdf":
        result = recognize_pdf(args.path, args.languages, args.dpi, args.max_pages, args.pages)
    elif args.command == "doctor":
        result = doctor(args.languages, self_test=args.self_test)
    else:
        if args.path == "-":
            content = sys.stdin.read()
        else:
            with open(args.path, "r", encoding="utf-8") as stream:
                content = stream.read()
        result = parse_tsv(content)
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    return 0 if result.get("status") != "blocked" else 3


if __name__ == "__main__":
    raise SystemExit(main())
