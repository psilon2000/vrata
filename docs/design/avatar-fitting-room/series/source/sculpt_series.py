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
from collection_clothing import CARDIGAN, LINEN, POPLIN, TWILL, current_overshirt, pulse_shirt, studio_coat, summit_cardigan
from denim_and_knits import COBALT, DENIM, KNIT, denim_jacket, harbor_knit, jacket_fasteners, signal_top
from portrait_collection import (
    CURRENT, PULSE, STUDIO, SUMMIT, current_hair, current_head, earrings,
    pulse_hair, pulse_head, studio_hair, studio_head, summit_hair, summit_head,
)
from portrait_series import (
    BEACON, ORBIT, beacon_hair, beacon_head, beacon_jewelry, orbit_frames, orbit_hair, orbit_head, pigments, portrait,
)
from portrait_workroom import (
    CANVAS, HARBOR, SIGNAL, canvas_hair, canvas_head, canvas_whiskers, harbor_beard, harbor_hair, harbor_head,
    shaped_beard, signal_hair, signal_head, stubble,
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


def pulse(rig, satin):
    portrait(PULSE, pulse_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    pulse_hair().build("Short layered ringlets", satin, rig, "head")
    earrings(.139, -.023, 1.545, .010, .017).build("Gold hoops", material("Pulse · brass", .31, .65), rig, "head")
    pulse_shirt(PULSE).build("Collared coral poplin", satin, rig)


def studio(rig, satin):
    portrait(STUDIO, studio_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    studio_hair().build("Copper waves", satin, rig, "head")
    studio_coat(STUDIO).build("Patterned scarf, coat and wool shirt", satin, rig)


def summit(rig, satin):
    portrait(SUMMIT, summit_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    summit_hair().build("Short silver side sweep", satin, rig, "head")
    earrings(.132, -.025, 1.548, .0065, .012).build("Gold earrings", material("Summit · brass", .31, .65), rig, "head")
    summit_cardigan(SUMMIT).build("Ribbed cardigan and cream top", satin, rig)


def current(rig, satin):
    portrait(CURRENT, current_head).build("Face", satin, rig, "head", (("blink", 2), ("viseme-aa", 3)))
    current_hair().build("Side locks and gathered nape", satin, rig, "head")
    shaped_beard(CURRENT, current_head, pigments("261B22", "543529", "825745"),
                 chin_length=.006, depth=.006, taper=.014).build(
                     "Short shaped beard and moustache", satin, rig, "head", (("viseme-aa", 3),))
    current_overshirt(CURRENT).build("Open linen overshirt and cotton crewneck", satin, rig)


def main():
    name, output = sys.argv[sys.argv.index("--")+1:]
    preset, palette, fabric, sculpt = {
        "orbit": ("preset-02", ORBIT, ORBIT_CLOTH, orbit),
        "beacon": ("preset-03", BEACON, BEACON_CLOTH, beacon),
        "canvas": ("preset-04", CANVAS, DENIM, canvas),
        "signal": ("preset-05", SIGNAL, COBALT, signal),
        "harbor": ("preset-06", HARBOR, KNIT, harbor),
        "pulse": ("preset-07", PULSE, POPLIN, pulse),
        "studio": ("preset-08", STUDIO, TWILL, studio),
        "summit": ("preset-09", SUMMIT, CARDIGAN, summit),
        "current": ("preset-10", CURRENT, LINEN, current),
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
