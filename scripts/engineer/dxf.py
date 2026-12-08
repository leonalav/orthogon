"""Read DXF evidence with ezdxf. Coordinates are WCS in drawing units."""

import json
import math
import pathlib
import sys
import tempfile
from collections import Counter

import ezdxf
from ezdxf import units
from ezdxf.math import Matrix44, Vec3


def unit_status(evidence):
    code = evidence[0]["code"]
    if code is None or code == 0:
        status = "missing" if code is None else "unitless"
    elif any(item["code"] not in (None, 0, code) for item in evidence[1:]):
        status = "conflicting"
    else:
        try:
            return {
                "status": "resolved", "symbol": units.unit_name(code),
                "metresPerUnit": units.conversion_factor(code, units.M), "evidence": evidence,
            }
        except (TypeError, ValueError, IndexError):
            status = "unsupported"
    return {"status": status, "evidence": evidence}


def point(vector):
    values = tuple(vector)
    if not all(math.isfinite(v) for v in values):
        raise ValueError("Nonfinite coordinate")
    return values


def bounds(points):
    axes = list(zip(*points))
    return {"min": [min(axis) for axis in axes], "max": [max(axis) for axis in axes]}


def arc_bounds(entity, matrix):
    ocs = entity.ocs()
    radius = entity.dxf.radius
    if radius <= 0 or not math.isfinite(radius):
        raise ValueError("Invalid radius")
    center = point(matrix.transform(ocs.to_wcs(entity.dxf.center)))
    x_axis = point(matrix.transform_direction(ocs.to_wcs(Vec3(radius, 0, 0))))
    y_axis = point(matrix.transform_direction(ocs.to_wcs(Vec3(0, radius, 0))))
    if entity.dxftype() == "CIRCLE":
        span = math.tau
        start = 0
    else:
        start = math.radians(entity.dxf.start_angle)
        finish = math.radians(entity.dxf.end_angle)
        span = (finish - start) % math.tau
        if span == 0:
            raise ValueError("Ambiguous arc sweep")
    angles = [start, start + span]
    for a, b in zip(x_axis, y_axis):
        angle = math.atan2(b, a)
        angles.extend(t for t in (angle, angle + math.pi) if (t - start) % math.tau <= span)
    return bounds([point(c + a * math.cos(t) + b * math.sin(t) for c, a, b in zip(center, x_axis, y_axis))
                   for t in angles])


def geometry(entity, matrix):
    kind = entity.dxftype()
    if kind in {"TEXT", "ATTRIB", "ATTDEF"}:
        return {"position": point(matrix.transform(entity.ocs().to_wcs(entity.dxf.insert)))}
    if kind == "MTEXT":
        return {"position": point(matrix.transform(entity.dxf.insert))}
    if kind in {"CIRCLE", "ARC"}:
        return {"bounds": arc_bounds(entity, matrix)}
    if kind == "LINE":
        vertices = [entity.dxf.start, entity.dxf.end]
    elif kind == "LWPOLYLINE":
        points = list(entity.get_points("xyb"))
        if len(points) < 2 or any(bulge for _, _, bulge in points):
            return {}
        vertices = [entity.ocs().to_wcs(Vec3(x, y, entity.dxf.elevation)) for x, y, _ in points]
        if entity.closed:
            vertices.append(vertices[0])
    else:
        return {}
    world = list(matrix.transform_vertices(vertices))
    length = sum(a.distance(b) for a, b in zip(world, world[1:]))
    if not math.isfinite(length):
        raise ValueError("Nonfinite length")
    return {"bounds": bounds([point(v) for v in world]), "length": length}


TITLE_TAGS = {
    "SHEET": "SHEET", "SHEETNO": "SHEET", "SHEETNUMBER": "SHEET", "DRAWINGNO": "SHEET",
    "REV": "REVISION", "REVISION": "REVISION", "TITLE": "TITLE", "DRAWINGTITLE": "TITLE",
}


def extract(doc):
    header_evidence = [{"source": "$INSUNITS", "code": doc.header.get("$INSUNITS")}]
    records, diagnostics = [], []
    layers = Counter({layer.dxf.name: 0 for layer in doc.layers})
    measured_bounds = []
    title_fields = {}

    def walk(entity, layout, matrix, insert_path, active, evidence, inherited_layer, count=True):
        kind = entity.dxftype()
        handle = entity.dxf.handle
        source_layer = entity.dxf.get("layer", "0")
        layer = inherited_layer if source_layer == "0" else source_layer
        locator = {
            "selector": "dxf:" + "/".join((*insert_path, handle)),
            "entity": handle, "type": kind, "layout": layout, "layer": layer, "insertPath": insert_path,
        }
        if kind in {"ATTRIB", "ATTDEF"}:
            locator["attribute"] = entity.dxf.tag
        if count:
            layers[layer] += 1
        record = {"kind": "anchor", "text": "", "locator": locator}
        records.append(record)

        try:
            if kind == "INSERT":
                block = entity.block()
                record["text"] = entity.dxf.name
                record["kind"] = "text"
                if block is None:
                    raise ValueError("Undefined block reference.")
                name = block.name.casefold()
                if name in active or len(active) >= 32:
                    raise ValueError("Cyclic or excessively nested block reference.")
                block_evidence = [*evidence, {"source": "BLOCK_RECORD", "handle": block.block_record_handle,
                                             "code": block.units}]
                instances = entity.multi_insert() if entity.mcount > 1 else (entity,)
                for index, instance in enumerate(instances):
                    occurrence = handle if entity.mcount == 1 else f"{handle}[{index}]"
                    next_path = [*insert_path, occurrence]
                    child_matrix = instance.matrix44() @ matrix
                    for attr, original in zip(instance.attribs, entity.attribs):
                        # Attached attributes already live in the insert's parent
                        # coordinate frame. A virtual MINSERT attribute loses its handle.
                        if attr is not original:
                            attr.dxf.handle = original.dxf.handle
                        walk(attr, layout, matrix, next_path, active, evidence, layer, count=False)
                    for child in block:
                        if child.dxftype() != "ATTDEF":
                            walk(child, layout, child_matrix, next_path, (*active, name), block_evidence, layer)
                return

            if kind in {"TEXT", "ATTRIB", "ATTDEF", "MTEXT"}:
                value = entity.plain_text() if kind == "MTEXT" or getattr(entity, "has_embedded_mtext_entity", False) else entity.dxf.text
                record.update(kind="text", text=value)
                if kind == "ATTRIB" and count is False:
                    tag = TITLE_TAGS.get("".join(c for c in entity.dxf.tag.upper() if c.isalnum()))
                    if tag and len(value) <= 256:
                        title_fields.setdefault(tag, set()).add(value)
            values = geometry(entity, matrix)
            if values:
                record["geometry"] = {"units": unit_status(evidence), "frame": "dxf-layout-wcs", "values": values}
                if "bounds" in values and layout == "Model":
                    measured_bounds.extend([values["bounds"]["min"], values["bounds"]["max"]])
        except (ValueError, TypeError, AttributeError, ZeroDivisionError, OverflowError, ezdxf.DXFError) as error:
            reason = str(error) if type(error) is ValueError else type(error).__name__
            diagnostic = {"message": f"{kind} extraction failed: {reason[:160]}", "locator": locator}
            diagnostics.append(diagnostic)
            record["geometry"] = {"units": unit_status(evidence), "frame": "dxf-layout-wcs",
                                  "values": {}, "diagnostic": diagnostic["message"]}

    for layout in doc.layouts:
        evidence = header_evidence if layout.name == "Model" else [
            {"source": "PAPERSPACE_BLOCK_RECORD", "handle": layout.block_record_handle, "code": layout.units}
        ]
        for entity in layout:
            walk(entity, layout.name, Matrix44(), [], (), evidence, "0")
    title = {key: next(iter(values)) for key, values in sorted(title_fields.items()) if len(values) == 1}
    blocks = [{"name": block.name, "handle": block.block_record_handle, "units": block.units, "base": point(block.block.dxf.base_point)}
              for block in doc.blocks if not block.name.upper().startswith(("*MODEL_SPACE", "*PAPER_SPACE"))]
    cad = {
        "layers": [{"name": name, "count": layers[name]} for name in sorted(layers)],
        "blocks": sorted(blocks, key=lambda block: block["name"]),
        "units": unit_status(header_evidence), "supportedModelspaceShapes": len(measured_bounds) // 2,
    }
    if measured_bounds:
        cad["supportedModelspaceBounds"] = bounds(measured_bounds)
    result = {"status": "partial" if diagnostics else "extracted", "cad": cad,
              "diagnostics": diagnostics, "records": records}
    if title:
        result["titleBlock"] = title
        if title.get("REVISION"):
            result["revision"] = title["REVISION"]
    return result


def read():
    with tempfile.TemporaryDirectory(prefix="engineer-dxf-") as directory:
        path = pathlib.Path(directory) / "drawing.dxf"
        path.write_bytes(sys.stdin.buffer.read())
        try:
            document = ezdxf.readfile(path)
        except (OSError, UnicodeError, ValueError, ezdxf.DXFError):
            return {"status": "failed", "records": [],
                    "diagnostics": [{"message": "Invalid or corrupt DXF (ezdxf).", "locator": {"section": "DXF"}}]}
    return extract(document)


if __name__ == "__main__":
    print(json.dumps(read(), ensure_ascii=True, allow_nan=False, separators=(",", ":")))
