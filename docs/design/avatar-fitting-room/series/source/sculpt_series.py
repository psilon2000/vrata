"""Save an editable series sculpture on the shared rig."""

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
from denim_and_knits import COBALT, DENIM, KNIT, denim_jacket, harbor_knit, jacket_fasteners, signal_top
from portrait_series import (
    BEACON, ORBIT, beacon_hair, beacon_head, beacon_jewelry,
    orbit_frames, orbit_hair, orbit_head, portrait,
)
from portrait_workroom import (
    CANVAS, HARBOR, SIGNAL, canvas_hair, canvas_head, canvas_whiskers, harbor_beard, harbor_hair, harbor_head,
    signal_hair, signal_head, stubble,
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


def canvas(rig, satin):
    portrait(CANVAS, canvas_head, stubble).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    canvas_whiskers().build("Short beard grain", satin, rig, "head", (("viseme-aa", 3),))
    canvas_hair().build("Raised waves and short sides", satin, rig, "head")
    denim_jacket(CANVAS).build("Denim jacket, pockets and tee", satin, rig)
    jacket_fasteners().build("Stamped jacket studs", material("Canvas · brass", .42, .50), rig)


def signal(rig, satin):
    portrait(SIGNAL, signal_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    signal_hair().build("Diagonal fringe and cropped side", satin, rig, "head")
    signal_top(SIGNAL).build("Funnel neck and shaped torso", satin, rig)


def harbor(rig, satin):
    portrait(HARBOR, harbor_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    harbor_hair().build("Slicked silver hair", satin, rig, "head")
    harbor_beard().build("Beard and moustache", satin, rig, "head", (("viseme-aa", 3),))
    harbor_knit(HARBOR).build("Rolled-rib fisherman knit", satin, rig)


def main():
    name, output = sys.argv[sys.argv.index("--")+1:]
    preset, palette, fabric, sculpt = {
        "orbit": ("preset-02", ORBIT, ORBIT_CLOTH, orbit),
        "beacon": ("preset-03", BEACON, BEACON_CLOTH, beacon),
        "canvas": ("preset-04", CANVAS, DENIM, canvas),
        "signal": ("preset-05", SIGNAL, COBALT, signal),
        "harbor": ("preset-06", HARBOR, KNIT, harbor),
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
