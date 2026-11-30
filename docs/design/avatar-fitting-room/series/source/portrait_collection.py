"""Pulse, Studio, Summit and Current: individual facial proportions and hair."""

from math import cos, pi, sin
from random import Random

from mathutils import Vector

from geometry import Surface, colour, interpolate, ring, smoothstep, tint, tube
from portrait import FacePalette, gaussian
from portrait_series import pigments, scalp
from portrait_workroom import swept_cap


PULSE = FacePalette(
    *pigments("AF633D", "C15741", "763C2F", "D89461"),
    lids=pigments("894634", "B86E50"), ink=colour("2F2026"),
    brows=pigments("332326", "65423B"),
    lips=pigments("924637", "BB6451", "662F27", "D2876E"),
    brow_arch=.020, brow_thickness=.019, brow_height=1.703, eyeliner=.93,
    eye_span=1.07, eye_opening=1.09, eye_rise=.012, eye_spacing=.073,
    lip_width=.062, lip_thickness=.91, smile_corner=.020,
)
STUDIO = FacePalette(
    *pigments("E0A07A", "D58265", "A3634D", "F1B993"),
    lids=pigments("C0856C", "E3A27D"), ink=colour("73493A"),
    brows=pigments("884226", "AC673F"),
    lips=pigments("AC6955", "D38C70", "854B3C", "E4A78D"),
    brow_arch=.012, brow_thickness=.021, brow_height=1.696, eyeliner=.38,
    eye_span=.93, eye_opening=.89, eye_rise=.004, eye_spacing=.071,
    lip_width=.063, lip_thickness=.61, smile_corner=.023,
)
SUMMIT = FacePalette(
    *pigments("E8AE91", "DC8C7A", "AB6F62", "F7C9A8"),
    lids=pigments("BA7F76", "E8AC94"), ink=colour("503039"),
    brows=pigments("675859", "998587"),
    lips=pigments("BD695D", "E2887D", "944E50", "F2B2A0"),
    brow_arch=.014, brow_thickness=.015, brow_height=1.703, eyeliner=.74,
    eye_span=.99, eye_opening=.90, eye_rise=.016, eye_spacing=.071,
    lip_width=.059, lip_thickness=.77, smile_corner=.021,
)
CURRENT = FacePalette(
    *pigments("C5885E", "BD6B50", "88513E", "E1A574"),
    lids=pigments("975E48", "CE916B"), ink=colour("52332C"),
    brows=pigments("302329", "67443C"),
    lips=pigments("A7634F", "C78368", "764134", "DE9D7A"),
    brow_arch=.009, brow_thickness=.024, brow_height=1.707, eyeliner=.52,
    eye_span=.92, eye_opening=.93, eye_rise=.008, eye_spacing=.077,
    lip_width=.066, lip_thickness=.67, smile_corner=.023,
)


def pulse_head(point):
    x, y, z = point
    front = smoothstep(-.063, -.131, y)
    cheeks = gaussian(z-1.591, .054)
    chin = gaussian(z-1.480, .043)
    nose = gaussian(x, .044)*gaussian(z-1.604, .031)*front
    eyes = gaussian(z-1.653, .042)*front
    return (
        x*(.993+.125*cheeks-.089*chin+.080*nose),
        .951*y+.014*nose-.012*cheeks*gaussian(abs(x)-.096, .042)*front,
        z+.011*chin+eyes*(.21*(abs(x)-.065)+.04*(point[2]-1.651)),
    )


def studio_head(point):
    x, y, z = point
    front = smoothstep(-.060, -.132, y)
    jaw = gaussian(z-1.523, .061)
    chin = gaussian(z-1.472, .042)
    nose = gaussian(x, .035)*gaussian(z-1.596, .023)*front
    eyes = gaussian(z-1.655, .045)*front
    return (
        x*(1.010+.103*jaw-.056*gaussian(z-1.713, .062)),
        1.011*y-.011*nose-.006*chin*front,
        z-.015*chin+eyes*(-.19*(abs(x)-.065)+.02*(point[2]-1.650)),
    )


def summit_head(point):
    x, y, z = point
    front = smoothstep(-.065, -.127, y)
    chin = gaussian(z-1.480, .051)
    cheeks = gaussian(z-1.613, .039)
    nose = gaussian(x, .037)*gaussian(z-1.609, .036)*front
    eyes = gaussian(z-1.651, .041)*front
    return (
        x*(.963-.097*chin+.081*cheeks),
        .943*y+.013*nose-.010*cheeks*gaussian(abs(x)-.105, .036)*front,
        z+.018*chin-.021*gaussian(z-1.788, .080)+eyes*(.26*(abs(x)-.075)-.18*(point[2]-1.651)),
    )


def current_head(point):
    x, y, z = point
    front = smoothstep(-.062, -.133, y)
    jaw = gaussian(z-1.492, .062)
    bridge = gaussian(x, .031)*gaussian(z-1.622, .041)*front
    eyes = gaussian(z-1.650, .040)*front
    return (
        x*(.984+.069*jaw+.035*gaussian(z-1.724, .071)),
        1.030*y-.019*bridge-.015*jaw*front,
        z-.026*jaw+.012*gaussian(z-1.775, .076)+eyes*(.10*(abs(x)-.066)-.16*(point[2]-1.653)),
    )


def pulse_hair():
    hair = Surface()
    black, chestnut, bronze = pigments("23191D", "593328", "946549")

    def hairline(angle):
        perimeter = interpolate([(0, .88), (.47, .91), (.88, 1.13), (1.43, 1.48),
                                 (1.66, 1.76), (2.1, 2.09), (pi, 2.27)], abs(angle))[0]
        return perimeter + .020*cos(13*angle+.71)

    def flow(angle, t):
        relief = .008*cos(16*angle-9*t)*sin(pi*t*.84)**.65
        return angle, relief

    center = (0, .026, 1.651)
    widths = (.201, .191, .249)
    scalp(hair, hairline, widths[:2], widths[2], center[1:], flow,
          lambda a, t, r: tint(black, chestnut, .43+.08*cos(11*a-15*t)+16*r), (9, 34))
    rng = Random(710)
    for latitude, count, arc, azimuth in [
        (.27, 5, 2*pi, .3), (.58, 9, 2*pi, .13), (.88, 12, 2*pi, .2),
        (1.22, 9, 4.22, pi), (1.54, 7, 3.74, pi), (1.86, 5, 2.38, pi),
    ]:
        for index in range(count):
            angle = azimuth+arc*(index/count-.5)
            phi = latitude+rng.uniform(-.063, .063)
            normal = Vector((sin(phi)*sin(angle), -sin(phi)*cos(angle), cos(phi)))
            across = Vector((cos(angle), sin(angle), 0))
            along = normal.cross(across)
            root = Vector(tuple(c+d*n for c, d, n in zip(center, widths, normal)))
            radius, phase = rng.uniform(.025, .038), rng.uniform(-pi, pi)
            sections = []
            for t, rise, size, breadth in [
                (0, -.022, 1, .011), (.19, .008, .97, .021), (.41, .021, .78, .023),
                (.63, .028, .63, .019), (.83, .025, .46, .016), (1, .010, .24, .006),
            ]:
                turn = phase+1.60*pi*t
                point = root+normal*rise+radius*size*(across*cos(turn)+along*sin(turn))
                sections.append((t, *point, breadth, .86*breadth))
            shade = rng.uniform(.36, .67)
            tube(hair, 5, 6, sections, lambda t, a: tint(
                tint(black, chestnut, shade+.22*cos(a)), bronze, .19*sin(pi*t)**2), reference=normal)
    return hair


def studio_hair():
    hair = Surface()
    umber, copper, glint = pigments("552B23", "AA4F2A", "E09357")
    swept_cap(hair, lambda a: interpolate([
        (-pi, 2.13), (-1.81, 1.53), (-1.1, 1.04), (-.44, .93), (.22, .94),
        (.78, 1.09), (1.36, 1.30), (2.0, 1.95), (pi, 2.13),
    ], a)[0], (.177, .176, .220), (umber, copper, glint), .026, -.38, 23, (12, 41))

    for index in range(7):
        shift = .027*index
        lift = .022*gaussian(index-3.2, 2.65)
        roll = sin(index*.94)
        tube(hair, 10, 7, [
            (0, -.116+shift, .077, 1.786, .008, .007),
            (.20, -.135+shift, .018, 1.836+lift, .024, .018),
            (.43, -.116+shift, -.059, 1.866+lift+.015*roll, .031, .024),
            (.63, -.073+shift, -.103, 1.862+lift+.008*roll, .032, .024),
            (.82, -.089+shift, -.139+.016*abs(roll), 1.818+lift, .024, .016),
            (1, -.117+shift, -.111-.012*roll, 1.759+.026*gaussian(index-3.8, 1.9), .004, .004),
        ], lambda t, a: tint(tint(umber, copper, .64+.20*cos(2*a)), glint, .22*sin(pi*t)**2),
            reference=(0, 0, 1))
    return hair


def summit_hair():
    hair = Surface()
    slate, grey, silver = pigments("48424D", "9A94A1", "DED5CE")
    swept_cap(hair, lambda a: interpolate([
        (-pi, 2.21), (-1.95, 1.91), (-1.55, 1.57), (-.97, 1.22), (-.33, .99),
        (.22, .95), (.64, 1.02), (1.30, 1.41), (1.78, 1.91), (pi, 2.21),
    ], a)[0], (.170, .170, .203), (slate, grey, silver), .014, -.32, 28, (14, 42))
    for index in range(5):
        shift = .029*index
        tube(hair, 10, 7, [
            (0, .066+shift*.55, .004+.022*index, 1.817, .008, .006),
            (.24, .062+shift*.37, -.057+.016*index, 1.848+.003*index, .023, .016),
            (.50, -.021+shift*.42, -.114+.011*index, 1.837+.010*index, .028, .018),
            (.72, -.098+shift*.16, -.122+.012*index, 1.785+.018*index, .022, .015),
            (.90, -.140-.005*index, -.080+.017*index, 1.734+.012*index, .013, .009),
            (1, -.149-.003*index, -.017+.018*index, 1.705+.010*index, .002, .002),
        ], lambda t, a: tint(tint(slate, grey, .66+.20*cos(2*a)), silver, .31*sin(pi*t)**2),
            reference=(0, 1, 0))
    return hair


def current_hair():
    hair = Surface()
    black, wood, shine = pigments("241B21", "542F27", "885B49")
    swept_cap(hair, lambda a: interpolate([
        (-pi, 2.23), (-2.01, 2.07), (-1.45, 1.59), (-.88, 1.16), (-.24, .78),
        (.39, .87), (.92, 1.09), (1.63, 1.71), (2.27, 2.11), (pi, 2.23),
    ], a)[0], (.179, .180, .235), (black, wood, shine), .020, .44, 26, (13, 42))

    def dye(t, angle):
        return tint(tint(black, wood, .56+.26*cos(2*angle+3*t)), shine, .19*sin(pi*t)**2)

    # The side lock is separate from the gathered mass, but grows out of the part.
    for index in range(3):
        shift = .012*index
        tube(hair, 16, 6, [
            (0, .079, -.040+shift, 1.848, .006, .005),
            (.22, -.043, -.121+shift, 1.878+.007*index, .022, .017),
            (.43, -.151-shift*.72, -.106+shift, 1.775, .027, .014),
            (.61, -.169-shift, -.104+shift, 1.651, .019, .011),
            (.79, -.169-shift, -.084+shift, 1.562+.016*index, .014, .008),
            (1, -.208-shift, -.067+shift, 1.457+.047*index, .002, .002),
        ], dye)

    # Short folded tail: the tie sits at the nape, above the open collar.
    for index in range(5):
        shift = .018*index
        tube(hair, 10, 6, [
            (0, .020+shift*.78, .151, 1.673+shift*.29, .009, .008),
            (.24, .067+shift*.43, .180, 1.608+shift*.21, .020, .017),
            (.48, .093+shift*.69, .205, 1.565+shift*.13, .025, .021),
            (.72, .110+shift*.51, .187, 1.506+shift*.31, .021, .016),
            (1, .137+shift*.50, .149, 1.471+shift*.37, .004, .004),
        ], dye, reference=(1, 0, 0))

    def tie(t, u):
        angle, cross = 2*pi*t, 2*pi*u
        return (.080+(.048+.005*cos(cross))*cos(angle),
                .182+(.031+.005*cos(cross))*sin(angle),
                1.617+.005*sin(cross)-.31*(.031*sin(angle))), black

    hair.torus(18, 6, tie)
    return hair


def earrings(center_x, center_y, center_z, width, height):
    jewelry = Surface()
    for side in (-1, 1):
        ring(jewelry, (side*center_x, center_y, center_z), (width, height),
             .0032, colour("E6A852"), 14, 5, pitch=.24)
    return jewelry
