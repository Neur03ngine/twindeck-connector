"""Extract supported IFC identities and explicit relationships from source models.

Run in the same dual IfcOpenShell environment as convert_ifc.py. Output is a
trusted-ingestion artifact, never accepted from the browser by the query API.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import ifc_runtime

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", required=True)
    parser.add_argument("--model", action="append", nargs=2, metavar=("MODEL_ID", "IFC_PATH"), required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    versions = [ifc_runtime.version_for(ifc_runtime.file_schema(path)) for _, path in args.model]
    ifc_runtime.activate(versions[0])

import ifcopenshell
import ifcopenshell.geom
import ifcopenshell.util.element
import ifcopenshell.util.shape
import ifcopenshell.util.unit

ELEMENT_KINDS = {
    "IfcWall", "IfcDoor", "IfcWindow", "IfcSlab", "IfcCovering", "IfcOpeningElement", "IfcRoof",
    "IfcStair", "IfcStairFlight", "IfcRailing", "IfcPlate", "IfcFurniture", "IfcSanitaryTerminal",
    "IfcBuildingElementProxy", "IfcElectricAppliance", "IfcBoiler", "IfcElectricDistributionBoard", "IfcSpaceHeater",
}
KINDS = {"IfcProject", "IfcSite", "IfcBuilding", "IfcBuildingStorey", "IfcSpace"} | ELEMENT_KINDS
WALL_QUANTITIES = {"Height": "height", "Length": "length", "Width": "width",
    "GrossFootprintArea": "grossFootprintArea", "GrossFootPrintArea": "grossFootprintArea",
    "GrossVolume": "grossVolume", "GrossSideArea": "grossSideArea", "NetSideArea": "netSideArea", "NetVolume": "netVolume"}
SPACE_QUANTITIES = {"Height": "height", "GrossPerimeter": "grossPerimeter", "GrossFloorArea": "grossFloorArea",
    "NetFloorArea": "netFloorArea", "GrossCeilingArea": "grossCeilingArea", "GrossVolume": "grossVolume", "NetVolume": "netVolume"}


def unit_factor(unit, expected, seen=None):
    """Only verified SI and explicit conversion chains, including quantity overrides.

    Never treat absent units as SI. Area/volume prefixes must be exponentiated;
    calculate_unit_scale in 0.8.5 does not do that for prefixed area/volume units.
    """
    seen = set() if seen is None else seen
    if unit is None or unit.id() in seen or getattr(unit, "UnitType", None) != expected:
        return None
    seen.add(unit.id())
    if unit.is_a("IfcSIUnit"):
        name, power = {"LENGTHUNIT": ("METRE", 1), "AREAUNIT": ("SQUARE_METRE", 2), "VOLUMEUNIT": ("CUBIC_METRE", 3)}[expected]
        if unit.Name != name:
            return None
        return ifcopenshell.util.unit.get_prefix_multiplier(unit.Prefix) ** power
    if unit.is_a("IfcConversionBasedUnit") and not unit.is_a("IfcConversionBasedUnitWithOffset"):
        base = unit_factor(unit.ConversionFactor.UnitComponent, expected, seen)
        value = unit.ConversionFactor.ValueComponent.wrappedValue
        if base is not None and isinstance(value, (int, float)) and math.isfinite(value) and value > 0:
            return base * value
    return None


def quantities_for(model, entity):
    fields = WALL_QUANTITIES if entity.is_a() == "IfcWall" else SPACE_QUANTITIES if entity.is_a() == "IfcSpace" else {}
    qset = "Qto_WallBaseQuantities" if entity.is_a() == "IfcWall" else "Qto_SpaceBaseQuantities"
    projects = model.by_type("IfcProject")
    assignments = [p.UnitsInContext for p in projects if p.UnitsInContext]
    units = assignments[0].Units if len(assignments) == 1 else []
    result = {}
    for rel in getattr(entity, "IsDefinedBy", ()):
        definition = getattr(rel, "RelatingPropertyDefinition", None)
        if not definition or not definition.is_a("IfcElementQuantity") or definition.Name != qset:
            continue
        for quantity in definition.Quantities:
            key = fields.get(quantity.Name)
            if not key:
                continue
            expected, normalized, value_key = ("VOLUMEUNIT", "m³", "VolumeValue") if quantity.is_a("IfcQuantityVolume") else (
                ("AREAUNIT", "m²", "AreaValue") if quantity.is_a("IfcQuantityArea") else ("LENGTHUNIT", "m", "LengthValue"))
            if not quantity.is_a({"VOLUMEUNIT": "IfcQuantityVolume", "AREAUNIT": "IfcQuantityArea", "LENGTHUNIT": "IfcQuantityLength"}[expected]):
                continue
            # A mismatched quantity class cannot silently turn an area into a length.
            key_type = "VOLUMEUNIT" if key.endswith("Volume") else "AREAUNIT" if key.endswith("Area") else "LENGTHUNIT"
            if expected != key_type:
                continue
            value = getattr(quantity, value_key, None)
            candidates = [unit for unit in units if getattr(unit, "UnitType", None) == expected]
            unit = quantity.Unit or (candidates[0] if len(candidates) == 1 else None)
            factor = unit_factor(unit, expected)
            valid = isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0
            source_name = None if unit is None else ":".join(filter(None, [getattr(unit, "Prefix", None), getattr(unit, "Name", None)]))
            record = {"value": value * factor if valid and factor is not None else None,
                "unit": normalized if valid and factor is not None else None, "sourceValue": value if valid else None,
                "sourceUnit": source_name, "sourcePath": f"{qset}.{quantity.Name}", "factor": factor}
            if key in result:
                raise ValueError(f"Ambiguous quantity {entity.GlobalId}: {key}")
            result[key] = record
    return result


def extract_graph(model, model_id, revision, rendered=None):
    entities = {}
    geometry_settings = ifcopenshell.geom.settings()
    geometry_settings.set("use-world-coords", True)
    for entity in model.by_type("IfcRoot"):
        ifc_class = entity.is_a()
        if entity.is_a("IfcDoor"):
            ifc_class = "IfcDoor"
        elif entity.is_a("IfcWindow"):
            ifc_class = "IfcWindow"
        if ifc_class not in KINDS:
            continue
        if not entity.GlobalId or entity.GlobalId in entities:
            raise ValueError("Missing or duplicate supported IFC GUID")
        props = ifcopenshell.util.element.get_psets(entity).get("Pset_WallCommon", {})
        quantities = quantities_for(model, entity)
        floor_area = None
        if ifc_class == "IfcSpace" and not quantities.get("netFloorArea", {}).get("value"):
            floor_area = space_floor_area(model, entity, geometry_settings)
        entities[entity.GlobalId] = {"guid": entity.GlobalId, "ifcClass": ifc_class,
            "name": entity.Name, "longName": getattr(entity, "LongName", None),
            "rendered": entity.GlobalId in (rendered or set()), "quantities": quantities,
            **({"geometryFloorAreaM2": floor_area} if floor_area is not None else {}),
            "properties": {"isExternal": props.get("IsExternal"), "loadBearing": props.get("LoadBearing"), "fireRating": props.get("FireRating")},
            "materials": [], "classifications": []}
    relations = []
    for kind in ("IfcRelAggregates", "IfcRelContainedInSpatialStructure", "IfcRelSpaceBoundary",
                 "IfcRelVoidsElement", "IfcRelFillsElement"):
        for rel in model.by_type(kind):
            if kind == "IfcRelSpaceBoundary":
                element, space = rel.RelatedBuildingElement, rel.RelatingSpace
                if not element or not space or space.is_a() != "IfcSpace":
                    continue
                if entities.get(element.GlobalId, {}).get("ifcClass") not in ELEMENT_KINDS:
                    continue
                pairs = [(element, space)]
            elif kind == "IfcRelVoidsElement":
                pairs = [(rel.RelatingBuildingElement, rel.RelatedOpeningElement)]
            elif kind == "IfcRelFillsElement":
                pairs = [(rel.RelatedBuildingElement, rel.RelatingOpeningElement)]
            else:
                parent = rel.RelatingObject if kind == "IfcRelAggregates" else rel.RelatingStructure
                children = rel.RelatedObjects if kind == "IfcRelAggregates" else rel.RelatedElements
                pairs = [(parent, child) for child in children]
            for parent, child in pairs:
                if parent and child and parent.GlobalId in entities and child.GlobalId in entities:
                    if not rel.GlobalId:
                        raise ValueError("Missing IFC relationship GUID")
                    relations.append({"id": rel.GlobalId, "type": kind, "from": parent.GlobalId, "to": child.GlobalId,
                        "physicalOrVirtualBoundary": getattr(rel, "PhysicalOrVirtualBoundary", None),
                        "internalOrExternalBoundary": getattr(rel, "InternalOrExternalBoundary", None)})
    for rel in model.by_type("IfcRelAssociatesClassification"):
        classification = rel.RelatingClassification
        system = getattr(classification, "ReferencedSource", None)
        record = {"system": getattr(system, "Name", None) or (classification.Name if classification.is_a("IfcClassification") else None),
            "edition": getattr(system, "Edition", None), "code": getattr(classification, "Identification", None) or getattr(classification, "ItemReference", None),
            "name": getattr(classification, "Name", None), "sourceRecordId": rel.GlobalId}
        for entity in rel.RelatedObjects:
            if entity.GlobalId in entities:
                entities[entity.GlobalId]["classifications"].append(record)
    for rel in model.by_type("IfcRelAssociatesMaterial"):
        for entity in rel.RelatedObjects:
            if entity.GlobalId in entities:
                direct = [r for r in getattr(entity, "HasAssociations", ()) if r.is_a("IfcRelAssociatesMaterial")]
                if len(direct) != 1:
                    raise ValueError(f"Ambiguous material source {entity.GlobalId}")
                for material in ifcopenshell.util.element.get_materials(entity, should_inherit=False):
                    if material.Name:
                        entities[entity.GlobalId]["materials"].append({"name": material.Name, "sourceRecordId": rel.GlobalId})
    return {"modelId": model_id, "revision": revision,
        "capabilities": {"doorSpaceBoundaries": True, "doorInventory": True, "windowSpaceBoundaries": True, "windowInventory": True, "expandedElementInventory": True},
        "entities": list(entities.values()), "relations": relations}


def space_floor_area(model, space, settings):
    """Measure the lowest horizontal surface of a tessellated space in SI units."""
    projects = model.by_type("IfcProject")
    assignment = projects[0].UnitsInContext if len(projects) == 1 else None
    units = [unit for unit in assignment.Units if getattr(unit, "UnitType", None) == "LENGTHUNIT"] if assignment else []
    if len(units) != 1 or not unit_factor(units[0], "LENGTHUNIT") or not space.Representation:
        return None
    try:
        # Keep the shape alive while reading its geometry. IfcOpenShell emits metres.
        shape = ifcopenshell.geom.create_shape(settings, space)
        vertices = ifcopenshell.util.shape.get_vertices(shape.geometry)
        faces = ifcopenshell.util.shape.get_faces(shape.geometry)
        if not len(vertices) or not len(faces):
            return None
        low, high = min(vertices[:, 2]), max(vertices[:, 2])
        if not math.isfinite(low) or not math.isfinite(high) or high - low <= 1e-6:
            return None
        tolerance = max(1e-6, (high - low) * 1e-6)
        triangles = set()
        area = 0.0
        for indices in faces:
            a, b, c = (tuple(vertices[index]) for index in indices)
            if any(abs(point[2] - low) > tolerance for point in (a, b, c)):
                continue
            key = tuple(sorted((a, b, c)))
            if key not in triangles:
                triangles.add(key)
                area += abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2
        return area if math.isfinite(area) and area > 0 else None
    except RuntimeError:
        return None


if __name__ == "__main__":
    # One process per native library. Preserve the requested model order even
    # when multiple IFC revisions in a single bundle require different wheels.
    models = [None] * len(args.model)
    other = []
    for index, (model_id, filename) in enumerate(args.model):
        if versions[index] != ifcopenshell.version:
            other.append(index)
            continue
        source = Path(filename).read_bytes()
        schema = ifc_runtime.detect_schema(source)
        if ifc_runtime.version_for(schema) != ifcopenshell.version:
            raise ValueError("IFC schema changed during graph extraction")
        # Parse exactly the bytes that were hashed; never hash and parse two different revisions.
        model = ifcopenshell.file.from_string(source.decode("utf-8-sig"))
        if model.schema_identifier.upper() != schema:
            raise ValueError("IFC schema does not match the STEP header")
        models[index] = extract_graph(model, model_id, hashlib.sha256(source).hexdigest())
    if other:
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "batch.json"
            command = [sys.executable, __file__, "--home", args.home, "--output", str(output)]
            for index in other:
                command.extend(["--model", *args.model[index]])
            subprocess.run(command, check=True)
            batch = json.loads(output.read_text(encoding="utf-8"))
            for index, model in zip(other, batch["models"], strict=True):
                models[index] = model
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"schemaVersion": 1, "homeId": args.home, "models": models}, ensure_ascii=False), encoding="utf-8")
