"""TwinDeck IFC ingestion. Native IfcOpenShell is the sole IFC parser."""
from __future__ import annotations
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import struct
import tempfile
import time
import itertools
import subprocess
import sys
import ifc_runtime

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--output", type=Path, default=Path("output/models/home"))
    parser.add_argument("--threads", type=int)
    parser.add_argument("--allow-metadata-only", action="store_true",
                        help="Allow unrepresented products when preparing an IFC knowledge graph")
    args = parser.parse_args()
    try:
        ifc_runtime.activate(ifc_runtime.version_for(ifc_runtime.file_schema(args.source)))
    except Exception as error:
        parser.exit(1, f"IFC runtime selection failed: {error}\n")

import numpy as np
import ifcopenshell
import ifcopenshell.geom
import ifcopenshell.util.element
import ifcopenshell.util.shape
import ifcopenshell.util.unit
from ifc_textures import add_surface_appearance
from extract_knowledge_graph import extract_graph, quantities_for

PIPELINE_VERSION = "twindeck-glb-12"

def digest(path):
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def cache_key(source_hash, version=PIPELINE_VERSION):
    return hashlib.sha256(f"{source_hash}:{version}:{ifcopenshell.version}".encode()).hexdigest()[:24]

def read_glb(path):
    data = Path(path).read_bytes()
    magic, version, length = struct.unpack_from("<III", data)
    if magic != 0x46546C67 or version != 2 or length != len(data):
        raise ValueError("Invalid GLB header")
    size, kind = struct.unpack_from("<II", data, 12)
    if kind != 0x4E4F534A:
        raise ValueError("Missing GLB JSON")
    return json.loads(data[20:20+size]), data[20+size:]

def write_glb(path, document, binary_chunks):
    payload = json.dumps(document, separators=(",", ":")).encode()
    payload += b" " * ((-len(payload)) % 4)
    Path(path).write_bytes(struct.pack("<III", 0x46546C67, 2, 20+len(payload)+len(binary_chunks)) + struct.pack("<II", len(payload), 0x4E4F534A) + payload + binary_chunks)

def quantity_units_for(entity, project_units):
    """Pair inherited and occurrence-level values with their own declared unit. Keep source numbers unchanged."""
    def definitions(item):
        if item.is_a("IfcTypeObject"):
            return item.HasPropertySets or ()
        return (relation.RelatingPropertyDefinition for relation in getattr(item, "IsDefinedBy", ())
                if relation.is_a("IfcRelDefinesByProperties"))

    # The verbose IfcOpenShell property helper raises on complex quantities,
    # which have no scalar unit. Retain occurrence precedence by field.
    element_type = ifcopenshell.util.element.get_type(entity)
    quantity_sets = {}
    for item in (element_type, entity) if element_type and element_type != entity else (entity,):
        for definition in definitions(item):
            if definition and definition.is_a("IfcElementQuantity"):
                fields = quantity_sets.setdefault(definition.Name, {})
                fields.update((quantity.Name, quantity) for quantity in definition.Quantities or ())

    result = {}
    dimensional_units = {"IfcQuantityLength": "LENGTHUNIT", "IfcQuantityArea": "AREAUNIT", "IfcQuantityVolume": "VOLUMEUNIT"}
    for name, fields in quantity_sets.items():
        units = {}
        for field, quantity in fields.items():
            expected = dimensional_units.get(quantity.is_a())
            if not expected:
                continue
            unit = quantity.Unit or project_units.get(expected)
            if getattr(unit, "UnitType", None) != expected or not getattr(unit, "Name", None):
                continue
            if unit.is_a("IfcSIUnit"):
                expected_name = {"LENGTHUNIT": "METRE", "AREAUNIT": "SQUARE_METRE", "VOLUMEUNIT": "CUBIC_METRE"}[expected]
                if unit.Name != expected_name:
                    continue
                symbol = ifcopenshell.util.unit.get_unit_symbol(unit).replace("2", "²").replace("3", "³")
            elif unit.is_a("IfcConversionBasedUnit"):
                symbol = unit.Name
            else:
                continue
            units[field] = symbol
        if units:
            result[name] = units
    return result

def metadata_for(model):
    entities = {}
    projects = model.by_type("IfcProject")
    assignment = projects[0].UnitsInContext if len(projects) == 1 else None
    project_units = {}
    for unit in assignment.Units if assignment else ():
        dimension = getattr(unit, "UnitType", None)
        project_units[dimension] = None if dimension in project_units else unit
    for entity in model.by_type("IfcRoot"):
        guid = entity.GlobalId
        if not guid:
            continue
        if guid in entities:
            raise ValueError(f"Duplicate IFC GlobalId: {guid}")
        materials = []
        if entity.is_a("IfcProduct"):
            materials = [m.Name for m in ifcopenshell.util.element.get_materials(entity) if m.Name]
        entities[guid] = {
            "guid": guid, "expressId": entity.id(), "ifcClass": entity.is_a(),
            "name": getattr(entity, "Name", None) or entity.is_a(),
            "objectType": getattr(entity, "ObjectType", None),
            "longName": getattr(entity, "LongName", None), "parentGuid": None,
            "storeyGuid": None, "spaceGuid": None, "elementGuids": [],
            "materials": materials,
            "properties": ifcopenshell.util.element.get_psets(entity) if entity.is_a("IfcObjectDefinition") else {},
        }
        if entities[guid]["properties"]:
            quantity_units = quantity_units_for(entity, project_units)
            if quantity_units:
                entities[guid]["quantityUnits"] = quantity_units
    def connect(parent, child):
        if parent.GlobalId in entities and child.GlobalId in entities:
            entities[child.GlobalId]["parentGuid"] = parent.GlobalId
            entities[parent.GlobalId]["elementGuids"].append(child.GlobalId)
    for rel in model.by_type("IfcRelAggregates"):
        for child in rel.RelatedObjects:
            connect(rel.RelatingObject, child)
    for rel in model.by_type("IfcRelContainedInSpatialStructure"):
        for child in rel.RelatedElements:
            connect(rel.RelatingStructure, child)
    for rel in model.by_type("IfcRelVoidsElement"):
        wall, opening = rel.RelatingBuildingElement, rel.RelatedOpeningElement
        if wall and opening and wall.is_a("IfcWall") and opening.GlobalId in entities:
            entities[opening.GlobalId]["voidsWallGuid"] = wall.GlobalId
            connect(wall, opening)
    for rel in model.by_type("IfcRelFillsElement"):
        opening, filling = rel.RelatingOpeningElement, rel.RelatedBuildingElement
        if opening and filling and filling.GlobalId in entities:
            entities[filling.GlobalId]["fillsOpeningGuid"] = opening.GlobalId
    # Boundary membership is useful even when elements are contained by a storey.
    for rel in model.by_type("IfcRelSpaceBoundary"):
        space, element = rel.RelatingSpace, rel.RelatedBuildingElement
        if space and element and space.GlobalId in entities and element.GlobalId in entities:
            entities[space.GlobalId]["elementGuids"].append(element.GlobalId)
    for item in entities.values():
        item["elementGuids"] = sorted(set(item["elementGuids"]))
        parent = item
        seen = set()
        while parent and parent["guid"] not in seen:
            seen.add(parent["guid"])
            if parent["ifcClass"] == "IfcBuildingStorey":
                item["storeyGuid"] = parent["guid"]
            if parent["ifcClass"] == "IfcSpace" and parent is not item:
                item["spaceGuid"] = parent["guid"]
            parent = entities.get(parent["parentGuid"])
        if item["ifcClass"] == "IfcSpace":
            storey = entities.get(item["storeyGuid"], {})
            item["storeyName"] = storey.get("longName") or storey.get("name")
            quantities = quantities_for(model, model.by_guid(item["guid"]))
            area = next((q["value"] for key in ("netFloorArea", "grossFloorArea")
                         if (q := quantities.get(key)) and q.get("unit") == "m²" and q.get("value") is not None), None)
            item["floorAreaM2"] = area
            item["floorAreaSource"] = "ifc_quantity" if area is not None else None
    return entities

def valid_cache(folder, key, schema=None):
    try:
        manifest = json.loads((folder / "manifest.json").read_text())
        if schema and (manifest.get("ifcSchema") != schema or manifest.get("ifcOpenShellVersion") != ifc_runtime.version_for(schema)):
            return False
        return manifest["cacheKey"] == key and all(digest(folder / manifest[field]) == manifest[field+"Sha256"] for field in ("glb", "metadata"))
    except (OSError, ValueError, KeyError):
        return False

def metadata_scene(model, entities):
    """Keep IFC identities in a glTF scene without inventing renderable shapes."""
    products = model.by_type("IfcProduct")
    if (len(model.by_type("IfcProject")) != 1 or not products or model.by_type("IfcShapeRepresentation")
            or any(p.Representation is not None or not p.GlobalId for p in products)):
        raise ValueError("IFC contains no supported renderable geometry")
    nodes = [{"name": p.GlobalId, "extras": {key: entities[p.GlobalId][key] for key in ("guid", "ifcClass", "name")}}
             for p in products]
    return {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": list(range(len(nodes)))}],
            "nodes": nodes, "extras": {"metadataOnly": True}}


def convert(source, output, threads=None, *, allow_metadata_only=False):
    source, output = Path(source), Path(output)
    schema = ifc_runtime.file_schema(source)
    version = ifc_runtime.version_for(schema)
    source_hash = digest(source)
    if ifcopenshell.version != version:
        # Library callers can process different schemas in a single session.
        if __name__ == "__main__":
            raise RuntimeError("IFC schema changed during runtime selection")
        command = [sys.executable, __file__, str(source), "--output", str(output)]
        if allow_metadata_only:
            command.append("--allow-metadata-only")
        if threads is not None:
            command.extend(["--threads", str(threads)])
        subprocess.run(command, check=True)
        manifest = json.loads((output / "manifest.json").read_text())
        if manifest["sourceSha256"] != source_hash or manifest["ifcOpenShellVersion"] != version:
            raise ValueError("Unexpected IFC conversion result")
        return manifest
    key = cache_key(source_hash)
    output.mkdir(parents=True, exist_ok=True)
    if valid_cache(output, key, schema):
        manifest = json.loads((output / "manifest.json").read_text())
        if manifest.get("metadataOnly") and not allow_metadata_only:
            raise ValueError("IFC contains no supported renderable geometry")
        print(f"Cache hit: {key}")
        return manifest
    started = time.perf_counter()
    model = ifcopenshell.open(str(source))
    if model.schema_identifier.upper() != schema:
        raise ValueError("IFC schema does not match the STEP header")
    entities = metadata_for(model)
    warnings = []
    with tempfile.TemporaryDirectory(prefix="convert-", dir=output) as temp:
        glb = Path(temp) / "house.glb"
        settings = ifcopenshell.geom.settings()
        settings.set("use-world-coords", True)
        settings.set("apply-default-materials", True)
        legacy = version == ifc_runtime.FALLBACK
        serializer_settings = ifcopenshell.geom.serializer_settings() if legacy else settings
        serializer_settings.set("use-element-guids", True)
        serializer_settings.set("y-up", True)
        serializer = (ifcopenshell.geom.serializers.gltf(str(glb), settings, serializer_settings)
                      if legacy else ifcopenshell.geom.serializers.gltf(str(glb), settings))
        if not serializer.ready():
            raise RuntimeError("IfcOpenShell GLB serializer is not ready")
        serializer.setFile(model)
        serializer.writeHeader()
        iterator = ifcopenshell.geom.iterator(settings, model, max(1, threads or min(os.cpu_count() or 1, 8)), exclude=model.by_type("IfcOpeningElement"))
        count = 0
        rendered = set()
        if iterator.initialize():
            while True:
                shape = iterator.get()
                if shape.guid not in entities:
                    raise ValueError(f"Geometry has unknown GUID {shape.guid}")
                if entities[shape.guid]["ifcClass"] == "IfcSpace":
                    try:
                        area = ifcopenshell.util.shape.get_footprint_area(shape.geometry, axis="Z")
                        if math.isfinite(area) and area > 0:
                            entities[shape.guid].update(floorAreaM2=area, floorAreaSource="geometry")
                    except Exception:
                        # An absent or unsupported footprint retains a verified IFC quantity,
                        # or unknown. Never substitute an axis-aligned bounding rectangle.
                        pass
                serializer.write(shape)
                rendered.add(shape.guid)
                count += 1
                if not iterator.next():
                    break
        serializer.finalize()
        del serializer
        if count:
            document, binary = read_glb(glb)
            binary = add_surface_appearance(model, document, binary)
        elif allow_metadata_only:
            document, binary = metadata_scene(model, entities), b""
            warnings.append("IFC products have no shape representations. Only model data is available.")
        else:
            raise ValueError("IFC contains no supported renderable geometry")
        mapped = set()
        for node in document.get("nodes", []):
            if "mesh" not in node:
                continue
            guid = node.get("name", "")
            if guid not in entities:
                raise ValueError(f"Serializer mesh node has no recognized GUID: {guid!r}")
            item = entities[guid]
            node["extras"] = {k: item[k] for k in ("guid", "ifcClass", "name", "objectType")}
            mapped.add(guid)
        if mapped != rendered:
            raise ValueError("GLB node identity does not match iterator output")
        # Exclude relationships/property definitions from frontend metadata.
        products = {e.GlobalId for e in model.by_type("IfcProduct")} | {e.GlobalId for e in model.by_type("IfcProject")}
        entities = {k: v for k, v in entities.items() if k in products}
        for guid, item in entities.items():
            item["rendered"] = guid in rendered
            entity = model.by_guid(guid)
            if getattr(entity, "Representation", None) and guid not in rendered and not entity.is_a("IfcOpeningElement"):
                warnings.append(f"No supported geometry for {item['ifcClass']} {guid}")
        # Read serializer-produced accessor bounds in glTF coordinates, including
        # its Y-up transform. No independent geometry/IFC parsing is introduced.
        def visit(index, parent):
            node = document["nodes"][index]
            matrix = np.array(node.get("matrix", np.eye(4).flatten(order="F")), dtype=float).reshape((4, 4), order="F")
            if "translation" in node:
                matrix[:3, 3] = node["translation"]
            if "rotation" in node or "scale" in node:
                raise ValueError("Unexpected serializer TRS; update the coordinate adapter")
            world = parent @ matrix
            guid = node.get("extras", {}).get("guid")
            if guid and "mesh" in node:
                points = []
                for primitive in document["meshes"][node["mesh"]]["primitives"]:
                    accessor = document["accessors"][primitive["attributes"]["POSITION"]]
                    for xyz in itertools.product(*zip(accessor["min"], accessor["max"])):
                        points.append((world @ np.array([*xyz, 1]))[:3])
                if points:
                    low, high = np.min(points, axis=0), np.max(points, axis=0)
                    entities[guid]["bounds"] = {"min": low.tolist(), "max": high.tolist()}
                    entities[guid]["center"] = ((low+high)/2).tolist()
                    entities[guid]["cameraTarget"] = ((low+high)/2).tolist()
            for child in node.get("children", []):
                visit(child, world)
        for index in document["scenes"][document.get("scene", 0)]["nodes"]:
            visit(index, np.eye(4))
        for item in entities.values():
            if item["ifcClass"] == "IfcSpace" and "bounds" not in item:
                related = [entities[g]["bounds"] for g in item["elementGuids"] if g in entities and "bounds" in entities[g]]
                if related:
                    low = np.min([b["min"] for b in related], axis=0)
                    high = np.max([b["max"] for b in related], axis=0)
                    item.update(bounds={"min":low.tolist(),"max":high.tolist()}, center=((low+high)/2).tolist(), cameraTarget=((low+high)/2).tolist())
        write_glb(glb, document, binary)
        glb_name, meta_name = f"{key}.{digest(glb)[:12]}.glb", f"{key}.metadata.json"
        metadata = {"schemaVersion": 1, "cacheKey": key, "sourceSha256": source_hash,
                    "pipelineVersion": PIPELINE_VERSION, "ifcOpenShellVersion": ifcopenshell.version,
                    "ifcSchema": schema, "coordinateSystem": "glTF Y-up metres", "entities": entities,
                    "spaceGuids": [k for k, v in entities.items() if v["ifcClass"] == "IfcSpace"],
                    "warnings": warnings,
                    "knowledgeGraph": extract_graph(model, source_hash, source_hash, rendered)}
        if not count:
            metadata["metadataOnly"] = True
        meta_path = Path(temp) / meta_name
        meta_path.write_text(json.dumps(metadata, default=str, separators=(",", ":")), encoding="utf-8")
        meta_name = f"{key}.{digest(meta_path)[:12]}.metadata.json"
        manifest = {"schemaVersion": 1, "cacheKey": key, "sourceSha256": source_hash,
                    "pipelineVersion": PIPELINE_VERSION, "ifcOpenShellVersion": ifcopenshell.version,
                    "glb": glb_name, "metadata": meta_name, "glbSha256": digest(glb), "metadataSha256": digest(meta_path),
                    "ifcSchema": schema, "geometryCount": count, "conversionSeconds": round(time.perf_counter()-started, 2)}
        if not count:
            manifest["metadataOnly"] = True
        if digest(source) != source_hash:
            raise RuntimeError("Source IFC changed during conversion; rerun the import")
        # Manifest last: a failed conversion leaves the previous pair usable.
        os.replace(glb, output / glb_name)
        os.replace(meta_path, output / meta_name)
        manifest_path = Path(temp) / "manifest.json"
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        os.replace(manifest_path, output / "manifest.json")
    print(json.dumps(manifest, indent=2))
    return manifest

if __name__ == "__main__":
    try:
        convert(args.source, args.output, args.threads, allow_metadata_only=args.allow_metadata_only)
    except Exception as error:
        parser.exit(1, f"IFC conversion failed: {error}\n")
