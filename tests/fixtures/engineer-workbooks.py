"""Generate original synthetic workbook packages and inspect stored values independently."""

import argparse
import json
from pathlib import Path
import struct
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml"


def relationships(entries):
    content = "".join(
        f'<Relationship Id="{id_}" Type="{REL}/{kind}" Target="{target}"/>'
        for id_, kind, target in entries
    )
    return f'<Relationships xmlns="{PACKAGE_REL}">{content}</Relationships>'


def sheet(content):
    return f'<worksheet xmlns="{MAIN}" xmlns:r="{REL}">{content}</worksheet>'


def make_package(output, sheets, *, names="", comment=False, macro_enabled=False):
    parts = {
        "_rels/.rels": relationships([("rId1", "officeDocument", "xl/workbook.xml")])
    }
    sheet_tags = []
    workbook_relationships = []
    part_types = {
        "xl/workbook.xml": (
            "application/vnd.ms-excel.sheet.macroEnabled.main+xml"
            if macro_enabled
            else f"{MIME}.sheet.main+xml"
        )
    }
    for number, (name, state, content) in enumerate(sheets, 1):
        id_ = f"rId{number}"
        target = f"worksheets/sheet{number}.xml"
        sheet_tags.append(
            f'<sheet name="{name}" sheetId="{number}" state="{state}" r:id="{id_}"/>'
        )
        workbook_relationships.append((id_, "worksheet", target))
        parts[f"xl/{target}"] = sheet(content)
        part_types[f"xl/{target}"] = f"{MIME}.worksheet+xml"
    if comment:
        parts["xl/comments2.xml"] = (
            f'<comments xmlns="{MAIN}"><authors><author>Fixture reviewer</author></authors>'
            '<commentList><comment ref="A1" authorId="0"><text>'
            '<r><t xml:space="preserve">Maintain </t></r>'
            '<r><t>exactly 17 m of clearance.</t></r>'
            '</text></comment></commentList></comments>'
        )
        parts["xl/worksheets/_rels/sheet2.xml.rels"] = relationships(
            [("rId1", "comments", "../comments2.xml")]
        )
        part_types["xl/comments2.xml"] = f"{MIME}.comments+xml"
    parts["xl/workbook.xml"] = (
        f'<workbook xmlns="{MAIN}" xmlns:r="{REL}">'
        f'<sheets>{"".join(sheet_tags)}</sheets>{names}</workbook>'
    )
    parts["xl/_rels/workbook.xml.rels"] = relationships(workbook_relationships)
    overrides = "".join(
        f'<Override PartName="/{part}" ContentType="{mime}"/>'
        for part, mime in sorted(part_types.items())
    )
    parts["[Content_Types].xml"] = (
        f'<Types xmlns="{TYPES}">'
        f'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        f'<Default Extension="xml" ContentType="application/xml"/>{overrides}</Types>'
    )
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for name, content in sorted(parts.items()):
            entry = ZipInfo(name)
            archive.writestr(entry, content.encode("utf-8"), compress_type=ZIP_DEFLATED)


def fidelity_workbook(output, macro_enabled):
    visible = '<sheetData><row r="1"><c r="A1"><v>17</v></c></row></sheetData>'
    hidden = (
        '<dimension ref="A1:J4"/><sheetData>'
        '<row r="1" hidden="1">'
        '<c r="A1"><v>17</v></c><c r="B1"><v>17</v></c>'
        '<c r="C1"><f>42-42</f><v>0</v></c>'
        '<c r="D1" t="b"><f>1=2</f><v>0</v></c>'
        '<c r="E1" t="str"><f>""</f><v/></c>'
        '<c r="F1" t="e"><f>1/0</f><v>#DIV/0!</v></c>'
        '<c r="G1"><f>2+2</f></c>'
        '<c r="H1"><f>Visible!A1*2</f><v>999</v></c>'
        '<c r="I1" t="str"><f>"橋"</f><v>橋</v></c>'
        '</row>'
        '<row r="2"><c r="A2" t="inlineStr"><is><t>Hidden span</t></is></c></row>'
        '<row r="3"><c r="A3"><v>1.2300</v></c>'
        '<c r="E3"><f t="shared" ref="E3:F3" si="0">A1+1</f><v>18</v></c>'
        '<c r="F3"><f t="shared" si="0"/><v>18</v></c>'
        '<c r="G3"><f t="array" ref="G3">SUM(A1:B1)</f><v>34</v></c></row>'
        f'<row r="4"><c r="A4" t="inlineStr"><is><t xml:space="preserve">{"界🧰é " * 1000}'
        '</t></is></c></row></sheetData>'
        '<mergeCells count="1"><mergeCell ref="A2:B2"/></mergeCells>'
    )
    vault = '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Exception only here.</t></is></c></row></sheetData>'
    names = (
        '<definedNames><definedName name="Clearance_Ω">\'Hidden Ω\'!$A$1</definedName>'
        '<definedName name="Local_橋" localSheetId="1">\'Hidden Ω\'!$A$2:$B$2</definedName>'
        '</definedNames>'
    )
    make_package(
        output,
        [("Visible", "visible", visible), ("Hidden Ω", "hidden", hidden), ("Vault", "veryHidden", vault)],
        names=names,
        comment=True,
        macro_enabled=macro_enabled,
    )


def stale_workbook(output):
    inputs = '<sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData>'
    results = (
        '<sheetData><row r="1">'
        '<c r="A1"><f>Inputs!A1*6</f><v>999</v></c>'
        '<c r="B1"><f>A1+1</f><v>888</v></c>'
        '</row></sheetData>'
    )
    make_package(output, [("Inputs", "visible", inputs), ("Results", "visible", results)])


def inspect_results(source):
    with ZipFile(source) as archive:
        tree = ET.fromstring(archive.read("xl/worksheets/sheet2.xml"))
    return {
        cell.attrib["r"]: [
            cell.findtext(f"{{{MAIN}}}f"), cell.findtext(f"{{{MAIN}}}v")
        ]
        for cell in tree.iter(f"{{{MAIN}}}c")
    }


def make_legacy(output):
    # xlwt writes an original BIFF8 .xls. Both inputs come from this fixture.
    import xlwt

    workbook = xlwt.Workbook()
    sheet_ = workbook.add_sheet("Legacy")
    sheet_.write(0, 0, 21)
    sheet_.write(0, 1, "Bridge clearance")
    sheet_.write(0, 2, xlwt.Formula("A1*2"))
    workbook.save(str(output))


def inspect_legacy(source):
    # xlrd independently opens the source .xls. Read the FORMULA record from its
    # Workbook stream too, because xlrd exposes cached values only.
    import xlrd
    from xlrd.compdoc import CompDoc

    workbook = xlrd.open_workbook(str(source))
    sheet_ = workbook.sheet_by_name("Legacy")
    stream = CompDoc(source.read_bytes()).get_named_stream("Workbook")
    position = 0
    while position + 4 <= len(stream):
        opcode, size = struct.unpack_from("<HH", stream, position)
        position += 4
        if opcode == 0x0006:
            row, column = struct.unpack_from("<HH", stream, position)
            formula_size = struct.unpack_from("<H", stream, position + 20)[0]
            formula = stream[position + 22:position + 22 + formula_size]
            return {
                "values": sheet_.row_values(0)[:2],
                "formula_cell": [row + 1, column + 1],
                "formula_bytes": formula.hex(),
            }
        position += size
    raise ValueError("The source workbook contains no BIFF8 FORMULA record")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action", choices=("fidelity", "macro", "stale", "inspect", "legacy", "inspect-legacy")
    )
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    if args.action in ("fidelity", "macro"):
        fidelity_workbook(args.path, macro_enabled=args.action == "macro")
    elif args.action == "stale":
        stale_workbook(args.path)
    elif args.action == "legacy":
        make_legacy(args.path)
    elif args.action == "inspect":
        print(json.dumps(inspect_results(args.path)))
    else:
        print(json.dumps(inspect_legacy(args.path)))
