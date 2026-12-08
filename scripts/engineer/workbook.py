"""Index original spreadsheet cells and their stored OOXML/BIFF evidence."""

import io
import json
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

CELL = re.compile(r"([A-Z]{1,3})([1-9][0-9]{0,6})\Z")


def coordinates(address):
    match = CELL.fullmatch(address)
    if not match:
        raise ValueError(f"Invalid workbook cell address {address!r}")
    column = 0
    for letter in match[1]:
        column = column * 26 + ord(letter) - 64
    return int(match[2]), column


def address(row, column):
    letters = ""
    while column:
        column, n = divmod(column - 1, 26)
        letters = chr(65 + n) + letters
    return letters + str(row)


def locator(sheet, visibility, ref, hidden_rows):
    row, column = coordinates(ref)
    return {"sheet": sheet, "address": ref, "row": row, "column": column,
            "visibility": visibility, "rowHidden": row in hidden_rows}


def record(where, field, text, state=None, value_type=None):
    item = {"kind": "cell", "locator": where, "field": field, "text": text}
    if state is not None:
        item["state"] = state
        if value_type is not None:
            item["valueType"] = value_type
    return item


def xml(archive, part):
    if archive.getinfo(part).file_size > 128 * 1024 * 1024:
        raise ValueError("Workbook part exceeds 128 MiB. Split the workbook and scan again.")
    data = archive.read(part)
    root = ET.fromstring(data)
    for node in root.iter():
        node.tag = node.tag.rsplit("}", 1)[-1]
    return root


def relationships(archive, part):
    folder, name = posixpath.split(part)
    try:
        entries = xml(archive, posixpath.join(folder, "_rels", name + ".rels"))
    except KeyError:
        return {}
    result = {}
    for entry in entries:
        if entry.get("TargetMode") == "External":
            continue
        target = entry.attrib["Target"]
        normalized = posixpath.normpath(target.lstrip("/") if target.startswith("/") else posixpath.join(folder, target))
        result[entry.attrib["Id"]] = (entry.attrib["Type"].rsplit("/", 1)[-1], normalized)
    return result


def rich_text(element):
    if element is None:
        return ""
    return "".join(node.text or "" for node in element.findall("t") + element.findall("r/t"))


def cell_value(cell, shared_strings):
    node = cell.find("v")
    cell_type = cell.get("t", "n")
    if cell_type == "inlineStr" and cell.find("is") is not None:
        return rich_text(cell.find("is")), "string"
    if node is None:
        return None, "blank"
    raw = node.text or ""
    if cell_type == "s":
        shared_index = int(raw)
        if not 0 <= shared_index < len(shared_strings):
            raise ValueError("Cell references a missing shared string")
        return shared_strings[shared_index], "string"
    value_type = {"b": "boolean", "d": "date", "e": "error", "str": "string", "inlineStr": "string"}.get(cell_type, "number")
    if not raw and value_type != "string":
        return None, "blank"
    return raw, value_type


def worksheet(archive, part, name, visibility, strings, diagnostics):
    contents = xml(archive, part)
    row_nodes = contents.findall("sheetData/row")
    hidden_rows = {int(row.attrib["r"]) for row in row_nodes if row.get("hidden") in ("1", "true")}
    cells = [cell for row in row_nodes for cell in row.findall("c")]
    masters = {}
    for cell in cells:
        formula = cell.find("f")
        if formula is not None and formula.get("t") == "shared" and formula.text:
            masters[formula.get("si")] = (cell.attrib["r"], "=" + formula.text)
    merges = [node.attrib["ref"] for node in contents.findall("mergeCells/mergeCell")]
    comments = []
    records = []
    refs = [ref for merged in merges for ref in merged.split(":")]
    for cell in cells:
        ref = cell.attrib["r"]
        refs.append(ref)
        where = locator(name, visibility, ref, hidden_rows)
        formula = cell.find("f")
        if formula is not None:
            expression = "=" + formula.text if formula.text else None
            if expression is None and formula.get("t") == "shared":
                try:
                    from openpyxl.formula.translate import Translator
                    origin, master = masters[formula.get("si")]
                    expression = Translator(master, origin=origin).translate_formula(ref)
                except (ImportError, KeyError, ValueError, IndexError):
                    pass
            if expression is not None:
                records.append(record(where, "formula", expression))
            else:
                diagnostics.append({"locator": where, "message": "Formula expression unavailable. Install openpyxl for shared formulas or inspect the original."})
        stored, value_type = cell_value(cell, strings)
        if stored is None:
            state = "missing-cache" if formula is not None else "blank"
        elif formula is None:
            state = "literal"
        else:
            state = "cached-error" if value_type == "error" else "cached"
        records.append(record(where, "value", stored if stored is not None else "", state,
                              value_type if state != "missing-cache" else None))
    for kind, target in relationships(archive, part).values():
        if kind == "threadedComment":
            diagnostics.append({"message": f"Threaded comments on {name} require inspection in the original workbook."})
        if kind != "comments":
            continue
        for comment in xml(archive, target).findall("commentList/comment"):
            ref = comment.attrib["ref"]
            comments.append(ref)
            refs.append(ref)
            records.append(record(locator(name, visibility, ref, hidden_rows), "comment", rich_text(comment.find("text"))))
    extents = [coordinates(ref) for ref in refs]
    rows = max([int(row.attrib["r"]) for row in row_nodes] + [row for row, _ in extents] + [0])
    columns = max([column for _, column in extents] + [0])
    return {"name": name, "visibility": visibility, "rows": rows, "columns": columns,
            "hiddenRows": sorted(hidden_rows), "mergedRanges": merges, "comments": comments}, records


def ooxml(data, extension):
    diagnostics, records, sheets, names = [], [], [], []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        root_targets = relationships(archive, "")
        part = next((target for kind, target in root_targets.values() if kind == "officeDocument"), "xl/workbook.xml")
        workbook = xml(archive, part)
        targets = relationships(archive, part)
        strings_part = next((target for kind, target in targets.values() if kind == "sharedStrings"), None)
        strings = [rich_text(node) for node in xml(archive, strings_part).findall("si")] if strings_part else []
        workbook_sheets = workbook.findall("sheets/sheet")
        for sheet in workbook_sheets:
            name, visibility = sheet.attrib["name"], sheet.get("state", "visible")
            rid = next(value for key, value in sheet.attrib.items() if key.endswith("}id"))
            try:
                kind, location = targets[rid]
                if kind != "worksheet":
                    raise ValueError(f"Sheet type {kind} has no cell grid")
                info, items = worksheet(archive, location, name, visibility, strings, diagnostics)
                records.extend(items)
            except (ValueError, KeyError, ET.ParseError, zipfile.BadZipFile) as error:
                info = {"name": name, "visibility": visibility, "rows": 0, "columns": 0,
                        "hiddenRows": [], "mergedRanges": [], "comments": [], "status": "failed"}
                diagnostics.append({"message": f"Cannot read sheet {name!r}. Inspect or re-export the original. {error}"})
            sheets.append(info)
        for entry in workbook.findall("definedNames/definedName"):
            item = {"name": entry.attrib["name"], "expression": entry.text or ""}
            if "localSheetId" in entry.attrib:
                item["sheet"] = sheets[int(entry.attrib["localSheetId"])]["name"]
            names.append(item)
    return result(extension, sheets, names, records, diagnostics)


def legacy(data):
    import xlrd
    from calc import recalculate

    book = xlrd.open_workbook(file_contents=data, formatting_info=True)
    diagnostics, sheets, records, names = [], [], [], []
    formulas = {}
    try:
        converted = ooxml(recalculate(data, "xls"), "xlsx")
        formulas = {(rec["locator"]["sheet"], rec["locator"]["address"]): rec["text"]
                    for rec in converted["records"] if rec["field"] == "formula"}
        diagnostics.extend(converted["diagnostics"])
        diagnostics.append({"message": "XLS formulas are reconstructed by LibreOffice. Inspect original BIFF for unsupported or rewritten expressions. Values come from the original XLS."})
    except Exception as error:
        diagnostics.append({"message": f"XLS formula conversion unavailable. Original BIFF values remain readable. {error}"})
    for sheet in book.sheets():
        visibility = ("visible", "hidden", "veryHidden")[sheet.visibility]
        hidden_rows = {row + 1 for row, info in sheet.rowinfo_map.items() if info.hidden}
        comments = []
        for row in range(sheet.nrows):
            for col in range(sheet.row_len(row)):
                ctype, value = sheet.cell_type(row, col), sheet.cell_value(row, col)
                ref = address(row + 1, col + 1)
                where = locator(sheet.name, visibility, ref, hidden_rows)
                expression = formulas.get((sheet.name, ref))
                if expression:
                    records.append(record(where, "formula", expression))
                is_error = ctype == xlrd.XL_CELL_ERROR
                value_type = ("blank", "string", "number", "date", "boolean", "error", "blank")[ctype]
                if is_error:
                    value = xlrd.biffh.error_text_from_code.get(value, str(value))
                elif isinstance(value, float) and value.is_integer():
                    value = int(value)
                state = ("cached-error" if is_error else "cached") if expression else "blank" if value_type == "blank" else "literal"
                records.append(record(where, "value", str(value), state, value_type))
        for (row, col), note in sheet.cell_note_map.items():
            ref = address(row + 1, col + 1)
            comments.append(ref)
            records.append(record(locator(sheet.name, visibility, ref, hidden_rows), "comment", note.text))
        merges = [address(r0 + 1, c0 + 1) + ":" + address(r1, c1) for r0, r1, c0, c1 in sheet.merged_cells]
        sheets.append({"name": sheet.name, "visibility": visibility, "rows": sheet.nrows, "columns": sheet.ncols,
                       "hiddenRows": sorted(hidden_rows), "mergedRanges": merges, "comments": comments})
    for name in book.name_obj_list:
        if name.result is not None:
            entry = {"name": name.name, "expression": name.result.text}
            if name.scope >= 0:
                entry["sheet"] = sheets[name.scope]["name"]
            names.append(entry)
    return result("xls", sheets, names, records, diagnostics)


def result(extension, sheets, names, records, diagnostics):
    return {"status": "partial" if diagnostics else "extracted", "sheetCount": len(sheets),
            "spreadsheet": {"format": extension, "sheets": sheets, "names": names},
            "diagnostics": diagnostics, "records": records}


def main():
    extension = sys.argv[1]
    data = sys.stdin.buffer.read()
    try:
        if extension == "recalculate":
            from calc import recalculate
            output = recalculate(data, "xlsx")
            parsed = ooxml(output, "xlsx")
            if parsed["status"] != "extracted":
                raise RuntimeError("The recalculated workbook could not be reopened without diagnostics.")
            before = ooxml(data, "xlsx")
            before_by_cell = {(item["locator"]["sheet"], item["locator"]["address"]): item["text"]
                              for item in before["records"] if item.get("field") == "formula"}
            after_by_cell = {(item["locator"]["sheet"], item["locator"]["address"]): item["text"]
                             for item in parsed["records"] if item.get("field") == "formula"}
            if before_by_cell != after_by_cell:
                raise RuntimeError("The recalculator changed live formula addresses or expressions. Review the workbook in Calc.")
            values = {(item["locator"]["sheet"], item["locator"]["address"]): item
                      for item in parsed["records"] if item.get("field") == "value"}
            missing = [key for key, item in values.items() if item.get("state") == "missing-cache"]
            if missing:
                raise RuntimeError("LibreOffice did not store results for formulas at " + ", ".join(f"{sheet}!{address}" for sheet, address in missing))
            sys.stdout.buffer.write(b"XLSX\n" + output)
            return
        parsed = legacy(data) if extension == "xls" else ooxml(data, extension)
    except Exception as error:
        parsed = {"status": "failed", "diagnostics": [{"message": f"Workbook reader could not open or process the source. {error}"}],
                  "records": []}
    sys.stdout.write(json.dumps(parsed, ensure_ascii=True, allow_nan=False))


if __name__ == "__main__":
    main()
