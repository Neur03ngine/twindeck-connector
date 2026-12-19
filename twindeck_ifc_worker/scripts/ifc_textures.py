"""Carry IFC4 base-color textures and indexed face colours into prepared glTF."""
import base64
import copy
import struct
import zlib

import numpy as np
from ifcopenshell.util.placement import get_local_placement
from ifcopenshell.util.representation import resolve_items
from ifcopenshell.util.unit import calculate_unit_scale


def pixel_png(texture):
    width, height, channels = texture.Width, texture.Height, texture.ColourComponents
    if channels not in (1, 2, 3, 4) or width <= 0 or height <= 0 or width * height != len(texture.Pixel):
        return None
    pixels = bytearray()
    for bits in texture.Pixel:
        if not bits or len(bits) > 8 * channels:
            return None
        pixels.extend(int(bits, 2).to_bytes(channels, "big"))
    stride = width * channels
    # IFC lists the bottom row first. PNG starts at the top.
    rows = b"".join(b"\0" + pixels[i:i+stride] for i in range(len(pixels)-stride, -1, -stride))
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    header = struct.pack(">IIBBBBB", width, height, 8, (0, 4, 2, 6)[channels-1], 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def embedded_image(texture):
    try:
        if texture.is_a("IfcImageTexture"):
            header, sep, payload = (texture.URLReference or "").partition(",")
            if not sep or header.lower() not in ("data:image/png;base64", "data:image/jpeg;base64"):
                return None
            data = base64.b64decode(payload, validate=True)
        elif texture.is_a("IfcPixelTexture"):
            data = pixel_png(texture)
        elif texture.is_a("IfcBlobTexture") and (texture.RasterFormat or "").upper() in ("PNG", "JPEG", "JPG"):
            bits = texture.RasterCode
            if len(bits) % 8:
                return None
            data = int(bits, 2).to_bytes(len(bits)//8, "big")
        else:
            return None
    except (ValueError, TypeError, OverflowError):
        return None
    if data and data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", data, False
    if data and len(data) >= 33 and data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR":
        return "image/png", data, data[25] in (4, 6) or b"tRNS" in data
    return None


def index_maps(model):
    if model.schema == "IFC2X3":
        return {}, {}
    images, mappings = {}, {}
    for mapping in model.by_type("IfcIndexedTriangleTextureMap"):
        if not mapping.MappedTo or not mapping.MappedTo.is_a("IfcTriangulatedFaceSet") or not mapping.TexCoords:
            continue
        for texture in mapping.Maps or ():
            if (texture.Mode or "").upper() not in ("", "DIFFUSE", "MODULATE", "BASECOLOR", "BASE_COLOR") or texture.TextureTransform:
                continue
            key = texture.id()
            if key not in images:
                images[key] = embedded_image(texture)
            if images[key]:
                mappings[mapping.MappedTo.id()] = (mapping, texture)
                break
    return mappings, images


def positive_indices(values, size):
    indices = np.asarray(values, dtype=np.int64) - 1
    if indices.size == 0 or indices.min() < 0 or indices.max() >= size:
        raise ValueError("Invalid IFC surface index")
    return indices


def indexed_colours(model):
    maps = {}
    if model.schema == "IFC2X3":
        return maps
    for mapping in model.by_type("IfcIndexedColourMap"):
        face_set = mapping.MappedTo
        if not face_set or not face_set.is_a("IfcTriangulatedFaceSet") or not mapping.Colours:
            continue
        try:
            srgb = np.asarray(mapping.Colours.ColourList, dtype=float)
            if (srgb.ndim != 2 or srgb.shape[1] != 3 or not np.isfinite(srgb).all()
                    or (srgb < 0).any() or (srgb > 1).any()):
                continue
            indices = positive_indices(mapping.ColourIndex, len(srgb))
            opacity = mapping.Opacity
            if indices.shape != (len(face_set.CoordIndex),) or (opacity is not None and not 0 <= opacity <= 1):
                continue
        except (ValueError, TypeError):
            continue
        # glTF vertex colors are linear. The IFC palettes store display RGB.
        linear = np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)
        maps[face_set.id()] = (linear, indices, opacity)
    return maps


def triangle_uvs(mapping, face_set, vertices):
    try:
        uv = np.asarray(mapping.TexCoords.TexCoordsList, dtype=float)
        if uv.ndim != 2 or uv.shape[1] != 2 or not np.isfinite(uv).all():
            return None
        indices = positive_indices(mapping.TexCoordIndex or face_set.CoordIndex, len(uv))
        if vertices.shape != indices.shape:
            return None
        uv[:, 1] = 1 - uv[:, 1]  # glTF images use a top-left origin.
        return (uv[face_indices] for face_indices in indices)
    except (ValueError, IndexError, TypeError):
        return None


def triangle_appearance(product, textures, colours, scale):
    triangles = {}
    if not product.Representation:
        return triangles
    placement = product.ObjectPlacement
    if placement and not placement.is_a("IfcLocalPlacement"):
        return triangles
    world = get_local_placement(placement)
    for rep in product.Representation.Representations:
        for resolved in resolve_items(rep):
            faces = resolved["item"]
            texture_map = textures.get(faces.id())
            colour_map = colours.get(faces.id())
            if not (texture_map or colour_map):
                continue
            try:
                if not faces.Coordinates:
                    continue
                points = np.asarray(faces.Coordinates.CoordList, dtype=float)
                matrix = world @ resolved["matrix"]
                xyz = ((points @ matrix[:3, :3].T + matrix[:3, 3]) * scale).astype("<f4")
                if faces.PnIndex:
                    xyz = xyz[positive_indices(faces.PnIndex, len(xyz))]
                vertices = positive_indices(faces.CoordIndex, len(xyz))
                if vertices.ndim != 2 or vertices.shape[1] != 3:
                    continue
            except (ValueError, IndexError, TypeError):
                continue
            uvs = triangle_uvs(texture_map[0], faces, vertices) if texture_map else None
            if uvs is not None:
                appearance = ("TEXCOORD_0", texture_map[1])
                values = uvs
            elif colour_map:
                palette, indices, opacity = colour_map
                appearance = ("COLOR_0", opacity)
                values = (tuple(palette[index]) for index in indices)
            else:
                continue
            for face, value in zip(vertices, values):
                corners = [tuple(xyz[i]) for i in face]
                key = tuple(sorted(corners))
                # Native tessellation may rotate/reverse the corner order.
                # Coincident authored faces cannot be matched unambiguously.
                if appearance[0] == "TEXCOORD_0":
                    value = dict(zip(corners, value))
                triangles[key] = None if key in triangles else (appearance, value)
    return triangles


def add_surface_appearance(model, doc, chunk):
    textures, images = index_maps(model)
    colours = indexed_colours(model)
    if not (textures or colours):
        return chunk
    scale = calculate_unit_scale(model)
    original = memoryview(chunk)[8:]
    buffer = bytearray(original[:doc["buffers"][0]["byteLength"]])
    texture_ids, material_ids = {}, {}

    def append(table, value):
        array = doc.setdefault(table, [])
        array.append(value)
        return len(array) - 1

    def view(data, target=None):
        buffer.extend(bytes((-len(buffer)) % 4))
        entry = {"buffer": 0, "byteOffset": len(buffer), "byteLength": len(data)}
        if target:
            entry["target"] = target
        buffer.extend(data)
        return append("bufferViews", entry)

    def read(index):
        a = doc["accessors"][index]
        block = doc["bufferViews"][a["bufferView"]]
        n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
        dtype = np.dtype({5123: "<u2", 5125: "<u4", 5126: "<f4"}[a["componentType"]])
        start = block.get("byteOffset", 0) + a.get("byteOffset", 0)
        return np.ndarray((a["count"], n), dtype=dtype, buffer=original, offset=start,
                          strides=(block.get("byteStride", n*dtype.itemsize), dtype.itemsize))

    def accessor(values, kind, target=34962):
        is_index = kind == "SCALAR"
        values = np.asarray(values, dtype="<u4" if is_index else "<f4")
        return append("accessors", {"bufferView": view(values.tobytes(), target), "count": len(values),
                      "type": kind, "componentType": 5125 if is_index else 5126,
                      "min": values.min(axis=0).reshape(-1).tolist(), "max": values.max(axis=0).reshape(-1).tolist()})

    def material(original_id, appearance):
        attribute, style = appearance
        key = (original_id, attribute, style)
        if key in material_ids:
            return material_ids[key]
        result = copy.deepcopy(doc["materials"][original_id])
        pbr = result["pbrMetallicRoughness"]
        if attribute == "TEXCOORD_0":
            texture = style
            mime, data, alpha = images[texture.id()]
            if texture.id() not in texture_ids:
                image = append("images", {"bufferView": view(data), "mimeType": mime})
                sampler = append("samplers", {"wrapS": 10497 if texture.RepeatS else 33071, "wrapT": 10497 if texture.RepeatT else 33071})
                texture_ids[texture.id()] = append("textures", {"source": image, "sampler": sampler})
            pbr["baseColorTexture"] = {"index": texture_ids[texture.id()]}
            if alpha:
                result["alphaMode"] = "BLEND"
        else:
            opacity = style if style is not None else pbr.get("baseColorFactor", (1, 1, 1, 1))[3]
            pbr["baseColorFactor"] = [1, 1, 1, opacity]
            if opacity < 1:
                result["alphaMode"] = "BLEND"
        material_ids[key] = append("materials", result)
        return material_ids[key]

    def triangle_corners(primitive):
        attrs = primitive["attributes"]
        points = read(attrs["POSITION"])
        indices = read(primitive["indices"]).reshape(-1, 3)
        for tri in indices:
            corners = [tuple(p) for p in points[tri]]
            yield tri, corners, tuple(sorted(corners))

    def apply(primitive, faces):
        attrs = primitive["attributes"]
        groups = {}
        for tri, corners, key in triangle_corners(primitive):
            match = faces.get(key)
            appearance, values = match if match else (None, None)
            vertices, coords = groups.setdefault(appearance, ([], []))
            vertices.extend(tri)
            if appearance:
                coords.extend((values[p] for p in corners) if appearance[0] == "TEXCOORD_0" else (values,) * 3)
        if not any(groups):
            return [primitive]
        result = []
        for appearance, (vertices, coords) in groups.items():
            part = dict(primitive)
            if appearance is None:
                part["indices"] = accessor(vertices, "SCALAR", 34963)
            else:
                # Reuse vertices across neighboring triangles when their surface values agree.
                corner_ids = {}
                source_vertices, attributes, indices = [], [], []
                for vertex, coord in zip(vertices, coords):
                    key = (int(vertex), *coord)
                    if key not in corner_ids:
                        corner_ids[key] = len(source_vertices)
                        source_vertices.append(vertex)
                        attributes.append(coord)
                    indices.append(corner_ids[key])
                part["indices"] = accessor(indices, "SCALAR", 34963)
                part["attributes"] = {name: accessor(read(idx)[source_vertices], doc["accessors"][idx]["type"])
                                      for name, idx in attrs.items()}
                attribute = appearance[0]
                part["attributes"][attribute] = accessor(attributes, "VEC2" if attribute == "TEXCOORD_0" else "VEC3")
                part["material"] = material(primitive["material"], appearance)
            result.append(part)
        return result

    processed = set()
    for node in doc.get("nodes", ()):
        mesh_id = node.get("mesh")
        if mesh_id is None or mesh_id in processed:
            continue
        processed.add(mesh_id)
        faces = triangle_appearance(model.by_guid(node["name"]), textures, colours, scale)
        if faces:
            mesh = doc["meshes"][mesh_id]
            # The serializer merges representation items by material. If the same
            # face was emitted twice, positions cannot identify which item owns its appearance.
            seen = set()
            for prim in mesh["primitives"]:
                if prim.get("mode", 4) != 4:
                    continue
                for _, _, key in triangle_corners(prim):
                    if key in faces:
                        if key in seen:
                            del faces[key]
                        else:
                            seen.add(key)
            if not faces:
                continue
            mesh["primitives"] = [part for prim in mesh["primitives"] for part in
                                  (apply(prim, faces) if prim.get("mode", 4) == 4 else [prim])]
    if not material_ids:
        return chunk
    doc["buffers"][0]["byteLength"] = len(buffer)
    buffer.extend(bytes((-len(buffer)) % 4))
    return struct.pack("<II", len(buffer), 0x004E4942) + buffer
