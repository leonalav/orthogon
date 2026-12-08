"""Index PLY vertex positions, polygon indices and their raw bounding box."""

import io
import json
import sys

import numpy as np
from trimesh.exchange.ply import load_ply


def declared_elements(stream):
    elements = {}
    for raw_line in stream:
        parts = raw_line.split()
        if parts == [b"end_header"]:
            return elements
        if parts[:1] == [b"element"]:
            _, name, count = parts
            if name in elements or name not in {b"vertex", b"face"} or int(count) < 0:
                raise ValueError("Unsupported PLY element declaration.")
            elements[name] = {"count": int(count), "properties": []}
        elif parts[:1] == [b"property"]:
            elements[name]["properties"].append(parts[1:])
    raise ValueError("Missing PLY header terminator.")


def validate_ascii(stream, declared):
    # Trimesh can coerce fractional indices and ignore inconsistent list lengths.
    # Validate face rows against the source before reading its decoded array.
    for name, element in declared.items():
        properties = element["properties"]
        for _ in range(element["count"]):
            row = stream.readline().split()
            if name == b"vertex":
                if len(row) != len(properties):
                    raise ValueError("Invalid ASCII PLY vertex row.")
            else:
                integers = [int(token) for token in row]
                if len(integers) < 4 or integers[0] != len(integers) - 1:
                    raise ValueError("Invalid ASCII PLY face row.")
                if any(i < 0 or i >= declared[b"vertex"]["count"] for i in integers[1:]):
                    raise ValueError("Out-of-range ASCII PLY face index.")
    if stream.read().strip():
        raise ValueError("Unexpected trailing ASCII PLY rows.")


def read():
    diagnostic = {"section": "PLY"}
    try:
        stream = io.BytesIO(sys.stdin.buffer.read())
        if stream.readline().strip() != b"ply":
            raise ValueError("Missing PLY signature.")
        form = stream.readline().split()
        formats = {b"ascii", b"binary_little_endian"}
        if len(form) != 3 or form[0] != b"format" or form[2] != b"1.0":
            raise ValueError("Invalid PLY format declaration.")
        if form[1] not in formats:
            return {"status": "unsupported", "records": [],
                    "diagnostics": [{"message": "Export PLY as ASCII or binary little-endian.", "locator": diagnostic}]}
        encoding = form[1].decode("ascii")
        declared = declared_elements(stream)
        face_props = declared.get(b"face", {}).get("properties")
        if face_props and (len(face_props) != 1 or len(face_props[0]) != 4 or face_props[0][0] != b"list"
                           or face_props[0][-1] not in {b"vertex_index", b"vertex_indices"}):
            raise ValueError("Unsupported face properties.")
        if form[1] == b"ascii":
            validate_ascii(stream, declared)
        stream.seek(0)
        parsed = load_ply(stream, fix_texture=False, skip_materials=True)
        elements = parsed["metadata"]["_ply_raw"]
        diagnostic["section"] = "PLY.vertex"
        xyz = np.asarray(parsed["vertices"], dtype=float)
        if not len(xyz) or len(xyz) != declared[b"vertex"]["count"] or not np.isfinite(xyz).all():
            raise ValueError("Expected finite xyz coordinates for at least one vertex.")
        faces = []
        if declared.get(b"face", {}).get("count"):
            diagnostic["section"] = "PLY.face"
            face = elements["face"]
            data = face["data"]
            if isinstance(data, dict):
                faces = data.get("vertex_indices", data.get("vertex_index"))
            elif isinstance(data, np.ndarray) and data.dtype.names:
                name = "vertex_index" if "vertex_index" in data.dtype.names else "vertex_indices"
                lengths, faces = data[name]["f0"], data[name]["f1"]
                if not np.all(lengths == faces.shape[1]):
                    raise ValueError("Nonuniform binary face lengths.")
            else:
                faces = data
            faces = np.asarray(faces)
            if (faces.ndim != 2 or faces.shape[0] != declared[b"face"]["count"] or faces.shape[1] < 3
                    or faces.dtype.kind not in "ui" or faces.min() < 0 or faces.max() >= len(xyz)):
                raise ValueError("Invalid or unsupported face indices.")
            faces = faces.tolist()
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError, OSError, UnboundLocalError):
        return {"status": "failed", "records": [],
                "diagnostics": [{"message": "Invalid, truncated or unsupported PLY data.", "locator": diagnostic}]}
    units = {"status": "missing", "evidence": [{"source": "PLY 1.0 has no declared length-unit field"}]}
    bounds = {"min": xyz.min(axis=0).tolist(), "max": xyz.max(axis=0).tolist()}
    mesh = {"encoding": encoding, "vertexCount": len(xyz),
            "faceCount": len(faces), "bounds": bounds, "units": units}
    records = [{
        "kind": "anchor", "text": json.dumps(mesh, separators=(",", ":")),
        "geometry": {"frame": "ply-source", "units": units, "values": {"bounds": bounds}, "method": "vertex-extents"},
        "locator": {"selector": "ply:mesh", "section": "mesh"},
    }]
    for name, rows in (("vertex", xyz), ("face", faces)):
        for first in range(0, len(rows), 256):
            chunk = rows[first:first + 256]
            records.append({"kind": "anchor",
                            "locator": {"selector": f"ply:{name}:{first}", "section": name, "first": first,
                                        "last": first + len(chunk) - 1},
                            "text": json.dumps(chunk.tolist() if name == "vertex" else chunk,
                                               allow_nan=False, separators=(",", ":"))})
    return {"status": "extracted", "records": records, "diagnostics": [], "mesh": mesh}


if __name__ == "__main__":
    print(json.dumps(read(), allow_nan=False, separators=(",", ":")))
