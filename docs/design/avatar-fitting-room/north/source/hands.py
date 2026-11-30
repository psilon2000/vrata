"""Sculpt welded palms with fully separated digits, then fit them to the wrists."""

import bpy
from math import exp
from mathutils import Vector

from geometry import Surface, mix, smoothstep, tint, tube
from portrait import NORTH
from wardrobe import ARMS


def hand_surface(side, palette=NORTH):
    sculpture = Surface()
    palm = [
        (0, 0, .000, -.025, .026, .018),
        (.16, 0, .000, .000, .027, .021),
        (.43, .001, .002, .032, .040, .024),
        (.72, -.001, .002, .059, .043, .023),
        (.88, -.003, .002, .082, .039, .019),
        (1, -.004, .002, .091, .031, .012),
    ]
    tube(sculpture, 12, 16, palm, lambda t, a: palette.skin)
    # Positive local X is always the thumb side. Length, spread and flex
    # vary by digit; the pinky starts lower and curls farther than the index.
    fingers = [
        (.026, .077, .085, .013, .0116, .016),
        (.002, .085, .098, .004, .0117, .018),
        (-.021, .083, .090, -.006, .0106, .025),
        (-.039, .071, .073, -.012, .0095, .034),
    ]
    for x, base, length, spread, radius, flex in fingers:
        tube(sculpture, 13, 10, [
            (0, x*.82, .002, base-.019, radius, radius),
            (.25, x, .000, base+length*.10, radius, radius*.94),
            (.49, x+spread*.63, -.001, base+length*.43, radius*.86, radius*.90),
            (.70, x+spread*.93, -flex*.39, base+length*.68, radius*.74, radius*.80),
            (.89, x+spread, -flex*.78, base+length*.90, radius*.67, radius*.68),
            (1, x+spread*.95, -flex, base+length, .002, .002),
        ], lambda t, a: palette.skin)

    tube(sculpture, 13, 12, [
        (0, .017, -.003, .011, .012, .012),
        (.30, .037, -.008, .029, .021, .018),
        (.55, .057, -.015, .054, .015, .013),
        (.77, .068, -.023, .078, .012, .011),
        (.93, .071, -.030, .098, .009, .009),
        (1, .072, -.032, .104, .002, .002),
    ], lambda t, a: palette.skin, reference=(0, 1, 0))

    mesh = bpy.data.meshes.new("Palm sculpt")
    mesh.from_pydata([point[0] for point in sculpture.points], [], sculpture.faces)
    work = bpy.data.objects.new("Palm sculpt", mesh)
    bpy.context.collection.objects.link(work)
    bpy.context.view_layer.objects.active = work
    work.select_set(True)
    mesh.remesh_voxel_size = .0026
    bpy.ops.object.voxel_remesh()
    smooth = work.modifiers.new("Soften knuckles", "SMOOTH")
    smooth.factor = .68
    smooth.iterations = 4
    bpy.ops.object.modifier_apply(modifier=smooth.name)
    decimate = work.modifiers.new("Hand triangle budget", "DECIMATE")
    work.data.calc_loop_triangles()
    decimate.ratio = min(1, 1250 / len(work.data.loop_triangles))
    bpy.ops.object.modifier_apply(modifier=decimate.name)

    _, _, wrist, direction = ARMS[side]
    axis = Vector(direction).normalized()
    depth = (Vector((0, 1, 0)) - axis*axis.y).normalized()
    across = depth.cross(axis)
    sign = 1 if side == "right" else -1
    result = Surface()
    for vertex in work.data.vertices:
        x, y, z = vertex.co
        color = tint(palette.skin, palette.shadow, .23*smoothstep(.004, .026, y))
        color = tint(color, palette.light, .40*smoothstep(-.004, -.023, y))
        color = tint(color, palette.warm, .26*smoothstep(.10, .164, z))
        if y < -.009:
            palm_length = smoothstep(.008, .031, z)*(1-smoothstep(.069, .090, z))
            thumb_pad = exp(-((x-.022)/.019)**2)*palm_length
            color = tint(color, palette.warm, .29*thumb_pad)
            crease = exp(-((z-.061 + .22*x + 6*x*x)/.0030)**2)
            crease *= smoothstep(-.038, -.024, x)*(1-smoothstep(.014, .033, x))
            color = tint(color, palette.shadow, .40*crease)
        else:
            knuckles = exp(-((z-.086-.20*x)/.009)**2)
            color = tint(color, palette.light, .24*knuckles*smoothstep(.008, .018, y))
        xyz = Vector(wrist) + sign*x*across + y*depth + z*axis
        result.points.append((xyz, color))
    result.faces = [tuple(poly.vertices if sign > 0 else reversed(poly.vertices)) for poly in work.data.polygons]
    bpy.data.objects.remove(work, do_unlink=True)
    return result
