"""Distinct facial anatomy, swept hair and facial hair for Canvas, Signal and Harbor."""

from math import cos, pi, sin
from random import Random

from geometry import Surface, colour, interpolate, mix, smoothstep, tint, tube
from portrait import FacePalette, face_y, feature, gaussian, jaw, skull_point, skin_tone
from portrait_series import pigments, scalp


CANVAS = FacePalette(
    *pigments("DC9672", "CD7259", "9B5847", "ECB28D"),
    lids=pigments("BE816C", "DDA185"), ink=colour("694336"),
    brows=pigments("48312B", "74574B"),
    lips=pigments("AB604D", "CD8870", "81493D", "E3A28D"),
    brow_arch=.010, brow_thickness=.022, brow_height=1.703, eyeliner=.45,
    eye_span=.94, eye_opening=.88, eye_rise=.003, eye_spacing=.073,
    lip_width=.064, lip_thickness=.66, smile_corner=.017,
)
SIGNAL = FacePalette(
    *pigments("E1A074", "D98062", "A65A46", "F0BA92"),
    lids=pigments("B97C63", "DFA37C"), ink=colour("352225"),
    brows=pigments("242029", "544254"),
    lips=pigments("B46D57", "D58F74", "935244", "E4AC8F"),
    brow_arch=.016, brow_thickness=.018, brow_height=1.696, eyeliner=1.03,
    eye_span=1.04, eye_opening=.88, eye_rise=.014, eye_spacing=.071,
    lip_width=.053, lip_thickness=.72, smile_corner=.021,
)
HARBOR = FacePalette(
    *pigments("BC7C56", "B96A4D", "8D513C", "D4996B"),
    lids=pigments("A56B54", "C48B66"), ink=colour("654334"),
    brows=pigments("4B3934", "927767"),
    lips=pigments("A26953", "BF8269", "77473C", "D89B7A"),
    brow_arch=.007, brow_thickness=.024, brow_height=1.700, eyeliner=.37,
    eye_span=.88, eye_opening=.86, eye_rise=.002, eye_spacing=.074,
    lip_width=.062, lip_thickness=.61, smile_corner=.016,
)


def canvas_head(point):
    x, y, z = point
    front = smoothstep(-.046, -.135, y)
    jawline = gaussian(z-1.521, .059)
    cheek = gaussian(z-1.603, .047)
    nose = gaussian(x, .038)*gaussian(z-1.598, .024)*front
    eyes = gaussian(z-1.648, .043)*front
    width = 1.01+.19*jawline+.085*cheek
    y = y*1.033 - .017*nose - .009*jawline*front
    z += .007*cheek - .018*gaussian(z-1.468, .042)
    z += eyes*(.13*(abs(x)-.072) - .22*(point[2]-1.652))
    return x*width, y, z


def signal_head(point):
    x, y, z = point
    front = smoothstep(-.066, -.134, y)
    eyes = gaussian(z-1.652, .039)*front
    jawline = gaussian(z-1.481, .064)
    cheek = gaussian(z-1.609, .046)
    nose = gaussian(x, .025)*gaussian(z-1.592, .033)*front
    width = .968-.11*jawline+.10*cheek
    y = y*.93 + .017*nose - .009*cheek*gaussian(abs(x)-.110, .028)*front
    z += .012*gaussian(z-1.791, .077) - .006*jawline
    z += eyes*(.29*(abs(x)-.072) + .095*(point[2]-1.650))
    return x*width, y, z


def harbor_head(point):
    x, y, z = point
    front = smoothstep(-.057, -.127, y)
    jawline = gaussian(z-1.502, .080)
    temples = gaussian(z-1.730, .079)
    nose = gaussian(x, .038)*gaussian(z-1.607, .033)*front
    eyes = gaussian(z-1.654, .042)*front
    width = 1+.12*jawline+.035*temples
    y = y*1.065 - .012*nose - .012*gaussian(z-1.696, .027)*front
    z += .012*gaussian(z-1.788, .093) - .019*jawline
    z += eyes*(-.16*(abs(x)-.066) - .25*(point[2]-1.652))
    return x*width, y, z


def stubble(point, angle, skin):
    x, _, z = point
    upper = interpolate([(0, 1.521), (.52, 1.541), (.84, 1.578),
                         (1.23, 1.603), (1.57, 1.638), (pi, 1.455)], abs(angle))[0]
    growth = smoothstep(upper+.017, upper-.019, z)*smoothstep(1.82, 1.32, abs(angle))
    speckle = cos(173*x-77*z)*sin(228*z+115*x)
    shadow, ash = pigments("51372F", "967867")
    return tint(skin, tint(shadow, ash, .44+.24*speckle), growth*(.66+.12*speckle))


def canvas_whiskers():
    """Close-range brush marks over the stubble pigment, conformed to the jaw."""
    whiskers = Surface()
    rng = Random(406)
    dark, rust = pigments("705145", "A37056")
    for index in range(196):
        angle = rng.uniform(-1.57, 1.57)
        upper = 1.505 + .111*smoothstep(.38, 1.57, abs(angle))
        z = rng.uniform(1.47+.077*smoothstep(.56, 1.57, abs(angle)), upper)
        length = rng.uniform(.0018, .0047)
        width = rng.uniform(.0028, .007)
        dye = tint(dark, rust, rng.uniform(.32, .92))
        for da, dz in [(-width, 0), (width, .14*length), (.01*sin(angle), length)]:
            x, y, height = skull_point(z+dz, angle+da)
            point = x+.002*sin(angle), y-.0025, height
            speech = jaw(point) if cos(angle) > .45 else point
            whiskers.points.append(feature(canvas_head(point), dye, speaking=canvas_head(speech)))
        i = index*3
        whiskers.faces.append((i, i+1, i+2))
    return whiskers


def swept_cap(hair, line, size, palette, lift, sweep, ribs, sections):
    dark, mid, light = palette

    def flow(a, t):
        wave = cos(ribs*a-5.5*t+1.3*sin(3*a))
        front = gaussian(a+.34, 1.19)
        return a+sweep*(1-t)**1.5*front, (.0037*wave+lift*front)*sin(pi*t)**.7

    def pigment(a, t, ridge):
        strand = cos(ribs*a-5.5*t+1.3*sin(3*a))
        return tint(tint(dark, mid, .47+.24*strand), light, min(.44, max(0, 10*ridge)))

    scalp(hair, line, size[:2], size[2], (.016, 1.674), flow, pigment, sections)


def canvas_hair():
    hair = Surface()
    dark, wood, shine = pigments("2C2428", "765649", "C09A80")
    swept_cap(hair, lambda a: interpolate([
        (0, .99), (.48, 1.01), (1, 1.18), (1.52, 1.44), (2, 1.94), (pi, 2.18),
    ], abs(a))[0]-.15*gaussian(a-.52, .48),
        (.174, .175, .217), (dark, wood, shine), .022, -.19, 27, (13, 38))

    # Raised, offset waves dip into the cap at both ends; ridging on the cap joins the quiff to the sides.
    for index in range(7):
        x = -.105 + .035*index
        lift = .031*gaussian(index-2.0, 2.7)
        root_z = 1.794 + .043*gaussian(x, .106)
        tube(hair, 9, 6, [
            (0, x+.021, -.109, root_z-.037, .006, .005),
            (.20, x-.018, -.126, root_z-.008, .022, .018),
            (.42, x-.039, -.102, root_z+.030+lift, .027, .025),
            (.64, x-.013, -.050, root_z+.044+lift, .031, .023),
            (.84, x+.028, .024, root_z+.032, .025, .018),
            (1, x+.036, .084, root_z+.002, .009, .008),
        ], lambda t, a: tint(tint(dark, wood, .69+.21*cos(a)), shine, .34*sin(pi*t)**2), reference=(0, 0, 1))
    return hair


def signal_hair():
    hair = Surface()
    dark, blue, shine = pigments("191824", "343B56", "6E7191")
    swept_cap(hair, lambda a: interpolate([
        (-pi, 2.19), (-2.04, 2.04), (-1.51, 1.43), (-1.01, 1.43), (-.47, 1.13),
        (.21, .84), (.63, .98), (1.15, 1.20), (1.58, 1.29), (2.1, 1.85), (pi, 2.19),
    ], a)[0], (.171, .169, .234), (dark, blue, shine), .028, .43, 26, (14, 45))

    for index, (end_x, end_z) in enumerate([(-.178, 1.498), (-.197, 1.549),
                                            (-.202, 1.606), (-.211, 1.667), (-.201, 1.711)]):
        # Each blade crosses the forehead at a different height. The longest
        # ends outside the cheek, clear of the eye and lids.
        tube(hair, 13, 6, [
            (0, .110+.006*index, -.052+.009*index, 1.804, .008, .007),
            (.22, .039+.009*index, -.125+.006*index, 1.886+.008*index, .021, .018),
            (.45, -.059+.003*index, -.145+.003*index, 1.822+.018*index, .027, .015),
            (.67, -.127-.006*index, -.135+.005*index, 1.732+.024*index, .025, .009),
            (.87, end_x+.020, -.104+.010*index, end_z+.060, .014, .006),
            (1, end_x, -.087+.015*index, end_z, .001, .001),
        ], lambda t, a: tint(tint(dark, blue, .63+.22*cos(a)), shine, .16*sin(pi*t)**2), reference=(0, 1, 0))
    return hair


def harbor_hair():
    hair = Surface()
    swept_cap(hair, lambda a: interpolate([
        (0, .96), (.47, 1.01), (1.03, 1.13), (1.48, 1.37), (1.94, 1.90), (pi, 2.11),
    ], abs(a))[0]-.21*gaussian(a-.71, .31),
        (.175, .183, .222), pigments("453D3D", "8C7F77", "D1C1AF"), .028, .48, 33, (17, 54))
    return hair


def harbor_beard():
    return shaped_beard(HARBOR, harbor_head, pigments("352C2C", "6F6663", "C3BAB2"),
                        chin_length=.025, depth=.017, taper=0)


def shaped_beard(palette, shape, hair, chin_length, depth, taper):
    beard = Surface()
    roots, grey, silver = hair

    def chin(t, u):
        angle = mix(-1.73, 1.73, u)
        side = abs(angle)
        lower = 1.453+.151*smoothstep(.47, 1.83, side)+taper*smoothstep(.52, 1.81, side)
        upper = interpolate([(0, 1.513), (.47, 1.523), (.68, 1.550),
                             (.92, 1.588), (1.35, 1.629), (1.73, 1.656)], side)[0]
        z = mix(lower, upper, t)
        x, y, _ = skull_point(z, angle)
        strand = cos(33*angle + 11*t + 1.6*sin(8*angle))
        volume = (depth+.004*strand)*sin(pi*t)**.65*(1-smoothstep(1.37, 1.73, side))
        point = (x+(.002+volume*.65)*sin(angle), y-(.0025+volume)*cos(angle),
                 z-chin_length*gaussian(t-.16, .29)*gaussian(angle, .9))
        # Open the beard line with the falling lip, including on the way from
        # the centre of the chin to the corners. The moustache stays above it.
        speech = jaw(point)
        mouth = smoothstep(.073, .023, abs(x))
        speech = (*speech[:2], speech[2]-.015*mouth*smoothstep(.45, 1, t))
        streak = gaussian(side-.58, .18) + .27*gaussian(angle, .45)
        pigment = tint(tint(roots, grey, .53+.28*strand), silver,
                       (.35+.27*streak+.11*strand)*smoothstep(.97, .22, t))
        pigment = tint(pigment, skin_tone(x, z, palette), max(.53*smoothstep(.76, 1, t), smoothstep(1.57, 1.73, side)))
        return feature(point, pigment, speaking=speech)

    beard.grid(8, 46, chin)
    for side in (-1, 1):
        def moustache(t, u):
            x = side*mix(.002, .078, u)
            lip_edge = 1.554 + .009*sin(pi*u*.82) - .020*smoothstep(.71, 1, u)
            z = lip_edge + t*(.004+.011*sin(pi*u*.89))
            relief = .0028+.004*sin(pi*t)*sin(pi*u*.94)
            dye = tint(roots, grey, .38+.24*cos(56*u+4*t)+.19*t)
            dye = tint(dye, skin_tone(x, z, palette), max(.42*smoothstep(.74, 1, t), .54*smoothstep(.86, 1, u)))
            return feature((x, face_y(x, z)-relief, z), dye)

        beard.grid(3, 13, moustache, flip=side < 0)
    beard.points = [(shape(p), dye, shape(blink), shape(speech))
                    for p, dye, blink, speech in beard.points]
    return beard
