"""Save a complete, editable Orbit or Beacon sculpture on the shared rig."""

import sys
from pathlib import Path

import bpy

sys.dont_write_bytecode = True
here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
sys.path.insert(0, str(here.parent.parent / "north" / "source"))

from create import animate_idle, make_rig
from geometry import material
from hands import hand_surface
from wardrobe import ARMS, sleeve_surface

from clothing import BEACON_CLOTH, ORBIT_CLOTH, beacon_top, orbit_shirt
from portrait_series import (
    BEACON, ORBIT, beacon_hair, beacon_head, beacon_jewelry,
    orbit_frames, orbit_hair, orbit_head, portrait,
)


def orbit(rig, satin):
    portrait(ORBIT, orbit_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    orbit_hair().build("Tapered coils and undercut", satin, rig, "head")
    orbit_frames().build("Acetate frames", material("Orbit · polished acetate", .27), rig, "head")
    orbit_shirt(ORBIT).build("Overshirt, tee and neck", satin, rig)


def beacon(rig, satin):
    portrait(BEACON, beacon_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    beacon_hair().build("Swept crown, bun and wisps", satin, rig, "head")
    beacon_jewelry().build("Bun band and earrings", material("Beacon · warm brass", .31, .65), rig, "head")
    beacon_top(BEACON).build("Bias wrap and neck", satin, rig)


def main():
    name, output = sys.argv[sys.argv.index("--")+1:]
    preset, palette, fabric, sculpt = {
        "orbit": ("preset-02", ORBIT, ORBIT_CLOTH, orbit),
        "beacon": ("preset-03", BEACON, BEACON_CLOTH, beacon),
    }[name]
    bpy.ops.wm.read_factory_settings(use_empty=True)
    rig = make_rig(preset)
    satin = material(f"{name.title()} · pigments", .65)
    sculpt(rig, satin)
    for side in ARMS:
        sleeve_surface(side, seam=fabric[0], twill=fabric[1]).build(f"Sleeve.{side}", satin, rig)
        sleeve_surface(side, cuff_only=True, seam=fabric[0], twill=fabric[1]).build(
            f"Cuff.{side}", satin, rig, f"forearm.{side}")
        hand_surface(side, palette).build(f"Palm.{side}", satin, rig, f"hand.{side}")
    animate_idle(rig)
    scene = bpy.context.scene
    scene.render.fps = 24
    scene.frame_end = 97
    scene.frame_set(1)
    bpy.context.view_layer.objects.active = rig
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=output, compress=True)


if __name__ == "__main__":
    main()
