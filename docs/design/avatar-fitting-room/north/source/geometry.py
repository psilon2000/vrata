"""Mesh construction for the North sculpture. Coordinates are metres, -Y forward."""

from math import cos, pi, sin

import bpy
from mathutils import Vector


def mix(a, b, amount):
    return a + (b - a) * amount


def smoothstep(a, b, value):
    t = max(0.0, min(1.0, (value - a) / (b - a)))
    return t * t * (3 - 2 * t)


def colour(hex_code):
    def linear(channel):
        return channel / 12.92 if channel < 0.04045 else ((channel + 0.055) / 1.055) ** 2.4

    return tuple(linear(int(hex_code[i:i + 2], 16) / 255) for i in (0, 2, 4))


def tint(a, b, amount):
    return tuple(mix(x, y, amount) for x, y in zip(a, b))


def srgb(channel):
    # Blender 3.1's byte vertex colors store sRGB; the glTF exporter converts back.
    channel = max(0, min(1, channel))
    return 12.92*channel if channel < .0031308 else 1.055*channel**(1/2.4)-.055


def interpolate(rows, x):
    """Cubic Hermite interpolation of the authored cross-section measurements."""
    index = next((i for i in range(len(rows) - 1) if rows[i + 1][0] >= x), len(rows) - 2)
    a, b = rows[index:index + 2]
    p, q = rows[max(0, index - 1)], rows[min(len(rows) - 1, index + 2)]
    width = b[0] - a[0]
    t = max(0.0, min(1.0, (x - a[0]) / width))
    return tuple(
        (2*t**3 - 3*t*t + 1)*start + (-2*t**3 + 3*t*t)*end
        + (t**3 - 2*t*t + t) * (end - prev) * width / (b[0] - p[0])
        + (t**3 - t*t) * (following - start) * width / (q[0] - a[0])
        for start, end, prev, following in zip(a[1:], b[1:], p[1:], q[1:])
    )


def material(name, roughness, metallic=0):
    result = bpy.data.materials.new(name)
    result.use_nodes = True
    shader = result.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Metallic"].default_value = metallic
    pigment = result.node_tree.nodes.new("ShaderNodeVertexColor")
    pigment.layer_name = "Pigment"
    result.node_tree.links.new(pigment.outputs["Color"], shader.inputs["Base Color"])
    return result


class Surface:
    """One sculpted surface with baked pigment and optional rig/morph data."""

    def __init__(self):
        self.points = []
        self.faces = []

    def grid(self, rows, columns, sample, wrap=False, flip=False):
        start = len(self.points)
        for row in range(rows + 1):
            for column in range(columns if wrap else columns + 1):
                self.points.append(sample(row / rows, column / columns))
        stride = columns if wrap else columns + 1
        for row in range(rows):
            for column in range(columns):
                a = start + row * stride + column
                b = start + row * stride + (column + 1) % stride
                face = (a, b, b + stride, a + stride)
                self.faces.append(face[::-1] if flip else face)
        return start, stride

    def loft(self, rows, columns, sample):
        start, stride = self.grid(rows, columns, sample, wrap=True)
        self.faces.append(tuple(reversed(range(start, start + stride))))
        end = start + rows * stride
        self.faces.append(tuple(range(end, end + stride)))

    def disk(self, rings, columns, sample, flip=False):
        center = len(self.points)
        self.points.append(sample(0, 0))
        start = len(self.points)
        if rings == 1:
            self.points.extend(sample(1, index/columns) for index in range(columns))
        else:
            self.grid(rings - 1, columns, lambda t, u: sample(mix(1/rings, 1, t), u), wrap=True, flip=flip)
        for index in range(columns):
            face = (center, start+(index+1) % columns, start+index)
            self.faces.append(face[::-1] if flip else face)

    def torus(self, rows, columns, sample, flip=False):
        start, stride = self.grid(rows, columns, sample, wrap=True, flip=flip)
        for index in range(-stride, 0):
            self.faces[index] = tuple(start + (point-start) % (rows*stride) for point in self.faces[index])
        del self.points[start + rows*stride:]

    def build(self, name, mat, rig, bone=None, morphs=()):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata([point[0] for point in self.points], [], self.faces)
        mesh.update()
        pigment = mesh.vertex_colors.new(name="Pigment")
        for polygon in mesh.polygons:
            polygon.use_smooth = True
            for loop in polygon.loop_indices:
                data = self.points[mesh.loops[loop].vertex_index]
                pigment.data[loop].color = (*map(srgb, data[1]), 1.0)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        mesh.materials.append(mat)
        obj.parent = rig
        skin = obj.modifiers.new("Humanoid skin", "ARMATURE")
        skin.object = rig
        groups = {}
        for index, point in enumerate(self.points):
            weights = {bone: 1} if bone else point[2]
            for joint, weight in weights.items():
                if weight <= 0:
                    continue
                if joint not in groups:
                    groups[joint] = obj.vertex_groups.new(name=joint)
                groups[joint].add([index], weight, "REPLACE")
        if morphs:
            obj.shape_key_add(name="Basis")
            for label, slot in morphs:
                key = obj.shape_key_add(name=label)
                for index, point in enumerate(self.points):
                    key.data[index].co = point[slot]
        return obj


def tube(surface, rings, sides, profile, color_at, reference=(0, 1, 0), weight_at=None):
    """Sweep oval sections along a measured centreline, with rounded/closed ends."""
    def section(t, u):
        x, y, z, width, depth = interpolate(profile, t)
        before = Vector(interpolate(profile, t - 0.001)[:3])
        after = Vector(interpolate(profile, t + 0.001)[:3])
        axis = (after - before).normalized()
        across = axis.cross(Vector(reference)).normalized()
        normal = axis.cross(across)
        angle = 2 * pi * u
        xyz = Vector((x, y, z)) + across * (width * cos(angle)) + normal * (depth * sin(angle))
        pigment = color_at(t, angle)
        if weight_at:
            return xyz, pigment, weight_at(t, xyz)
        return xyz, pigment

    surface.loft(rings, sides, section)


def ring(surface, center, radius, thickness, color, major=20, minor=6, pitch=0):
    def sample(t, u):
        turn, section = -t * 2 * pi, u * 2 * pi
        x = (radius[0] + thickness * cos(section)) * cos(turn)
        z = (radius[1] + thickness * cos(section)) * sin(turn)
        y = thickness * sin(section)
        return (center[0] + x, center[1] + y*cos(pitch) - z*sin(pitch),
                center[2] + z*cos(pitch) + y*sin(pitch)), color

    surface.torus(major, minor, sample, flip=True)
