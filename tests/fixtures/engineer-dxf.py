import json
import pathlib
import sys

import ezdxf


def create(path, units, factor=1, broken=False, conflict=False, missing=False):
    doc = ezdxf.new("R2010", units=units)
    for name in ("WIRING", "NOTES", "SHEET"):
        doc.layers.new(name)

    def p(x, y):
        return (x * factor, y * factor)

    inner = doc.blocks.new("DETAIL", base_point=p(1, 2))
    line = inner.add_line(p(1, 2), p(4, 2), dxfattribs={"layer": "WIRING"})
    circle = inner.add_circle(p(1, 2), factor, dxfattribs={"layer": "WIRING"})
    note = inner.add_text("Circuit reference", dxfattribs={"insert": p(2, 3), "layer": "NOTES"})
    outer = doc.blocks.new("ASSEMBLY", base_point=p(3, 4))
    if conflict:
        inner.units = 6
    nested = outer.add_blockref("DETAIL", p(3, 4), dxfattribs={"rotation": 90, "xscale": 2, "yscale": 3})
    title = doc.blocks.new("TITLE_BLOCK")
    title.add_attdef("SHEET", p(0, 0), dxfattribs={"layer": "SHEET"})
    title.add_attdef("REVISION", p(2, 0), dxfattribs={"layer": "SHEET"})
    model = doc.modelspace()
    first = model.add_blockref("ASSEMBLY", p(10, 20), dxfattribs={"rotation": 90, "xscale": 4, "yscale": 5})
    second = model.add_blockref("ASSEMBLY", p(50, 60), dxfattribs={"layer": "WIRING"})
    fields = model.add_blockref("TITLE_BLOCK", p(3, 5)).add_auto_attribs({"SHEET": "E-999", "REVISION": "D"})
    paragraph = model.add_mtext(r"Note\Psecond line", dxfattribs={"insert": p(6, 8), "layer": "NOTES"})
    long_note = model.add_mtext(" ".join(f"segment-{i:04}" for i in range(2500)))
    for i in range(160):
        model.add_text(f"Repeated record {i:03}", dxfattribs={"insert": p(i, 0), "layer": "NOTES"})
    bad = model.add_blockref("UNDEFINED", p(0, 0)) if broken else None
    paper = doc.layout()
    paper.units = 4
    paper_line = paper.add_line((0, 0), (25.4, 0))
    doc.saveas(path, fmt="bin" if path.name == "mm.dxf" else "asc")
    if missing:
        lines = path.read_text().splitlines()
        index = lines.index("$INSUNITS")
        del lines[index - 1:index + 3]
        path.write_text("\n".join(lines) + "\n")
    return {
        "first": first.dxf.handle, "second": second.dxf.handle, "nested": nested.dxf.handle,
        "line": line.dxf.handle, "circle": circle.dxf.handle, "note": note.dxf.handle,
        "title": fields.dxf.handle, "sheet": fields.attribs[0].dxf.handle,
        "paragraph": paragraph.dxf.handle, "long": long_note.dxf.handle,
        "broken": bad.dxf.handle if bad else None, "paperLine": paper_line.dxf.handle,
    }


root = pathlib.Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
print(json.dumps({
    "inch": create(root / "inch.dxf", 1, broken=True),
    "mm": create(root / "mm.dxf", 4, 25.4),
    "unitless": create(root / "unitless.dxf", 0),
    "missing": create(root / "missing.dxf", 1, missing=True),
    "conflict": create(root / "conflict.dxf", 1, conflict=True),
}))
