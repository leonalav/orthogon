"""Find ruled table cells from PDFium path segments and positioned glyphs."""

import ctypes
from itertools import pairwise

from pypdfium2 import raw


TOLERANCE = 0.5


def close(a, b):
    return abs(a - b) <= TOLERANCE


def path_lines(obj):
    """Return stroke segments, whether they describe the whole path, and any fill rectangle."""
    if not raw.FPDFPath_CountSegments(obj):
        return [], False, None
    fill = ctypes.c_int()
    stroke = raw.FPDF_BOOL()
    raw.FPDFPath_GetDrawMode(obj, fill, stroke)
    matrix = obj.get_matrix()
    segments = []
    start = previous = None
    ruled = True
    for index in range(raw.FPDFPath_CountSegments(obj)):
        segment = raw.FPDFPath_GetPathSegment(obj, index)
        x, y = ctypes.c_float(), ctypes.c_float()
        if not raw.FPDFPathSegment_GetPoint(segment, x, y):
            return [], False, None
        current = matrix.on_point(x.value, y.value)
        kind = raw.FPDFPathSegment_GetType(segment)
        if kind == raw.FPDF_SEGMENT_MOVETO:
            start = current
        elif kind == raw.FPDF_SEGMENT_LINETO and previous is not None:
            ruled = add_segment(segments, previous, current) and ruled
        else:
            ruled = False
        if raw.FPDFPathSegment_GetClose(segment) and start is not None:
            ruled = add_segment(segments, current, start) and ruled
        previous = current
    if stroke.value:
        return segments, ruled, None
    horizontal = [s for s in segments if s[0] == "h"]
    vertical = [s for s in segments if s[0] == "v"]
    if fill.value and ruled and len(horizontal) == len(vertical) == 2:
        bounds = obj.get_bounds()
        if closed_cell(horizontal, vertical, bounds):
            return [], False, bounds
    return [], False, None


def add_segment(segments, a, b):
    if close(a[0], b[0]) and close(a[1], b[1]):
        return True
    if close(a[0], b[0]):
        segments.append(("v", (a[0] + b[0]) / 2, *sorted((a[1], b[1]))))
    elif close(a[1], b[1]):
        segments.append(("h", (a[1] + b[1]) / 2, *sorted((a[0], b[0]))))
    else:
        return False
    return True


def intersects(horizontal, vertical):
    _, y, left, right = horizontal
    _, x, bottom, top = vertical
    tol = TOLERANCE
    return left - tol <= x <= right + tol and bottom - tol <= y <= top + tol


def components(segments):
    parent = list(range(len(segments)))

    def root(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    horizontals = [i for i, item in enumerate(segments) if item[0] == "h"]
    verticals = [i for i, item in enumerate(segments) if item[0] == "v"]
    for h in horizontals:
        for v in verticals:
            if intersects(segments[h], segments[v]):
                parent[root(v)] = root(h)
    groups = {}
    for i in range(len(segments)):
        groups.setdefault(root(i), []).append(i)
    return groups.values()


def coordinates(strokes):
    positions = []
    for value in sorted(stroke[1] for stroke in strokes):
        if not positions or not close(value, positions[-1]):
            positions.append(value)
    return positions


def covers(strokes, coordinate, lo, hi):
    end = lo
    for left, right in sorted((left, right) for _, axis, left, right in strokes if close(axis, coordinate)):
        if left > end + TOLERANCE:
            break
        end = max(end, right)
        if end >= hi - TOLERANCE:
            return True
    return False


def contains(outer, inner):
    return (outer[0] - TOLERANCE <= inner[0] <= inner[2] <= outer[2] + TOLERANCE
            and outer[1] - TOLERANCE <= inner[1] <= inner[3] <= outer[3] + TOLERANCE)


def closed_cell(horizontal, vertical, box):
    left, bottom, right, top = box
    return (covers(horizontal, top, left, right) and covers(horizontal, bottom, left, right)
            and covers(vertical, left, bottom, top) and covers(vertical, right, bottom, top))


def table_candidates(segments):
    # Large drawings still retain their positioned text and graphics flag.
    if len(segments) > 2000:
        return
    for indices in components(segments):
        horizontal = [segments[i] for i in indices if segments[i][0] == "h"]
        vertical = [segments[i] for i in indices if segments[i][0] == "v"]
        xs = coordinates(vertical)
        ys = coordinates(horizontal)[::-1]
        if len(xs) < 3 or len(ys) < 3 or (len(xs) - 1) * (len(ys) - 1) > 10000:
            continue
        cells = []
        for row, (top, bottom) in enumerate(pairwise(ys), 1):
            for column, (left, right) in enumerate(pairwise(xs), 1):
                if closed_cell(horizontal, vertical, (left, bottom, right, top)):
                    cells.append((row, column, (left, bottom, right, top)))
        if cells:
            yield (xs[0], ys[-1], xs[-1], ys[0]), indices, cells


def cell_text(box, lines):
    left, bottom, right, top = box
    parts = []
    for text, glyphs in lines:
        selected = []
        for index, (x0, y0, x1, y1) in glyphs:
            if left <= (x0 + x1) / 2 < right and bottom <= (y0 + y1) / 2 < top:
                selected.append(index)
        if selected:
            parts.append(text[selected[0]:selected[-1] + 1].strip())
    return "\n".join(part for part in parts if part)


def extract_tables(paths, lines):
    segments = []
    path_info = []
    for obj in paths:
        strokes, ruled, background = path_lines(obj)
        start = len(segments)
        segments.extend(strokes)
        path_info.append((range(start, len(segments)), ruled, background))

    tables = []
    table_areas = []
    used = set()
    candidates = sorted(table_candidates(segments), key=lambda candidate: (-candidate[0][3], candidate[0][0]))
    for area, indices, cells in candidates:
        rows = [(row, column, box, cell_text(box, lines)) for row, column, box in cells]
        if sum(bool(value) for _, _, _, value in rows) < 2:
            continue
        used.update(indices)
        table_areas.append((area, [segments[i] for i in indices if segments[i][0] == "h"],
                            [segments[i] for i in indices if segments[i][0] == "v"]))
        tables.append(rows)

    graphic = any(
        not ((indices and ruled and all(i in used for i in indices)) or
             (background is not None and any(contains(area, background) and closed_cell(h, v, background)
                                             for area, h, v in table_areas)))
        for indices, ruled, background in path_info
    )
    return tables, graphic
