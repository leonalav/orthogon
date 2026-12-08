"""Read one PDF from stdin and write its engineering adapter result as JSON."""

import json
import re
import sys
from contextlib import closing


def failed(message):
    return {"status": "failed", "diagnostics": [{"message": message}], "records": []}


def joined(boxes):
    return (min(box[0] for box in boxes), min(box[1] for box in boxes),
            max(box[2] for box in boxes), max(box[3] for box in boxes))


class Frame:
    """Map PDF user coordinates to top-left points within the displayed crop."""

    def __init__(self, page):
        self.left, self.bottom, self.right, self.top = page.get_bbox()
        self.rotation = page.get_rotation()

    def point(self, x, y):
        if self.rotation == 90:
            return y - self.bottom, x - self.left
        if self.rotation == 180:
            return self.right - x, y - self.bottom
        if self.rotation == 270:
            return self.top - y, self.right - x
        return x - self.left, self.top - y

    def box(self, bounds, decimals=3):
        left, bottom, right, top = bounds
        points = [self.point(x, y) for x in (left, right) for y in (bottom, top)]
        xs, ys = zip(*points)
        box = [min(xs), min(ys), max(xs), max(ys)]
        return box if decimals is None else [round(value, decimals) for value in box]

    def clip(self, bounds):
        left, bottom, right, top = bounds
        clipped = (max(left, self.left), max(bottom, self.bottom), min(right, self.right), min(top, self.top))
        return clipped if clipped[0] < clipped[2] and clipped[1] < clipped[3] else None


def text_lines(page, frame, raw):
    with closing(page.get_textpage()) as textpage:
        text = textpage.get_text_range(errors="replace")
        unit = 0
        lines = []
        for line in text.splitlines(keepends=True):
            glyphs = []
            first = 0
            for offset, character in enumerate(line):
                index = raw.FPDFText_GetCharIndexFromTextIndex(textpage, unit)
                unit += 2 if ord(character) > 0xffff else 1
                if index < 0 or character.isspace():
                    continue
                box = textpage.get_charbox(index)
                if box[2] > box[0] and box[3] > box[1]:
                    if visible := frame.clip(box):
                        glyphs.append((offset - first, visible))
                    else:
                        if glyphs:
                            lines.append((line[first:offset], glyphs))
                        glyphs = []
                        first = offset + 1
            if glyphs or not line.strip() or first == 0:
                lines.append((line[first:], glyphs))
    return lines


def positioned_text(lines, locator, frame):
    for text, glyphs in lines:
        if not glyphs:
            yield {"kind": "text", "locator": locator, "text": text}
            continue
        spans = []
        units = [0]
        for character in text:
            units.append(units[-1] + (2 if ord(character) > 0xffff else 1))
        for index, box in glyphs:
            spans.append({"start": units[index], "end": units[index + 1], "box": frame.box(box)})
        yield {"kind": "text", "locator": {**locator, "box": joined([s["box"] for s in spans])},
               "text": text, "spans": spans}


def page_result(page, locator, raw, extract_tables, visual=False, fault_ocr=None):
    frame = Frame(page)
    lines = text_lines(page, frame, raw)
    objects = list(page.get_objects(max_depth=1))
    paths = [obj for obj in objects if obj.type == raw.FPDF_PAGEOBJ_PATH]
    tables, graphic = extract_tables(paths, lines)
    image = any(obj.type == raw.FPDF_PAGEOBJ_IMAGE for obj in objects)
    graphic = graphic or any(obj.type not in (raw.FPDF_PAGEOBJ_TEXT, raw.FPDF_PAGEOBJ_PATH,
                                               raw.FPDF_PAGEOBJ_IMAGE) for obj in objects)
    # In the absence of a PDF page label, recognize explicitly labeled printed footers.
    if "label" not in locator:
        for text, glyphs in reversed(lines):
            match = re.fullmatch(r"\s*Page\s+([\w.-]+)(?:\s+of\s+\d+)?\s*", text, re.IGNORECASE)
            if match and glyphs and frame.box(joined([box for _, box in glyphs]))[1] >= 0.8 * page.get_height():
                locator = {**locator, "label": match[1]}
                break

    records = [{"kind": "page", "locator": locator, "text": ""}]
    records.extend(positioned_text(lines, locator, frame))
    for table, cells in enumerate(tables, 1):
        for row, column, box, value in cells:
            if visible := frame.clip(box):
                records.append({"kind": "cell", "locator": {**locator, "table": table, "row": row,
                                                            "column": column, "box": frame.box(visible)}, "text": value})
    content = [kind for kind, present in (("text", any(text.strip() for text, _ in lines)),
                                          ("table", tables), ("graphic", graphic), ("image", image)) if present]
    info = {**locator, "status": "extracted" if content else "empty", "width": page.get_width(),
            "height": page.get_height(), "content": content, "needsVisualInspection": graphic or image}
    diagnostics = []
    if visual:
        from visual import coverage, ocr, pdf_render
        info.update(rotation=frame.rotation, sourceBounds=[frame.left, frame.bottom, frame.right, frame.top])
        for record in records:
            if record["kind"] in ("text", "cell"):
                record["source"] = "vector"
        vector_boxes = [span["box"] for record in records for span in record.get("spans", [])]
        for obj in objects:
            if obj.type != raw.FPDF_PAGEOBJ_IMAGE:
                continue
            region = None
            try:
                if min(obj.get_px_size()) < 16 or (visible := frame.clip(obj.get_bounds())) is None:
                    continue
                region = frame.box(visible, decimals=None)
                if locator["page"] == fault_ocr:
                    raise RuntimeError("Injected OCR failure")
                width, height = region[2]-region[0], region[3]-region[1]
                for x0, y0, x1, y1 in coverage(width, height, 800, 40):
                    box = [x0+region[0], y0+region[1], min(x1+region[0], page.get_width()),
                           min(y1+region[1], page.get_height())]
                    raster, transform, _ = pdf_render(page, box, 3)
                    records.extend(ocr(raster, transform, locator, vector_boxes))
            except Exception as error:
                where = {**locator, "box": [round(n, 3) for n in region]} if region else locator
                diagnostics.append({"locator": where,
                                    "message": f"Cannot OCR scanned region. Inspect the original crop. {error}"})
        labels = []
        for record in records:
            text, box = record["text"].strip(), record["locator"].get("box")
            if box and (match := re.match(r"^(title|sheet(?:\s+(?:no\.?|number))?|rev(?:ision)?|callout)\s*[:#-]\s*\S",
                                          text, re.IGNORECASE)):
                key = match[1].lower()
                kind = "sheet" if key.startswith("sheet") else "revision" if key.startswith("rev") else key
                labels.append({"kind": kind, "text": text, "box": box})
        if labels:
            info["drawingLabels"] = labels
    return info, records, diagnostics


def extract(data, pdfium, extract_tables, fault_page=None, visual=False, fault_ocr=None):
    try:
        document = pdfium.PdfDocument(data)
    except pdfium.PdfiumError as error:
        return failed(f"Cannot open PDF. Repair, unlock or re-export the original. {error}")

    with document:
        count = len(document)
        metadata = document.get_metadata_dict(skip_empty=True)
        bookmarks = []
        for bookmark in document.get_toc():
            entry = {"title": bookmark.get_title(), "level": bookmark.level}
            destination = bookmark.get_dest()
            if destination is not None and destination.get_index() >= 0:
                entry["page"] = destination.get_index() + 1
            bookmarks.append(entry)
        diagnostics, records, pages = [], [], []
        for index in range(count):
            locator = {"page": index + 1}
            try:
                if label := document.get_page_label(index):
                    locator["label"] = label
                if locator["page"] == fault_page:
                    raise RuntimeError("Injected page extraction failure")
                with closing(document[index]) as page:
                    info, page_records, page_diagnostics = page_result(page, locator, pdfium.raw, extract_tables,
                                                                       visual, fault_ocr)
                    diagnostics.extend(page_diagnostics)
            except (pdfium.PdfiumError, RuntimeError, ValueError, OverflowError, AssertionError) as error:
                diagnostics.append({"locator": locator, "message": f"Cannot extract page {index + 1}. Inspect or re-export that page. {error}"})
                info = {**locator, "status": "failed", "content": [], "needsVisualInspection": True}
                page_records = [{"kind": "page", "locator": locator, "text": ""}]
            pages.append(info)
            records.extend(page_records)

    dates = {key: metadata[tag] for key, tag in (("created", "CreationDate"), ("modified", "ModDate")) if tag in metadata}
    result = {"status": "failed" if pages and all(page["status"] == "failed" for page in pages)
              else "partial" if diagnostics else "extracted",
              "pageCount": count, "metadata": metadata, "dates": dates, "pages": pages, "outline": bookmarks,
              "headings": [item["title"] for item in bookmarks], "diagnostics": diagnostics, "records": records}
    first_page = [record["text"] for record in records
                  if record["kind"] == "text" and record["locator"]["page"] == 1][:8]
    for line in first_page:
        if revision := re.match(r"^\s*(?:Document\s+\S+\s+)?Rev(?:ision)?[ .:_-]+([A-Za-z]|\d+)\b", line, re.IGNORECASE):
            result["titleBlock"] = {"revision": revision[1], "text": line.rstrip("\r\n")}
            break
    if revision := re.search(r"\bRev(?:ision)?[ .:_-]+([A-Za-z]|\d+)\b", metadata.get("Title", ""), re.IGNORECASE):
        result["revision"] = revision[1]
    return result


def main():
    try:
        import pypdfium2 as pdfium
        from pdf_tables import extract_tables
    except (ImportError, OSError):
        result = failed("PDF parser unavailable. Install scripts/engineer/requirements.txt for ENGINEER_PDF_PYTHON.")
    else:
        if str(pdfium.PYPDFIUM_INFO) != "5.3.0" or str(pdfium.PDFIUM_INFO) != "145.0.7616.0":
            result = failed("PDF parser version mismatch. Install the pinned pypdfium2 5.3.0 wheel with PDFium 145.0.7616.0.")
        else:
            options = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
            result = extract(sys.stdin.buffer.read(), pdfium, extract_tables, options.get("faultPage"),
                             options.get("visual", False), options.get("faultOcr"))
    sys.stdout.write(json.dumps(result, ensure_ascii=True, allow_nan=False))


if __name__ == "__main__":
    main()
