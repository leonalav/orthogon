"""Extract locatable text from WordprocessingML without opening external links."""

from collections import defaultdict
from io import BytesIO
import json
import posixpath
import re
import sys
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile
from zlib import error as DeflateError


WORD_NAMESPACES = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
}
# Limit decompression of each XML part before handing it to Expat.
MAX_PART_BYTES = 32 * 1024 * 1024
MC = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"


def word(element):
    namespace, _, tag = element.tag.rpartition("}")
    return tag if namespace[1:] in WORD_NAMESPACES else None


def attribute(element, name):
    for namespace in WORD_NAMESPACES:
        value = element.get("{" + namespace + "}" + name)
        if value is not None:
            return value
    return None


def child(element, tag):
    if element is not None:
        return next((item for item in element if word(item) == tag), None)
    return None


def value(element, tag):
    item = child(element, tag)
    return attribute(item, "val") if item is not None else None


def children(element):
    if element.tag == MC + "AlternateContent":
        # Word may store the same text box in modern and legacy forms.
        choice = element.find(MC + "Choice")
        if choice is not None:
            return choice,
        fallback = element.find(MC + "Fallback")
        return (fallback,) if fallback is not None else ()
    return element


def utf16(text):
    return len(text.encode("utf-16-le")) // 2


class Document:
    def __init__(self, package):
        self.package = package
        self.records = []
        self.diagnostics = []
        self.outline = []
        self.comments = {}
        self.anchors = defaultdict(list)
        self.open_comments = set()
        self.styles = {}

    def read_xml(self, part):
        try:
            member = self.package.getinfo(part)
            if member.file_size > MAX_PART_BYTES:
                raise ValueError("part exceeds decompression limit")
            data = self.package.read(member)
            # OOXML parts do not need a DTD. Removing NULs also detects UTF-16/32 declarations.
            if b"<!DOCTYPE" in data.replace(b"\x00", b"").upper():
                raise ValueError("DTD is unsupported in an OOXML part")
            return ET.fromstring(data)
        except (KeyError, ValueError, ET.ParseError, BadZipFile, OSError, RuntimeError, DeflateError):
            self.diagnostics.append({"locator": {"part": part}, "message": "Word XML part is missing, malformed, or unsupported."})
            return None

    def relationships(self, part):
        folder, name = posixpath.split(part)
        rels = posixpath.join(folder, "_rels", name + ".rels")
        if rels not in self.package.namelist():
            return []
        root = self.read_xml(rels)
        links = []
        for relation in root if root is not None else ():
            if relation.get("TargetMode") == "External":
                continue
            try:
                target = urlsplit(relation.get("Target", ""))
                target_path = unquote(target.path)
                if not target_path or target.scheme or target.netloc or "\\" in target_path:
                    continue
                resolved = posixpath.normpath(target_path.lstrip("/") if target_path.startswith("/")
                                              else posixpath.join(folder, target_path))
                if resolved not in (".", "..") and not resolved.startswith("../"):
                    links.append((relation.get("Type", "").rsplit("/", 1)[-1], resolved))
            except ValueError:
                self.diagnostics.append({"locator": {"part": rels}, "message": "Invalid Word relationship target."})
        return links

    def heading_level(self, paragraph):
        properties = child(paragraph, "pPr")
        style = value(properties, "pStyle")
        outline = value(properties, "outlineLvl")
        seen = set()
        while outline is None and style and style not in seen:
            seen.add(style)
            outline, base = self.styles.get(style, (None, None))
            if outline is None:
                match = re.fullmatch(r"Heading([1-9])", style, re.IGNORECASE)
                if match:
                    outline = str(int(match[1]) - 1)
            style = base
        if outline in tuple(str(number) for number in range(9)):
            return int(outline) + 1
        return None

    def paragraph(self, paragraph, locator, inherited_edit):
        original, revised = [], []
        original_edits, revised_edits = [], []
        old_offset = new_offset = 0
        ranges = dict.fromkeys(self.open_comments, 0)
        edit_stack = [None]

        def extract(node, edit=None):
            nonlocal old_offset, new_offset
            tag = word(node)
            if tag in {"p", "txbxContent", "pPr", "rPr", "instrText", "delInstrText"} and node is not paragraph:
                return
            if tag in {"ins", "del", "moveFrom", "moveTo"}:
                edit = (node, "deleted" if tag in {"del", "moveFrom"} else "inserted")
            if tag in {"commentRangeStart", "commentRangeEnd", "commentReference"}:
                identifier = attribute(node, "id")
                if identifier is None:
                    return
                if tag == "commentRangeStart":
                    ranges[identifier] = new_offset
                    self.open_comments.add(identifier)
                elif tag == "commentRangeEnd":
                    self.add_anchor(identifier, locator, ranges.pop(identifier, new_offset), new_offset)
                    self.open_comments.discard(identifier)
                elif identifier not in ranges and not self.anchors[identifier]:
                    self.add_anchor(identifier, locator, new_offset, new_offset)
                return
            text = node.text or "" if tag in {"t", "delText"} else {
                "tab": "\t", "ptab": "\t", "br": "\n", "cr": "\n",
                "noBreakHyphen": "\u2011", "softHyphen": "\u00ad",
            }.get(tag)
            if text is None:
                for item in children(node):
                    extract(item, edit)
                return
            size = utf16(text)
            if edit is None or edit[1] == "deleted":
                original.append(text)
                if edit is not None:
                    self.add_edit(original_edits, edit, old_offset, size, edit_stack)
                old_offset += size
            if edit is None or edit[1] == "inserted":
                revised.append(text)
                if edit is not None:
                    self.add_edit(revised_edits, edit, new_offset, size, edit_stack)
                new_offset += size
            if edit is None:
                edit_stack[0] = None

        extract(paragraph, inherited_edit)
        for identifier, start in sorted(ranges.items()):
            self.add_anchor(identifier, locator, start, new_offset)
        before, after = "".join(original), "".join(revised)
        if original_edits or revised_edits:
            if before:
                self.add_record(before, locator, {"version": "original", "edits": original_edits})
            if after:
                self.add_record(after, locator, {"version": "revised", "edits": revised_edits})
        elif after:
            self.add_record(after, locator)
        level = self.heading_level(paragraph)
        if level is not None and after and "comment" not in locator:
            self.outline.append({"title": after, "level": level, "locator": locator})

    def add_anchor(self, identifier, locator, start, end):
        self.anchors[identifier].append({**locator, "startColumn": start + 1, "endColumn": end + 1})

    @staticmethod
    def add_edit(edits, edit, start, size, previous):
        element, state = edit
        if previous[0] == edit and edits and edits[-1]["end"] == start:
            edits[-1]["end"] += size
        else:
            metadata = {name: attribute(element, name) for name in ("id", "author", "date")}
            edits.append({**{name: val for name, val in metadata.items() if val is not None},
                          "state": state, "start": start, "end": start + size})
        previous[0] = edit

    def add_record(self, text, locator, metadata=None):
        record = {"kind": "text", "locator": locator, "text": text}
        if metadata:
            record["word"] = metadata
        self.records.append(record)

    def scan_part(self, part, root):
        counters = defaultdict(int)
        saved_comments, self.open_comments = self.open_comments, set()

        def visit(node, location, table_row=None, edit=None):
            tag = word(node)
            if tag in {"ins", "del", "moveFrom", "moveTo"}:
                edit = (node, "deleted" if tag in {"del", "moveFrom"} else "inserted")
            if tag == "tbl":
                counters["table"] += 1
                location = {**{k: v for k, v in location.items() if k not in {"row", "cell"}}, "table": counters["table"]}
                table_row = [0, 0]
            elif tag == "tr" and table_row is not None:
                table_row[0] += 1
                table_row[1] = 0
                location = {**location, "row": table_row[0]}
            elif tag == "tc" and table_row is not None:
                table_row[1] += 1
                location = {**location, "cell": table_row[1]}
            elif tag == "txbxContent":
                counters["textBox"] += 1
                location = {**location, "textBox": counters["textBox"]}
            elif tag == "comment":
                identifier = attribute(node, "id")
                if identifier is not None:
                    location = {**location, "comment": identifier}
                    self.comments[identifier] = {key: val for key in ("author", "date")
                                                 if (val := attribute(node, key)) is not None}
            elif tag == "p":
                counters["paragraph"] += 1
                self.paragraph(node, {**location, "paragraph": counters["paragraph"]}, edit)
            for item in children(node):
                visit(item, location, table_row, edit)

        visit(root, {"part": part})
        self.open_comments = saved_comments

    def extract(self):
        main = next((target for kind, target in self.relationships("") if kind == "officeDocument"),
                    "word/document.xml")
        links = self.relationships(main)
        for kind, part in links:
            if kind == "styles":
                styles = self.read_xml(part)
                if styles is not None:
                    for style in styles:
                        if word(style) == "style" and attribute(style, "type") == "paragraph":
                            self.styles[attribute(style, "styleId")] = (
                                value(child(style, "pPr"), "outlineLvl"), value(style, "basedOn"))
        primary = self.read_xml(main)
        if primary is not None and word(primary) == "document":
            self.scan_part(main, primary)
        else:
            if primary is not None:
                self.diagnostics.append({"locator": {"part": main}, "message": "Invalid Word document root."})
            primary = None
        optional = dict.fromkeys(target for kind, target in links if kind in {"header", "footer", "comments", "footnotes", "endnotes"})
        for part in optional:
            source = self.read_xml(part)
            if source is not None:
                self.scan_part(part, source)
        anchor_records = {}
        for record in list(self.records):
            identifier = record["locator"].get("comment")
            if identifier is not None:
                anchors = self.anchors[identifier]
                comment = dict(self.comments[identifier])
                if len(anchors) <= 1:
                    comment["anchors"] = anchors
                else:
                    if identifier not in anchor_records:
                        first = len(self.records)
                        self.records.extend({"kind": "anchor", "locator": anchor, "text": ""} for anchor in anchors)
                        anchor_records[identifier] = [first, len(self.records) - 1]
                    comment["anchorRecords"] = anchor_records[identifier]
                record.setdefault("word", {})["comment"] = comment
        return {
            "status": ("partial" if self.records or primary is not None else "failed") if self.diagnostics else "extracted",
            "outline": self.outline, "headings": [item["title"] for item in self.outline],
            "records": self.records, "diagnostics": self.diagnostics,
        }


def main():
    try:
        with ZipFile(BytesIO(sys.stdin.buffer.read())) as package:
            result = Document(package).extract()
    except (BadZipFile, OSError):
        result = {"status": "failed", "records": [], "diagnostics": [{"message": "Invalid or unreadable Word package."}]}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
