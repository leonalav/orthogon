"""Index IFC products and source relationships with IfcOpenShell."""

import json
import math
import sys
from collections import Counter, defaultdict

import ifcopenshell
import ifcopenshell.geom
import ifcopenshell.util.placement
import ifcopenshell.util.unit
import numpy as np


def json_text(value):
    return json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(",", ":"))


def length_factor(unit, seen=()):
    if unit.id() in seen or getattr(unit, "UnitType", None) != "LENGTHUNIT":
        return None
    if unit.is_a("IfcSIUnit") and unit.Name == "METRE":
        return ifcopenshell.util.unit.get_prefix_multiplier(unit.Prefix)
    if unit.is_a("IfcConversionBasedUnit") and not getattr(unit, "ConversionOffset", 0):
        conversion = unit.ConversionFactor
        scale = length_factor(conversion.UnitComponent, (*seen, unit.id()))
        return conversion.ValueComponent.wrappedValue * scale if scale is not None else None
    return None


def project_units(projects):
    evidence = [{"source": "IfcProject.UnitsInContext", "projectStepId": project.id(),
                 "assignmentStepId": getattr(project.UnitsInContext, "id", lambda: None)()}
                for project in projects]
    candidates = [unit for project in projects if project.UnitsInContext
                  for unit in project.UnitsInContext.Units if getattr(unit, "UnitType", None) == "LENGTHUNIT"]
    scales = []
    for unit in candidates:
        try:
            scale = length_factor(unit)
        except (RuntimeError, AttributeError, TypeError, ValueError, RecursionError):
            scale = None
        evidence.append({"source": unit.is_a(), "unitStepId": unit.id(), "name": getattr(unit, "Name", None),
                         "prefix": getattr(unit, "Prefix", None)})
        scales.append(scale)
    if len(projects) > 1 or len(candidates) > 1:
        status = "conflicting"
    elif not scales:
        status = "missing"
    elif scales[0] is None or not math.isfinite(scales[0]) or scales[0] <= 0:
        status = "unsupported"
    else:
        return {"status": "resolved", "metresPerUnit": scales[0], "evidence": evidence}
    return {"status": status, "evidence": evidence}


def locator(entity):
    return {"selector": f"ifc:{entity.id()}", "stepId": entity.id(), "type": entity.is_a(),
            "globalId": getattr(entity, "GlobalId", None)}


def node(entity):
    return {"stepId": entity.id(), "type": entity.is_a(), "name": entity.Name}


def placement_chain(placement):
    seen = set()
    chain = []
    world = np.eye(4)
    while placement:
        if not placement.is_a("IfcLocalPlacement") or placement.id() in seen or len(seen) >= 64:
            raise ValueError("Unsupported, cyclic or excessively nested IfcLocalPlacement.")
        seen.add(placement.id())
        relative = placement.RelativePlacement
        if not relative or relative.is_a() not in {"IfcAxis2Placement2D", "IfcAxis2Placement3D"}:
            raise ValueError("Invalid placement axis.")
        matrix = ifcopenshell.util.placement.get_axis2placement(relative)
        if relative.is_a("IfcAxis2Placement3D"):
            # IFC projects RefDirection onto the local XY plane.
            z = matrix[:3, 2]
            x = matrix[:3, 0] - np.dot(matrix[:3, 0], z) * z
            length = np.linalg.norm(x)
            if not math.isfinite(length) or length <= 1e-12:
                raise ValueError("Invalid placement axes or coordinates.")
            matrix[:3, 0] = x / length
            matrix[:3, 1] = np.cross(z, matrix[:3, 0])
        if (not np.isfinite(matrix).all() or
                not np.allclose(matrix[:3, :3].T @ matrix[:3, :3], np.eye(3), rtol=0, atol=1e-9)):
            raise ValueError("Invalid placement axes or coordinates.")
        chain.append(placement.id())
        world = matrix @ world
        placement = placement.PlacementRelTo
    if not np.isfinite(world).all():
        raise ValueError("World placement exceeds numeric range.")
    return chain, world.tolist()


def closed_mesh_volume(vertices, faces):
    # Restrict volume to one consistently oriented, closed triangle shell.
    edges = defaultdict(list)
    for row, face in enumerate(faces.tolist()):
        if len(set(face)) != 3:
            return None
        for start, end in zip(face, face[1:] + face[:1]):
            edges[min(start, end), max(start, end)].append((start, end, row))
    adjacency = defaultdict(list)
    for uses in edges.values():
        if len(uses) != 2 or uses[0][:2] != uses[1][:2][::-1]:
            return None
        a, b = uses[0][2], uses[1][2]
        adjacency[a].append(b)
        adjacency[b].append(a)
    connected, pending = {0}, [0]
    while pending:
        for row in adjacency[pending.pop()]:
            if row not in connected:
                connected.add(row)
                pending.append(row)
    if len(connected) != len(faces):
        return None
    a, b, c = (vertices[faces[:, i]] - vertices[0] for i in range(3))
    value = abs(math.fsum(np.einsum("ij,ij->i", a, np.cross(b, c))) / 6)
    return value if math.isfinite(value) and value > 0 else None


def body_item_ids(items, seen=()):
    for item in items:
        if item.id() in seen or len(seen) >= 32:
            raise ValueError("Cyclic or excessively nested mapped Body representation.")
        if item.is_a("IfcMappedItem"):
            nested = item.MappingSource.MappedRepresentation.Items
            yield from body_item_ids(nested, (*seen, item.id()))
        else:
            yield item.id()


def geometry(product, settings):
    representation = product.Representation
    bodies = [rep for rep in representation.Representations if rep.RepresentationIdentifier == "Body"]
    if len(bodies) != 1 or not bodies[0].Items:
        raise ValueError("Expected one nonempty Body representation.")
    expected = set(body_item_ids(bodies[0].Items))
    shape = ifcopenshell.geom.create_shape(settings, product, bodies[0])
    vertices = np.asarray(shape.geometry.verts, dtype=float).reshape(-1, 3)
    faces = np.asarray(shape.geometry.faces, dtype=np.int64).reshape(-1, 3)
    if not len(vertices) or not np.isfinite(vertices).all() or not len(faces) or faces.min() < 0 or faces.max() >= len(vertices):
        raise ValueError("Body did not produce a finite triangle mesh.")
    missing = sorted(expected.difference(shape.geometry.item_ids))
    if missing:
        raise ValueError("Body did not tessellate all source items. Missing STEP IDs " + ", ".join(map(str, missing[:8])) + ".")
    values = {"bounds": {"min": vertices.min(axis=0).tolist(), "max": vertices.max(axis=0).tolist()}}
    volume = closed_mesh_volume(vertices, faces)
    if volume is not None:
        values["volume"] = volume
    return values


def source_value(value):
    if isinstance(value, ifcopenshell.entity_instance):
        return getattr(value, "wrappedValue", f"#{value.id()}")
    if isinstance(value, (str, bool, int, float)):
        return value
    if isinstance(value, tuple):
        return [source_value(item) for item in value]
    return None


def definition_fields(definition):
    for field in getattr(definition, "HasProperties", ()) or ():
        if field.is_a("IfcPropertySingleValue"):
            yield field, "property", source_value(field.NominalValue), field.Unit
        elif field.is_a("IfcPropertyEnumeratedValue"):
            yield field, "property", source_value(field.EnumerationValues), getattr(field.EnumerationReference, "Unit", None)
        elif field.is_a("IfcPropertyListValue"):
            yield field, "property", source_value(field.ListValues), field.Unit
    for field in getattr(definition, "Quantities", ()) or ():
        if field.is_a("IfcPhysicalSimpleQuantity"):
            yield field, "quantity", source_value(field[3]), field.Unit


def material_names(material, seen=()):
    if material.id() in seen or len(seen) >= 16:
        return
    if material.is_a("IfcMaterial"):
        yield material
        return
    for name in ("Materials", "MaterialLayers", "MaterialProfiles", "MaterialConstituents",
                 "ForLayerSet", "ForProfileSet", "Material"):
        value = getattr(material, name, None)
        if value:
            for member in value if isinstance(value, tuple) else (value,):
                yield from material_names(member, (*seen, material.id()))


def fields(entity, citation):
    def make_field(field, relation, kind, value, definition=None, unit=None):
        source = {**citation, "field": kind, "sourceStepId": field.id(), "sourceType": field.is_a(),
                  "name": field.Name, "relationshipStepId": relation.id()}
        if definition is not None:
            source.update(setStepId=definition.id(), setName=definition.Name)
        if unit is not None:
            source["unitStepId"] = unit.id()
        return {"kind": "text", "locator": source, "text": value if isinstance(value, str) else json_text(value)}

    relationships = tuple(getattr(entity, "IsDefinedBy", ()) or ()) + tuple(getattr(entity, "IsTypedBy", ()) or ())
    for relation in sorted(relationships, key=lambda item: item.id()):
        if relation.is_a("IfcRelDefinesByProperties"):
            value = relation.RelatingPropertyDefinition
            definitions = value if isinstance(value, tuple) else (value,)
        elif relation.is_a("IfcRelDefinesByType"):
            definitions = relation.RelatingType.HasPropertySets or ()
        else:
            continue
        for definition in definitions:
            for field, kind, value, unit in definition_fields(definition):
                if value is not None:
                    yield make_field(field, relation, kind, value, definition, unit)
    for relation in sorted(getattr(entity, "HasAssociations", ()) or (), key=lambda item: item.id()):
        if relation.is_a("IfcRelAssociatesMaterial"):
            for material in material_names(relation.RelatingMaterial):
                yield make_field(material, relation, "material", material.Name)


def extract(model):
    projects = sorted(model.by_type("IfcProject"), key=lambda item: item.id())
    units = project_units(projects)
    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("convert-back-units", True)
    settings.set("weld-vertices", True)
    entities = sorted([*projects, *model.by_type("IfcProduct")], key=lambda item: item.id())
    parents = defaultdict(set)
    for relation_type, parent_attr, child_attr in (
        ("IfcRelAggregates", "RelatingObject", "RelatedObjects"),
        ("IfcRelContainedInSpatialStructure", "RelatingStructure", "RelatedElements"),
    ):
        for relation in model.by_type(relation_type):
            parent = getattr(relation, parent_attr)
            if parent:
                for child in getattr(relation, child_attr) or ():
                    parents[child.id()].add(parent.id())

    def spatial_path(entity):
        result, seen = [], {entity.id()}
        current = entity.id()
        while parents[current]:
            choices = parents[current]
            if len(choices) != 1:
                raise ValueError("Multiple spatial parents.")
            current = next(iter(choices))
            if current in seen or len(seen) >= 128:
                raise ValueError("Cyclic or excessively nested spatial containment.")
            seen.add(current)
            parent = model.by_id(current)
            result.append(node(parent))
        return result[::-1]

    records, diagnostics, spatial = [], [], []
    counts = Counter(entity.is_a() for entity in entities)
    for entity in entities:
        citation = locator(entity)
        summary = node(entity)
        record = {"kind": "text", "locator": citation, "text": entity.Name or entity.is_a()}
        records.append(record)
        anchor = {"kind": "anchor", "locator": citation}
        records.append(anchor)
        try:
            summary["spatialPath"] = spatial_path(entity)
            if entity.is_a("IfcProject") or entity.is_a("IfcSpatialStructureElement") or (
                    model.schema != "IFC2X3" and entity.is_a("IfcSpatialElement")):
                spatial.append({**node(entity), "parent": next(iter(parents[entity.id()]), None)})
        except ValueError as error:
            diagnostics.append({"locator": citation, "message": str(error)})
        try:
            records.extend(fields(entity, citation))
        except (RuntimeError, AttributeError, TypeError, ValueError) as error:
            diagnostics.append({"locator": citation, "message": f"Property extraction failed ({type(error).__name__})."})
        if entity.is_a("IfcProduct"):
            rep = entity.Representation
            measurement = {"frame": "ifc-world", "units": units, "values": {}, "method": "body-tessellation"}
            record["geometry"] = measurement
            try:
                if entity.ObjectPlacement:
                    summary["placementStepIds"], summary["worldPlacement"] = placement_chain(entity.ObjectPlacement)
                if rep:
                    if not entity.ObjectPlacement:
                        raise ValueError("Body has no explicit object placement.")
                    if units["status"] in {"unsupported", "conflicting"}:
                        raise ValueError("Body geometry has unsupported or conflicting project units.")
                    measurement["values"] = geometry(entity, settings)
                else:
                    measurement["diagnostic"] = "Element has no Body representation."
            except (ValueError, RuntimeError, TypeError, AttributeError, OverflowError, RecursionError) as error:
                diagnostic = str(error) if type(error) is ValueError else "IfcOpenShell could not tessellate the Body."
                measurement["diagnostic"] = diagnostic
                diagnostics.append({"locator": citation, "message": diagnostic})
        anchor["text"] = json_text(summary)
    if units["status"] != "resolved":
        diagnostics.append({"locator": {"section": "IfcProject.UnitsInContext"},
                            "message": f"IFC project length units are {units['status']}."})
    return {"status": "partial" if diagnostics else "extracted", "records": records, "diagnostics": diagnostics,
            "bim": {"schema": model.schema, "units": units, "counts": dict(sorted(counts.items())), "spatial": spatial}}


def read():
    try:
        model = ifcopenshell.file.from_string(sys.stdin.buffer.read().decode("utf-8-sig"))
        if not model.header.file_schema.schema_identifiers:
            raise ValueError("Missing IFC schema")
    except (RuntimeError, ValueError, UnicodeError):
        return {"status": "failed", "records": [],
                "diagnostics": [{"message": "Invalid IFC physical file.", "locator": {"section": "IFC"}}]}
    return extract(model)


if __name__ == "__main__":
    print(json_text(read()))
