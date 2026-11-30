"""Export the saved Blender source without running the sculpting code."""

import sys
from pathlib import Path

import bpy


def main():
    if bpy.app.version != (3, 1, 2) or bpy.app.build_hash != b"cc66d1020c3b":
        raise RuntimeError("Avatar export is locked to Blender 3.1.2 (cc66d1020c3b)")
    output = Path(sys.argv[sys.argv.index("--")+1])
    # Parenting makes the editable Blend easier to navigate. In glTF, skinning
    # follows the joints, so parent the meshes to the scene instead. Keep the
    # armature modifier and each mesh's bind transform.
    for obj in bpy.context.scene.objects:
        if obj.type == "MESH" and obj.parent and obj.parent.type == "ARMATURE":
            world = obj.matrix_world.copy()
            obj.parent = None
            obj.matrix_world = world
    bpy.ops.export_scene.gltf(
        filepath=str(output),
        export_format="GLB",
        export_yup=True,
        export_extras=True,
        export_cameras=False,
        export_lights=False,
        export_nla_strips=True,
    )


if __name__ == "__main__":
    main()
