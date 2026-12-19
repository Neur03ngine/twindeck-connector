"""Validate an IFC and write supported project edits to a new file."""
import argparse
import json
import math
import re
from pathlib import Path
import ifc_runtime

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    parser.add_argument("--edit", type=Path)
    arguments = parser.parse_args()
    ifc_runtime.activate(ifc_runtime.version_for(ifc_runtime.file_schema(arguments.source)))

import ifcopenshell
import ifcopenshell.api.context
import ifcopenshell.api.feature
import ifcopenshell.api.geometry
import ifcopenshell.api.root
import ifcopenshell.api.spatial
import ifcopenshell.geom
import ifcopenshell.util.element
import ifcopenshell.util.placement
import ifcopenshell.util.representation
import ifcopenshell.util.shape
import ifcopenshell.util.unit
import numpy as np


GUID = re.compile(r"[0-3][0-9A-Za-z_$]{21}")


class WallEditError(ValueError):
    """A fixed diagnostic that can be shown without exposing IFC data."""


def validate(model):
    if model.schema_identifier.upper() not in ifc_runtime.PRIMARY_SCHEMAS | ifc_runtime.FALLBACK_SCHEMAS or len(model.by_type("IfcProject")) != 1:
        raise ValueError("Unsupported IFC schema or missing project")
    guids = set()
    for item in model.by_type("IfcRoot"):
        guid = item.GlobalId
        if not guid or not GUID.fullmatch(guid) or guid in guids:
            raise ValueError("Invalid or repeated IFC GlobalId")
        guids.add(guid)


def require_entity(model, guid, ifc_class, error):
    if isinstance(guid, str) and GUID.fullmatch(guid):
        try:
            entity = model.by_guid(guid)
        except RuntimeError:
            entity = None
        if entity and entity.is_a(ifc_class):
            return entity
    raise WallEditError(error)


def label(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 255 or re.search(r"[\x00-\x1f\x7f]", value):
        raise ValueError("Invalid IFC name")
    return value.strip()


def dimension(value, minimum, maximum):
    if type(value) not in (int, float) or not minimum <= value <= maximum:
        raise WallEditError("wall-dimensions")
    return float(value)


def plan_point(value):
    if not isinstance(value, dict):
        raise WallEditError("wall-dimensions")
    return tuple(dimension(value.get(axis), -100000000, 100000000) for axis in ("x", "y"))


def storey_elevation(model, storey):
    placement = storey.ObjectPlacement
    if placement and not placement.is_a("IfcLocalPlacement"):
        raise WallEditError("wall-storey")
    try:
        elevation = float(ifcopenshell.util.placement.get_storey_elevation(storey))
        elevation *= ifcopenshell.util.unit.calculate_unit_scale(model)
    except (TypeError, ValueError, AttributeError, RuntimeError) as error:
        raise WallEditError("wall-storey") from error
    if not math.isfinite(elevation):
        raise WallEditError("wall-storey")
    return elevation


def body_context(model):
    context = ifcopenshell.util.representation.get_context(model, "Model", "Body", "MODEL_VIEW")
    if context is None:
        parent = ifcopenshell.util.representation.get_context(model, "Model")
        if parent is None:
            parent = ifcopenshell.api.context.add_context(model, context_type="Model")
        context = ifcopenshell.api.context.add_context(model, context_type="Model", context_identifier="Body",
                                                       target_view="MODEL_VIEW", parent=parent)
    return context


def add_wall(model, edit):
    name = label(edit.get("name"))
    storey = require_entity(model, edit.get("storeyGuid"), "IfcBuildingStorey", "wall-storey")
    start, end = plan_point(edit.get("start")), plan_point(edit.get("end"))
    length = dimension(math.dist(start, end), 0.1, 100)
    height = dimension(edit.get("height"), 0.2, 20)
    thickness = dimension(edit.get("thickness"), 0.025, 2)
    elevation = storey_elevation(model, storey)
    wall = ifcopenshell.api.root.create_entity(model, ifc_class="IfcWall", name=name)
    ifcopenshell.api.spatial.assign_container(model, products=[wall], relating_structure=storey)
    # The IFC tool extrudes to the left of the segment. Centre the solid on the line the user drew.
    shift_x = (end[1] - start[1]) / length * thickness / 2
    shift_y = (start[0] - end[0]) / length * thickness / 2
    body = ifcopenshell.api.geometry.create_2pt_wall(model, element=wall, context=body_context(model),
        p1=(start[0] + shift_x, start[1] + shift_y), p2=(end[0] + shift_x, end[1] + shift_y),
        elevation=elevation, height=height, thickness=thickness)
    ifcopenshell.api.geometry.assign_representation(model, product=wall, representation=body)
    return wall.GlobalId, storey.GlobalId


def remove_wall(model, edit):
    wall = require_entity(model, edit.get("guid"), "IfcWall", "wall-target")
    if type(edit.get("removeFillings")) is not bool:
        raise ValueError("Invalid IFC removal options")
    openings = [rel.RelatedOpeningElement for rel in wall.HasOpenings]
    fillings = {rel.RelatedBuildingElement for opening in openings for rel in (getattr(opening, "HasFillings", ()) or ())}
    if any(not (item.is_a("IfcDoor") or item.is_a("IfcWindow")) for item in fillings):
        raise WallEditError("wall-dependants")
    if fillings and not edit["removeFillings"]:
        raise WallEditError("wall-fillings")
    removed = [wall, *openings, *fillings]
    if any(getattr(item, "IsDecomposedBy", ()) or getattr(item, "IsNestedBy", ()) for item in removed):
        raise WallEditError("wall-dependants")
    allowed = {item.GlobalId for item in removed}
    remaining = product_guids(model) - allowed
    for item in fillings:
        ifcopenshell.api.root.remove_product(model, product=item)
    ifcopenshell.api.root.remove_product(model, product=wall)
    return remaining


def wall_geometry(wall, without_openings=False):
    settings = ifcopenshell.geom.settings()
    settings.set("disable-opening-subtractions", without_openings)
    try:
        return ifcopenshell.geom.create_shape(settings, wall)
    except (RuntimeError, ValueError) as error:
        raise WallEditError("feature-geometry") from error


def wall_frame(wall):
    shape = wall_geometry(wall, without_openings=True)
    frame = ifcopenshell.util.shape.get_shape_matrix(shape)
    vertices = ifcopenshell.util.shape.get_vertices(shape.geometry)
    if not len(vertices) or not np.isfinite(vertices).all() or not np.isfinite(frame).all() or not np.allclose(frame[:3, 2], (0, 0, 1)):
        raise WallEditError("feature-geometry")
    span = np.ptp(vertices, axis=0)
    if span[1] > span[0]:
        rotation = np.array(((0., -1., 0., 0.), (1., 0., 0., 0.), (0., 0., 1., 0.), (0., 0., 0., 1.)))
        frame = frame @ rotation
        vertices = vertices @ rotation[:3, :3]
    return frame, vertices.min(axis=0), vertices.max(axis=0)


def wall_volume(wall):
    shape = wall_geometry(wall)
    return ifcopenshell.util.shape.get_volume(shape.geometry)


def assign_prism(model, element, context, frame, origin, width, height, depth):
    representation = ifcopenshell.api.geometry.add_wall_representation(model, context=context, length=width,
                                                                        height=height, thickness=depth)
    ifcopenshell.api.geometry.assign_representation(model, product=element, representation=representation)
    matrix = frame.copy()
    matrix[:3, 3] = (frame @ np.array((*origin, 1.)))[:3]
    ifcopenshell.api.geometry.edit_object_placement(model, product=element, matrix=matrix)


def add_feature(model, edit):
    wall = require_entity(model, edit.get("guid"), "IfcWall", "wall-target")
    feature = edit.get("feature")
    if feature not in ("opening", "door", "window") or not wall.ObjectPlacement or not wall.ObjectPlacement.is_a("IfcLocalPlacement"):
        raise WallEditError("feature-geometry")
    height = dimension(edit.get("height"), 0.1, 10)
    sill = dimension(edit.get("sill"), 0, 10)
    name = label(edit.get("name"))
    points = [plan_point(edit.get(key)) for key in ("start", "end")]
    frame, low, high = wall_frame(wall)
    inverse = np.linalg.inv(frame)
    local = [inverse @ np.array((x, y, frame[2, 3], 1.)) for x, y in points]
    x1, x2 = sorted(float(point[0]) for point in local)
    width = dimension(x2 - x1, .1, 15)
    depth = float(high[1] - low[1])
    z = float(low[2]) + sill
    if (depth < .025 or depth > 2 or x1 < low[0] + .01 or x2 > high[0] - .01 or z + height > high[2] + 1e-5
            or any(not low[1] - .12 <= point[1] <= high[1] + .12 for point in local)):
        raise WallEditError("feature-fit")
    before = wall_volume(wall)
    context = body_context(model)
    opening = ifcopenshell.api.root.create_entity(model, ifc_class="IfcOpeningElement", name=name if feature == "opening" else f"Opening {name}"[:255])
    assign_prism(model, opening, context, frame, (x1, low[1] - .05, z), width, height, depth + .1)
    ifcopenshell.api.feature.add_feature(model, feature=opening, element=wall)
    filling = None
    if feature != "opening":
        filling = ifcopenshell.api.root.create_entity(model, ifc_class={"door": "IfcDoor", "window": "IfcWindow"}[feature], name=name)
        container = ifcopenshell.util.element.get_container(wall)
        if container is not None:
            ifcopenshell.api.spatial.assign_container(model, products=[filling], relating_structure=container)
        thickness = min(depth, .045 if feature == "door" else .06)
        assign_prism(model, filling, context, frame, (x1, (low[1] + high[1] - thickness) / 2, z), width, height, thickness)
        scale = ifcopenshell.util.unit.calculate_unit_scale(model)
        filling.OverallWidth, filling.OverallHeight = width / scale, height / scale
        ifcopenshell.api.feature.add_filling(model, opening=opening, element=filling)
    return wall.GlobalId, opening.GlobalId, filling.GlobalId if filling else None, before, width * height * depth


def remove_feature(model, edit):
    item = require_entity(model, edit.get("guid"), "IfcElement", "feature-target")
    close = edit.get("closeOpening")
    if type(close) is not bool:
        raise ValueError("Invalid opening removal options")
    if item.is_a("IfcOpeningElement"):
        if not close:
            raise WallEditError("feature-target")
        opening = item
    elif item.is_a("IfcDoor") or item.is_a("IfcWindow"):
        if not close:
            remaining = product_guids(model) - {item.GlobalId}
            ifcopenshell.api.root.remove_product(model, product=item)
            return remaining, None, None
        links = item.FillsVoids
        if len(links) != 1:
            raise WallEditError("feature-target")
        opening = links[0].RelatingOpeningElement
    else:
        raise WallEditError("feature-target")
    hosts = opening.VoidsElements
    if len(hosts) != 1 or not hosts[0].RelatingBuildingElement.is_a("IfcWall"):
        raise WallEditError("feature-target")
    host = hosts[0].RelatingBuildingElement
    before, wall_id = wall_volume(host), host.GlobalId
    fillings = [rel.RelatedBuildingElement for rel in opening.HasFillings]
    if any(not (f.is_a("IfcDoor") or f.is_a("IfcWindow")) or len(f.FillsVoids) != 1 for f in fillings):
        raise WallEditError("wall-dependants")
    remaining = product_guids(model) - {element.GlobalId for element in (opening, *fillings)}
    for filling in fillings:
        ifcopenshell.api.root.remove_product(model, product=filling)
    ifcopenshell.api.feature.remove_feature(model, feature=opening)
    return remaining, wall_id, before


def product_guids(model):
    return {entity.GlobalId for entity in model.by_type("IfcProduct")}


def prepare(source, target, edit_path=None):
    model = ifcopenshell.open(str(source))
    validate(model)
    if edit_path is None:
        return

    edit = json.loads(edit_path.read_text(encoding="utf-8"))
    if not isinstance(edit, dict) or source.resolve() == target.resolve():
        raise ValueError("Invalid IFC operation")
    operation = edit.get("kind")
    if operation == "rename":
        name = label(edit.get("name"))
        item = require_entity(model, edit.get("guid"), "IfcProduct", "edit-target")
        item.Name = name
        guid = item.GlobalId
    elif operation == "remove_wall":
        remaining = remove_wall(model, edit)
    elif operation == "add_wall":
        guid, storey_guid = add_wall(model, edit)
    elif operation == "add_wall_feature":
        wall_id, opening_id, filling_id, before, expected_volume = add_feature(model, edit)
    elif operation == "remove_wall_feature":
        remaining, wall_id, before = remove_feature(model, edit)
    else:
        raise ValueError("Invalid IFC operation")
    model.write(str(target))
    result = ifcopenshell.open(str(target))
    validate(result)
    if result.schema_identifier != model.schema_identifier:
        raise ValueError("IFC edit changed the source schema")
    if operation == "rename" and result.by_guid(guid).Name != name:
        raise ValueError("IFC edit did not round-trip")
    if operation in ("remove_wall", "remove_wall_feature") and product_guids(result) != remaining:
        raise WallEditError("wall-dependants")
    if operation == "add_wall":
        wall = result.by_guid(guid)
        if ifcopenshell.util.element.get_container(wall).GlobalId != storey_guid:
            raise WallEditError("wall-storey")
        shape = ifcopenshell.geom.create_shape(ifcopenshell.geom.settings(), wall)
        if not len(shape.geometry.verts):
            raise ValueError("IFC wall has no geometry")
    if operation == "add_wall_feature":
        wall = result.by_guid(wall_id)
        opening = result.by_guid(opening_id)
        cut = before - wall_volume(wall)
        if not math.isclose(cut, expected_volume, rel_tol=.2, abs_tol=1e-5) or not any(rel.RelatedOpeningElement == opening for rel in wall.HasOpenings):
            raise WallEditError("feature-geometry")
        if filling_id and not any(rel.RelatedBuildingElement.GlobalId == filling_id for rel in opening.HasFillings):
            raise WallEditError("feature-geometry")
    if operation == "remove_wall_feature" and wall_id is not None and wall_volume(result.by_guid(wall_id)) <= before + 1e-6:
        raise WallEditError("feature-geometry")


if __name__ == "__main__":
    try:
        prepare(arguments.source, arguments.target, arguments.edit)
    except WallEditError as error:
        print(str(error))
        raise SystemExit(2) from None
