"""Editable studio geometry, packed surface textures, and Scene Bundle v1 export."""
import json
import math
import struct
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector


MIRROR = (-0.09, 1.36, 2.733)
MIRROR_WIDTH, MIRROR_HEIGHT = 2.78, 1.96
MIRROR_FRAME_WIDTH = 0.052
PORTRAIT_LIGHT_OFFSET = MIRROR_WIDTH / 2 + 0.36
SPAWN = (-0.27, 0, -0.24)
SEAT = (0.99, 0, -0.43)
SEAT_YAW, SEAT_HEIGHT, SEAT_EYE = 0.33, 0.46, 0.77
EXIT = (0.30, 0, -0.13)
DISPLAY = (1.16, 1.49, -2.735)


def to_blender(point):
    x, height, depth = point
    return (x, depth, height)


def to_runtime(point):
    x, height, depth = point
    return dict(x=x, y=height, z=-depth if depth else 0)


def texture(name, color, detail, size=512):
    u, v = np.meshgrid((np.arange(size) + 0.5) / size, (np.arange(size) + 0.5) / size)
    rgb = np.clip(np.asarray(color) * detail(u, v)[:, :, None], 0, 1)
    rgba = np.ones((size, size, 4), dtype=np.float32)
    rgba[:, :, :3] = rgb
    image = bpy.data.images.new(name, width=size, height=size)
    image.pixels.foreach_set(rgba.ravel())
    image.pack()
    return image


def material(name, color, roughness, metal=0, detail=None, size=512, emission=0):
    result = bpy.data.materials.new(name)
    result.diffuse_color = (*color, 1)
    result.use_nodes = True
    tree = result.node_tree
    shader = tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*color, 1)
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Metallic"].default_value = metal
    if detail:
        image = tree.nodes.new("ShaderNodeTexImage")
        image.image = texture(name, color, detail, size)
        tree.links.new(image.outputs["Color"], shader.inputs["Base Color"])
    if emission:
        shader.inputs["Emission"].default_value = (*color, 1)
        shader.inputs["Emission Strength"].default_value = emission
    return result


def plaster(u, v):
    grit = np.random.default_rng(140).normal(0, 0.004, u.shape)
    mottling = 0.009 * np.sin(44 * u + 17 * v) * np.cos(24 * v - 12 * u)
    return 0.97 + 0.03 * np.sin(v * math.pi) + grit + mottling


def oak(u, v):
    grain = np.sin(786 * u + 6 * np.sin(13 * u + 5 * v) + 2 * np.cos(27 * v))
    pores = np.sin(1290 * u + 7 * np.sin(9 * v - 22 * u))
    return 1 + 0.050 * grain + 0.027 * pores + 0.06 * np.sin(129 * u + 8 * np.cos(4 * v))


def floor_oak(u, v):
    # Staggered long boards. End grain and side joints are smaller than a board width by design.
    row = np.floor(u * 27).astype(int)
    length = v * 3.3 + (row * 0.381966 % 1)
    board = np.floor(length).astype(int)
    shade = 0.91 + 0.18 * (np.sin(row * 51.61 + board * 28.13) * 0.5 + 0.5)
    edge = (u * 27) % 1
    butt = length % 1
    joints = ((edge < 0.027) | (edge > 0.985) | (butt < 0.008))
    perimeter = np.minimum.reduce([u, 1 - u, v, 1 - v])
    x, depth = 5.76 * (u - 0.5), 5.96 * (v - 0.5)
    legs = sum(np.exp(-160 * ((x - (SEAT[0] + dx)) ** 2 + (depth - (SEAT[2] + dz)) ** 2))
               for dx in [-0.335, 0.335] for dz in [-0.19, 0.19])
    contact = 1 - 0.24 * np.exp(-38 * perimeter) - 0.22 * legs
    return oak(u, v) * shade * contact * np.where(joints, 0.71, 1)


def textile(u, v):
    weave = np.sin(2 * math.pi * 110 * u) * np.cos(2 * math.pi * 110 * v)
    return 1 + 0.053 * weave + np.random.default_rng(82).normal(0, 0.027, u.shape)


def box(name, center, size, mat, bevel=0):
    x, y, z = (part / 2 for part in to_blender(size))
    vertices = [(-x,-y,-z), (x,-y,-z), (x,y,-z), (-x,y,-z),
                (-x,-y,z), (x,-y,z), (x,y,z), (-x,y,z)]
    faces = [(3,2,1,0), (4,5,6,7), (0,1,5,4), (2,3,7,6), (1,2,6,5), (3,0,4,7)]
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    layer = mesh.uv_layers.new()
    for face in mesh.polygons:
        for index, uv in zip(face.loop_indices, [(0,0),(1,0),(1,1),(0,1)]):
            layer.data[index].uv = uv
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.location = to_blender(center)
    mesh.materials.append(mat)
    if bevel:
        mesh.use_auto_smooth = True
        edge = obj.modifiers.new("Manufactured edge radius", "BEVEL")
        edge.width = bevel
        edge.segments = 4
        edge.harden_normals = True
        normals = obj.modifiers.new("Weighted face normals", "WEIGHTED_NORMAL")
        normals.keep_sharp = True
        for polygon in mesh.polygons:
            polygon.use_smooth = True
    return obj


def entry_wall(mat):
    # A continuous plaster face surrounds the rough opening. Its outline is
    # subdivided at the front/back patch edges so there are no internal faces.
    left, jamb_left, jamb_right, right = -2.70, -2.07, -0.87, 2.70
    header, ceiling = 2.15, 2.85
    panels = [(left, jamb_left, 0, header), (jamb_right, right, 0, header),
              (left, jamb_left, header, ceiling), (jamb_left, jamb_right, header, ceiling),
              (jamb_right, right, header, ceiling)]
    outline = [(left, 0), (left, header), (left, ceiling), (jamb_left, ceiling),
               (jamb_right, ceiling), (right, ceiling), (right, header), (right, 0),
               (jamb_right, 0), (jamb_right, header), (jamb_left, header), (jamb_left, 0)]
    vertices = []
    indices = {}

    def vertex(x, height, depth):
        point = to_blender((x, height, depth))
        if point not in indices:
            indices[point] = len(vertices)
            vertices.append(point)
        return indices[point]

    front, back = -2.8, -2.98
    faces = []
    for depth in (front, back):
        for x0, x1, y0, y1 in panels:
            face = [vertex(x, y, depth) for x, y in [(x0, y0), (x0, y1), (x1, y1), (x1, y0)]]
            faces.append(face if depth == front else list(reversed(face)))
    for index, start in enumerate(outline):
        end = outline[(index + 1) % len(outline)]
        faces.append([vertex(*end, front), vertex(*start, front), vertex(*start, back), vertex(*end, back)])
    mesh = bpy.data.meshes.new("Shell.EntryWall")
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    front_faces = tuple(range(len(panels)))
    uv = mesh.uv_layers.new()
    for face in mesh.polygons:
        if face.index in front_faces:
            for loop in face.loop_indices:
                x, _, height = vertices[mesh.loops[loop].vertex_index]
                uv.data[loop].uv = ((x - left) / (right - left), height / ceiling)
        else:
            for loop, coordinate in zip(face.loop_indices, [(0,0),(1,0),(1,1),(0,1)]):
                uv.data[loop].uv = coordinate
    wall = bpy.data.objects.new(mesh.name, mesh)
    bpy.context.collection.objects.link(wall)
    mesh.materials.append(mat)
    return wall, front_faces


def light(name, center, power, color, size, kind="AREA"):
    data = bpy.data.lights.new(name, kind)
    data.energy = power
    data.color = color
    if kind == "SPOT":
        data.spot_size = size
        data.spot_blend = 0.85
    else:
        data.shape = "RECTANGLE"
        data.size, data.size_y = size
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.location = to_blender(center)
    if name.startswith("Portrait"):
        obj.rotation_euler = (-math.pi / 2, 0, 0)
    return obj


def bake_shell(scene, shell):
    # Large interior faces get separate atlas regions; small exterior faces go
    # into padded tiles below them. Keep the original material UV set unchanged.
    width, height = 2048, 1024
    raw = bpy.data.images.new("Linear irradiance bake", width, height, float_buffer=True)
    tiles = iter((64 * x, 768 + 64 * y, 64, 64) for y in range(4) for x in range(32))
    targets = {}
    bpy.ops.object.select_all(action="DESELECT")
    for index, (obj, inside_faces) in enumerate(shell):
        mesh = obj.data
        atlas = mesh.uv_layers.new(name="StudioLight")
        source_uv = mesh.uv_layers[0]
        interior = ((index % 4) * 512, (index // 4) * 384, 512, 384)
        for face in mesh.polygons:
            x, y, w, h = interior if face.index in inside_faces else next(tiles)
            for loop in face.loop_indices:
                u, v = source_uv.data[loop].uv
                atlas.data[loop].uv = ((x + 6 + u * (w - 12)) / width, (y + 6 + v * (h - 12)) / height)
        mesh.uv_layers.active = atlas
        mat = mesh.materials[0]
        if mat.name not in targets:
            node = mat.node_tree.nodes.new("ShaderNodeTexImage")
            node.image = raw
            mat.node_tree.nodes.active = node
            targets[mat.name] = node
        obj.select_set(True)
    bpy.context.view_layer.objects.active = shell[0][0]
    scene.cycles.samples = 24
    scene.cycles.bake_type = "DIFFUSE"
    scene.render.bake.use_pass_color = False
    scene.render.bake.use_pass_direct = True
    scene.render.bake.use_pass_indirect = True
    scene.render.bake.margin = 4
    bpy.ops.object.bake(type="DIFFUSE")
    pixels = np.empty(width * height * 4, dtype=np.float32)
    raw.pixels.foreach_get(pixels)
    rgba = pixels.reshape(height, width, 4)
    rgb = rgba[:, :, :3]
    # Smooth texel-scale bake noise without mixing atlas islands (each has a
    # six-texel gutter). Ignore zero-valued texels outside the bake coverage.
    occupied = np.any(rgb > 0, axis=2)
    weighted = np.concatenate([rgb, occupied[:, :, None]], axis=2)
    radius = 4
    weights = np.exp(-0.5 * (np.arange(-radius, radius + 1) / 1.8) ** 2)
    weights /= weights.sum()
    for axis in (0, 1):
        padding = [(0, 0)] * weighted.ndim
        padding[axis] = (radius, radius)
        padded = np.pad(weighted, padding, mode="edge")
        filtered = np.zeros_like(weighted)
        for offset, weight in enumerate(weights):
            region = [slice(None)] * weighted.ndim
            region[axis] = slice(offset, offset + weighted.shape[axis])
            filtered += padded[tuple(region)] * weight
        weighted = filtered
    rgb[occupied] = weighted[occupied, :3] / weighted[occupied, 3:4]
    occupied = rgb[occupied]
    scale = max(1, math.ceil(float(np.max(occupied)) * 10) / 10)
    print(f"Irradiance p50/p95/p99/max: {np.percentile(occupied, [50, 95, 99, 100])}; encoding scale {scale}; clipped 0")
    linear = np.clip(rgb / scale, 0, 1)
    rgb[:] = np.where(linear <= 0.0031308, linear * 12.92, 1.055 * linear ** (1 / 2.4) - 0.055)
    rgba[:, :, 3] = 1
    image = bpy.data.images.new("Studio irradiance", width, height, alpha=False)
    image.pixels.foreach_set(pixels)
    image.pack()
    for obj, _ in shell:
        obj.data.uv_layers.active_index = 0
    for name, node in targets.items():
        mat = bpy.data.materials[name]
        node.image = image
        node.name = "StudioIrradiance"
        mat["vrataLightMap"] = True
        mat["vrataLightMapIntensity"] = scale * math.pi
        mat["vrataLightMapIncludesEnvironment"] = True
    bpy.data.images.remove(raw)


def author(output):
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.object.delete(use_global=False)
    bpy.context.preferences.filepaths.save_version = 0
    warm = material("Lime plaster · almond", (0.54, 0.44, 0.33), 0.9, detail=plaster)
    sage = material("Lime plaster · eucalyptus", (0.27, 0.35, 0.30), 0.86, detail=plaster)
    ceiling = material("Warm white ceiling", (0.69, 0.66, 0.59), 0.87, detail=plaster)
    floor = material("Natural oiled oak planks", (0.43, 0.28, 0.16), 0.55, detail=floor_oak, size=1024)
    wood = material("Quarter-sawn oak", (0.45, 0.30, 0.17), 0.49, detail=oak)
    trim = material("Bronze powder coat", (0.071, 0.047, 0.029), 0.48, metal=0.21)
    bronze = material("Brushed bronze", (0.43, 0.27, 0.125), 0.34, metal=0.46)
    rubber = material("Black elastomer", (0.024, 0.023, 0.020), 0.84)
    wool = material("Rust wool upholstery", (0.34, 0.124, 0.085), 0.93, detail=textile)
    welt = material("Upholstery binding", (0.265, 0.083, 0.044), 0.88, detail=textile)
    felt = material("Sand acoustic felt", (0.47, 0.395, 0.285), 0.96, detail=textile)
    diffuser = material("Opal diffuser", (1.0, 0.87, 0.70), 0.42, emission=1.15)
    screen = material("Idle review screen", (0.038, 0.044, 0.049), 0.31)
    glass = material("Mirror glass · neutral backing", (0.245, 0.287, 0.29), 0.23, metal=0.28,
                     detail=lambda u, v: 0.83 + 0.24 * v + 0.026 * np.cos(u * math.pi))

    shell = [
        (box("Shell.Floor", (0,-0.09,0), (5.76,0.18,5.96), floor), (1,)),
        (box("Shell.Ceiling", (0,2.92,0), (5.76,0.14,5.96), ceiling), (0,)),
        (box("Shell.MirrorWall", (0,1.425,2.89), (5.4,2.85,0.18), sage), (2,)),
        entry_wall(warm)
    ]
    for name, x in [("Left", -2.79), ("Right", 2.79)]:
        shell.append((box(f"Shell.{name}Wall", (x,1.425,0), (0.18,2.85,5.96), warm), (4 if x < 0 else 5,)))
        box(f"Skirting.{name}", (math.copysign(2.686, x),0.052,0), (0.028,0.104,5.6), trim, 0.004)
    box("Skirting.Front", (0,0.052,2.786), (5.344,0.104,0.028), trim, 0.004)
    box("Skirting.BackLeft", (-2.3775,0.052,-2.786), (0.589,0.104,0.028), trim, 0.004)
    box("Skirting.BackRight", (0.9075,0.052,-2.786), (3.529,0.104,0.028), trim, 0.004)

    mx, my, mz = MIRROR
    box("Mirror.WallBacking", (mx,my,2.783), (MIRROR_WIDTH+0.09,2.05,0.034), trim, 0.004)
    box("Mirror.GlassBed", (mx,my,2.754), (MIRROR_WIDTH,MIRROR_HEIGHT,0.024), rubber, 0.002)
    box("Mirror.Glass", (mx,my,mz + 0.005), (MIRROR_WIDTH,MIRROR_HEIGHT,0.010), glass, 0.002)
    jamb_offset = (MIRROR_WIDTH + MIRROR_FRAME_WIDTH) / 2
    rail_offset = (MIRROR_HEIGHT + MIRROR_FRAME_WIDTH) / 2
    for suffix, sign in [("Left",-1), ("Right",1)]:
        box(f"Mirror.Jamb{suffix}", (mx + sign * jamb_offset,my,2.757),
            (MIRROR_FRAME_WIDTH,MIRROR_HEIGHT+2*MIRROR_FRAME_WIDTH,0.086), bronze, 0.004)
    for suffix, sign in [("Bottom",-1), ("Top",1)]:
        box(f"Mirror.Rail{suffix}", (mx,my + sign * rail_offset,2.757), (MIRROR_WIDTH,MIRROR_FRAME_WIDTH,0.086), bronze, 0.004)

    for suffix, x in [("Left", mx - PORTRAIT_LIGHT_OFFSET), ("Right", mx + PORTRAIT_LIGHT_OFFSET)]:
        box(f"Portrait.{suffix}.WallPlate", (x,1.53,2.781), (0.115,1.61,0.038), trim, 0.008)
        box(f"Portrait.{suffix}.Diffuser", (x,1.53,2.751), (0.076,1.52,0.032), diffuser, 0.013)
        light(f"Portrait.{suffix}.Area", (x,1.48,2.70), 58, (1,0.94,0.86), (0.075, 1.48))
    for suffix, depth in [("Front", 1.05), ("Rear", -1.55)]:
        box(f"Ceiling.{suffix}.Housing", (0,2.822,depth), (2.60,0.056,0.115), trim, 0.009)
        box(f"Ceiling.{suffix}.Diffuser", (0,2.790,depth), (2.53,0.024,0.077), diffuser, 0.009)
        light(f"Ceiling.{suffix}.Area", (0,2.75,depth), 170, (1,0.96,0.89), (2.49, 0.076))

    bx, _, bz = SEAT
    box("Bench.Cushion", (bx,0.398,bz), (0.82,0.124,0.51), wool, 0.059)
    box("Bench.Welt", (bx,0.400,bz), (0.824,0.020,0.514), welt, 0.009)
    box("Bench.SeatPan", (bx,0.326,bz), (0.76,0.036,0.451), wood, 0.012)
    box("Bench.CrossRail", (bx,0.265,bz), (0.698,0.035,0.033), trim, 0.005)
    for index, (dx, dz) in enumerate([(-0.335,-0.19),(-0.335,0.19),(0.335,-0.19),(0.335,0.19)], 1):
        box(f"Bench.Leg.{index}", (bx+dx,0.169,bz+dz), (0.039,0.286,0.039), trim, 0.006)
        box(f"Bench.Foot.{index}", (bx+dx,0.013,bz+dz), (0.046,0.026,0.046), rubber, 0.006)
    for index, dx in enumerate([-0.335,0.335], 1):
        box(f"Bench.SideRail.{index}", (bx+dx,0.296,bz), (0.039,0.045,0.42), trim, 0.005)

    dx = -1.47
    box("Door.Leaf", (dx,1.049,-2.758), (1.068,2.072,0.054), wood, 0.006)
    for side in [-1, 1]:
        box(f"Door.Jamb.{side}", (dx + side * 0.575,1.08,-2.795), (0.076,2.16,0.148), wood, 0.006)
        box(f"Door.Stop.{side}", (dx + side * 0.540,1.049,-2.798), (0.028,2.098,0.026), trim, 0.003)
    box("Door.Header", (dx,2.124,-2.795), (1.074,0.072,0.148), wood, 0.006)
    box("Door.HandlePlate", (dx+0.443,1.01,-2.728), (0.056,0.153,0.012), bronze, 0.011)
    box("Door.HandleSpindle", (dx+0.443,1.04,-2.697), (0.024,0.026,0.065), bronze, 0.008)
    box("Door.Handle", (dx+0.392,1.04,-2.668), (0.129,0.021,0.025), bronze, 0.009)

    box("Hook.Mount", (-0.39,1.58,-2.778), (0.51,0.103,0.044), wood, 0.008)
    for index, x in enumerate([-0.52,-0.26], 1):
        box(f"Hook.Stem.{index}", (x,1.58,-2.729), (0.027,0.027,0.060), bronze, 0.009)
        box(f"Hook.Tip.{index}", (x,1.601,-2.699), (0.031,0.058,0.028), bronze, 0.010)

    for index, x in enumerate([1.80,2.16,2.52], 1):
        box(f"Acoustic.HungPanel.{index}", (x,1.53,-2.770), (0.31,1.58,0.060), felt, 0.018)
    sx, sy, sz = DISPLAY
    box("Display.WallBracket", (sx,sy,-2.781), (0.33,0.30,0.038), trim, 0.007)
    box("Display.Housing", (sx,sy,-2.754), (0.94,0.556,0.034), rubber, 0.013)
    box("Display.Panel", (sx,sy,sz - 0.002), (0.913,0.514,0.003), screen, 0.001)

    # Camera is for source review only. Lights carry over via the light atlas.
    camera = bpy.data.objects.new("ReviewCamera", bpy.data.cameras.new("ReviewCamera"))
    bpy.context.collection.objects.link(camera)
    scene = bpy.context.scene
    scene.camera = camera
    scene.world.use_nodes = True
    scene.world.node_tree.nodes["Background"].inputs[0].default_value = (0.60,0.65,0.70,1)
    scene.world.node_tree.nodes["Background"].inputs[1].default_value = 0.3
    scene.render.engine = "CYCLES"
    bake_shell(scene, shell)
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    scene.view_settings.view_transform = "Filmic"
    bpy.ops.wm.save_as_mainfile(filepath=str(output / "studio.blend"))


def scene_manifest():
    return {
        "schemaVersion": 1, "sceneId": "avatar-fitting-room-v1", "label": "Avatar Fitting Room",
        "source": "Original Vrata fitting studio 1.1.0", "glbPath": "scene.glb",
        "renderMode": "clean", "renderProfile": "baked-pbr-v1", "preview": "preview.webp",
        "bounds": {"width": 5.4, "height": 2.85, "depth": 5.6},
        "spawnPoints": [{"id": "main", "position": to_runtime(SPAWN), "yaw": 0}],
        "anchors": {
            "teleportFloorY": 0,
            "floorAreas": [
                {"minX": -2.53, "maxX": 2.53, "minZ": -2.58, "maxZ": -0.05, "y": 0},
                {"minX": -2.53, "maxX": 0.52, "minZ": -0.05, "maxZ": 0.91, "y": 0},
                {"minX": 1.46, "maxX": 2.53, "minZ": -0.05, "maxZ": 0.91, "y": 0},
                {"minX": -2.53, "maxX": 2.53, "minZ": 0.91, "maxZ": 2.55, "y": 0}
            ],
            "seatAnchors": [{"id": "fitting-bench", "label": "Fitting bench", "position": to_runtime(SEAT),
                             "yaw": SEAT_YAW, "seatHeight": SEAT_HEIGHT, "radius": 0.34,
                             "eyeHeight": SEAT_EYE, "exit": to_runtime(EXIT)}],
            "mirror": {"position": to_runtime(MIRROR), "normal": to_runtime((0,0,-1)),
                       "widthM": MIRROR_WIDTH, "heightM": MIRROR_HEIGHT}
        },
        "mediaSurfaces": [{"surfaceId": "debug-main", "kind": "wall", "label": "Review screen",
                           "widthM": 0.913, "heightM": 0.514,
                           "transform": {**to_runtime(DISPLAY), "yaw": math.pi}}],
        "rights": {"owner": "Vrata", "license": "internal-original",
                   "sourceAssets": [{"id": "fitting-studio-original", "type": "mesh", "author": "Vrata",
                                     "licenseRef": "LICENSES.md"}]}
    }


def write_boolean_lightmap_extras(path):
    # Blender 3.1 serializes boolean custom properties as integers. Scene Bundle
    # v1 requires JSON booleans for the two lightmap flags; keep the binary chunk.
    glb = path.read_bytes()
    json_length, = struct.unpack_from("<I", glb, 12)
    binary_offset = 20 + json_length
    document = json.loads(glb[20:binary_offset])
    for material in document["materials"]:
        extras = material.get("extras", {})
        for key in ("vrataLightMap", "vrataLightMapIncludesEnvironment"):
            if key in extras:
                extras[key] = bool(extras[key])
    encoded = json.dumps(document, separators=(",", ":")).encode("ascii")
    encoded += b" " * (-len(encoded) % 4)
    binary_chunk = glb[binary_offset:]
    header = struct.pack("<4sIII4s", b"glTF", 2, 20 + len(encoded) + len(binary_chunk), len(encoded), b"JSON")
    path.write_bytes(header + encoded + binary_chunk)


def export(output):
    for mat in bpy.data.materials:
        if not mat.get("vrataLightMap"):
            continue
        tree = mat.node_tree
        uv = tree.nodes.new("ShaderNodeUVMap")
        uv.uv_map = "StudioLight"
        image = tree.nodes["StudioIrradiance"]
        tree.links.new(uv.outputs[0], image.inputs["Vector"])
        tree.links.new(image.outputs["Color"], tree.nodes["Principled BSDF"].inputs["Emission"])
    # Runtime portrait fill for moving avatars. The static shell already has
    # the soft-area contribution; narrow beams aim across the standing zone.
    mx = MIRROR[0]
    for suffix, x in [("Left", mx - PORTRAIT_LIGHT_OFFSET), ("Right", mx + PORTRAIT_LIGHT_OFFSET)]:
        spot = light(f"Portrait.{suffix}.Runtime", (x,1.57,2.62), 6, (1,0.95,0.88), math.radians(102), "SPOT")
        target = Vector(to_blender((mx,1.42,0.25)))
        spot.rotation_euler = (target - spot.location).to_track_quat("-Z", "Y").to_euler()
    light("Ceiling.RuntimeFill", (0,2.73,-0.12), 1.2, (1,0.97,0.92), math.radians(122), "SPOT")
    glb = output / "scene.glb"
    bpy.ops.export_scene.gltf(filepath=str(glb), export_format="GLB",
                              export_apply=True, export_extras=True, export_cameras=False, export_lights=True, export_animations=False)
    write_boolean_lightmap_extras(glb)
    (output / "scene.json").write_bytes((json.dumps(scene_manifest(), indent=2) + "\n").encode("utf-8"))


def review(output):
    scene = bpy.context.scene
    scene.render.resolution_x = 960
    scene.render.resolution_y = 600
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.view_settings.exposure = math.log2(1.2)
    scene.camera.data.lens_unit = "FOV"
    # Blender camera angle is horizontal; the runtime FOV is vertical.
    scene.camera.data.angle = 2 * math.atan(1.6 * math.tan(math.radians(70 / 2)))
    for name, eye, yaw, pitch in [
        ("entry", (SPAWN[0],1.6,SPAWN[2]), 0, 0),
        ("seated", (SEAT[0],SEAT_HEIGHT+SEAT_EYE,SEAT[2]), SEAT_YAW, 0),
        ("rear", (-0.39,1.58,1.16), math.pi, -0.10),
        ("bench", (-0.55,1.42,1.35), -2.43, -0.46)
    ]:
        direction = (-math.sin(yaw)*math.cos(pitch), math.sin(pitch), math.cos(yaw)*math.cos(pitch))
        scene.camera.location = to_blender(eye)
        scene.camera.rotation_euler = Vector(to_blender(direction)).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = str(output / f"{name}.png")
        bpy.ops.render.render(write_still=True)


if __name__ == "__main__":
    operation, target = sys.argv[sys.argv.index("--") + 1:]
    {"author": author, "export": export, "review": review}[operation](Path(target))
