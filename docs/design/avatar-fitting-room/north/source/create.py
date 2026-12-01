"""Sculpt North and save its editable Blender source using the pinned Blender."""

import sys
from pathlib import Path

import bpy
from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from geometry import material
from hands import hand_surface
from portrait import earrings, face_surface, hair_surface
from wardrobe import ARMS, body_surfaces, necklace, sleeve_surface


def make_rig(preset="preset-01"):
    skeleton = bpy.data.armatures.new("humanoid-v1")
    rig = bpy.data.objects.new("humanoid-v1", skeleton)
    bpy.context.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    rig.select_set(True)
    rig.show_in_front = True
    rig["rig"] = "humanoid-v1"
    rig["preset"] = preset
    bpy.ops.object.mode_set(mode="EDIT")

    def add(name, start, end, parent=None):
        bone = skeleton.edit_bones.new(name)
        bone.head, bone.tail = start, end
        if parent:
            bone.parent = skeleton.edit_bones[parent]

    add("root", (0, 0, 0), (0, 0, .17))
    add("spine", (0, 0, .92), (0, 0, 1.16), "root")
    add("chest", (0, 0, 1.16), (0, 0, 1.323), "spine")
    add("neck", (0, 0, 1.323), (0, 0, 1.470), "chest")
    add("head", (0, 0, 1.470), (0, 0, 1.725), "neck")
    for side, (shoulder, elbow, wrist, direction) in ARMS.items():
        add(f"upper_arm.{side}", shoulder, elbow, "chest")
        add(f"forearm.{side}", elbow, wrist, f"upper_arm.{side}")
        add(f"hand.{side}", wrist, Vector(wrist)+.14*Vector(direction).normalized(), f"forearm.{side}")
    bpy.ops.object.mode_set(mode="OBJECT")
    rig.select_set(False)
    return rig


def animate_idle(rig):
    for name, axis, amplitude in [("chest", 0, .012), ("head", 1, .023),
                                  ("forearm.right", 0, .016), ("hand.right", 1, .028)]:
        bone = rig.pose.bones[name]
        bone.rotation_mode = "XYZ"
        for frame, phase in [(1, 0), (25, 1), (49, 0), (73, -.65), (97, 0)]:
            bone.rotation_euler[axis] = amplitude*phase
            bone.keyframe_insert(data_path="rotation_euler", frame=frame, group=name)
    rig.animation_data.action.name = "idle"


def main():
    blend = Path(sys.argv[sys.argv.index("--")+1])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    rig = make_rig()
    satin = material("North · pigments", .64)
    brass = material("North · warm brass", .30, .68)
    face_surface().build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    hair_surface().build("Bob and silver forelock", satin, rig, "head")
    earrings().build("Hoops", brass, rig, "head")
    necklace().build("Collar chain", brass, rig)
    body_surfaces().build("Tailored jacket, top and neck", satin, rig)
    for side in ARMS:
        sleeve_surface(side).build(f"Sleeve.{side}", satin, rig)
        sleeve_surface(side, cuff_only=True).build(f"Cuff.{side}", satin, rig, f"forearm.{side}")
        hand_surface(side).build(f"Palm.{side}", satin, rig, f"hand.{side}")
    animate_idle(rig)
    scene = bpy.context.scene
    scene.render.fps = 24
    scene.frame_end = 97
    scene.frame_set(1)
    bpy.context.view_layer.objects.active = rig
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(blend), compress=True)


if __name__ == "__main__":
    main()
