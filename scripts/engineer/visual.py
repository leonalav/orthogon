"""Local renders and OCR in the same displayed coordinate frame as PDF text."""

import csv
import io
import json
import math
import os
import subprocess
import sys
from contextlib import closing

from pdf_extract import Frame, joined

MAX_PIXELS = 24_000_000


def plan(width, height, box, scale):
    box = box if box is not None else [0, 0, width, height]
    if not (0 <= box[0] < box[2] <= width and 0 <= box[1] < box[3] <= height):
        raise ValueError(f"Crop bounds must lie within [0, 0, {width}, {height}]")
    full_w, full_h = math.ceil(width * scale), math.ceil(height * scale)
    sx, sy = full_w / width, full_h / height
    x0, y0 = math.floor(box[0] * sx + 1e-9), math.floor(box[1] * sy + 1e-9)
    x1, y1 = math.ceil(box[2] * sx - 1e-9), math.ceil(box[3] * sy - 1e-9)
    if (x1 - x0) * (y1 - y0) > MAX_PIXELS:
        raise ValueError("Crop exceeds 24 million pixels. Request a smaller region or scale.")
    return (full_w, full_h), (x0, y0, x1, y1), [sx, sy, -x0, -y0], box


def pdf_render(page, box, scale):
    import pypdfium2 as pdfium

    full, pixels, transform, box = plan(page.get_width(), page.get_height(), box, scale)
    x0, y0, x1, y1 = pixels
    with closing(pdfium.PdfBitmap.new_native(x1-x0, y1-y0, pdfium.raw.FPDFBitmap_BGR)) as bitmap:
        bitmap.fill_rect((255, 255, 255, 255), 0, 0, bitmap.width, bitmap.height)
        pdfium.raw.FPDF_RenderPageBitmap(bitmap, page, -x0, -y0, *full, 0, pdfium.raw.FPDF_ANNOT)
        return bitmap.to_pil().copy(), transform, box


def image_open(data):
    from PIL import Image

    with Image.open(io.BytesIO(data)) as image:
        image_format = image.format
        rgba = image.convert("RGBA")
    white = Image.new("RGBA", rgba.size, "white")
    return Image.alpha_composite(white, rgba).convert("RGB"), image_format


def image_render(image, box, scale):
    from PIL import Image

    _, pixels, transform, box = plan(*image.size, box, scale)
    x0, y0, x1, y1 = pixels
    sx, sy, _, _ = transform
    raster = image.resize((x1 - x0, y1 - y0), Image.Resampling.LANCZOS,
                          box=(x0 / sx, y0 / sy, min(x1 / sx, image.width), min(y1 / sy, image.height)))
    return raster, transform, box


def png(image):
    result = io.BytesIO()
    image.save(result, format="PNG")
    return result.getvalue()


def coverage(width, height, size, overlap):
    for top in range(0, math.ceil(height), size - overlap):
        for left in range(0, math.ceil(width), size - overlap):
            yield [left, top, min(left + size, width), min(top + size, height)]


def ocr(image, transform, locator, vector_boxes=()):
    binary = os.environ.get("ENGINEER_TESSERACT") or "tesseract"
    try:
        result = subprocess.run([binary, "stdin", "stdout", "-l", "eng", "--psm", "11", "tsv"],
                                input=png(image), capture_output=True, timeout=45, check=True)
    except FileNotFoundError as error:
        raise RuntimeError("Install Tesseract with English data or set ENGINEER_TESSERACT.") from error
    except (subprocess.SubprocessError, OSError) as error:
        raise RuntimeError("Local Tesseract OCR failed. Check English data and inspect this region.") from error
    sx, sy, tx, ty = transform
    lines = {}
    for row in csv.DictReader(io.StringIO(result.stdout.decode("utf-8")), delimiter="\t", quoting=csv.QUOTE_NONE):
        word = row["text"].strip()
        if not word or float(row["conf"]) < 0:
            continue
        x, y, width, height = (int(row[key]) for key in ("left", "top", "width", "height"))
        box = [(x - tx) / sx, (y - ty) / sy, (x + width - tx) / sx, (y + height - ty) / sy]
        if any(min(box[2], b[2]) > max(box[0], b[0]) and min(box[3], b[3]) > max(box[1], b[1])
               for b in vector_boxes):
            continue
        key = tuple(row[name] for name in ("page_num", "block_num", "par_num", "line_num"))
        lines.setdefault(key, []).append((word, [round(n, 3) for n in box]))
    records = []
    for words in lines.values():
        spans, offset = [], 0
        for word, box in words:
            end = offset + len(word.encode("utf-16-le")) // 2
            spans.append({"start": offset, "end": end, "box": box})
            offset = end + 1
        records.append({"kind": "text", "source": "ocr", "text": " ".join(word for word, _ in words),
                        "locator": {**locator, "box": joined([box for _, box in words])}, "spans": spans})
    return records


def scan_image(data):
    image, image_format = image_open(data)
    width, height = image.size
    records, diagnostics = [], []
    for box in coverage(width, height, 2000, 100):
        try:
            raster, transform, _ = image_render(image, box, 1)
            records.extend(ocr(raster, transform, {}))
        except RuntimeError as error:
            diagnostics.append({"locator": {"box": box}, "message": str(error)})
            continue
    return {"status": "partial" if diagnostics else "extracted", "image": {
        "format": image_format, "width": width, "height": height}, "diagnostics": diagnostics, "records": records}


def render(data, options):
    page_number, box, scale = options["page"], options.get("box"), options["scale"]
    if options["pdf"]:
        import pypdfium2 as pdfium
        with pdfium.PdfDocument(data) as document, closing(document[page_number - 1]) as page:
            frame = Frame(page)
            image, transform, box = pdf_render(page, box, scale)
            bounds = [frame.left, frame.bottom, frame.right, frame.top]
            rotation = frame.rotation
    else:
        original, _ = image_open(data)
        image, transform, box = image_render(original, box, scale)
        bounds = [0, 0, *original.size]
        rotation = 0
    return {"box": box, "sourceBounds": bounds, "width": image.width, "height": image.height,
            "rotation": rotation, "sourceToPixels": transform}, png(image)


def main():
    data = sys.stdin.buffer.read()
    try:
        if sys.argv[1] == "image":
            sys.stdout.write(json.dumps(scan_image(data), ensure_ascii=True))
            return
        metadata, raster = render(data, json.loads(sys.argv[2]))
    except (OSError, RuntimeError, ImportError, ValueError, IndexError, KeyError) as error:
        sys.stdout.write(json.dumps({"error": f"Local drawing reader: {error}"}))
        return
    # Metadata is small and ASCII. Everything after the first newline is a raw PNG.
    sys.stdout.buffer.write(json.dumps(metadata).encode("ascii") + b"\n" + raster)


if __name__ == "__main__":
    main()
