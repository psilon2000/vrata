"""Orbit and Beacon: anatomical proportions, hair and fitted head accessories."""

from math import cos, pi, sin
from random import Random

from mathutils import Vector

from geometry import Surface, colour, interpolate, mix, ring, smoothstep, tint, tube
from portrait import FacePalette, face_surface, gaussian


def pigments(*codes):
    return tuple(map(colour, codes))


ORBIT = FacePalette(
    *pigments("D8996B", "C77956", "975940", "EDB181"),
    lids=pigments("BC8267", "DBA179"), ink=colour("694535"),
    brows=pigments("332724", "614133"),
    lips=pigments("AA6952", "C98265", "884C3A", "DA9B7C"),
    brow_arch=.009, brow_thickness=.023, brow_height=1.708, eyeliner=.28,
    eye_span=.93, eye_opening=1.02, eye_rise=.003, eye_spacing=.075,
    lip_width=.057, lip_thickness=.67, smile_corner=.019,
)

BEACON = FacePalette(
    *pigments("AD603A", "B84E38", "6C3629", "CA7A47"),
    lids=pigments("824337", "AC6344"), ink=colour("261A22"),
    brows=pigments("291E23", "563B40"),
    lips=pigments("803526", "AB5637", "612B24", "C47851"),
    brow_arch=.012, brow_thickness=.017, eyeliner=1.08,
    eye_span=1.04, eye_opening=.91, eye_rise=.015, eye_spacing=.070,
    lip_width=.052, lip_thickness=1.05, smile_corner=.011,
)


def orbit_head(point):
    x, y, z = point
    jaw, forehead = gaussian(z-1.524, .070), gaussian(z-1.747, .08)
    frontal = smoothstep(-.072, -.126, y)
    eyes = gaussian(z-1.655, .039)*frontal
    smile = gaussian(z-1.539, .036)*frontal
    width = 1 + .19*jaw - .025*forehead + .13*smile*gaussian(x, .093)
    tip = gaussian(x, .04)*gaussian(z-1.602, .03)*frontal
    y = y*1.025 - .010*tip - .011*jaw*frontal
    z += .014*gaussian(z-1.53, .089) - .022*gaussian(z-1.466, .049)
    z += eyes*(.14*(point[2]-1.653) - .11*(abs(x)-.068))
    z += .005*smile*smoothstep(.024, .067, abs(x))
    return x*width, y, z


def beacon_head(point):
    x, y, z = point
    frontal = smoothstep(-.070, -.128, y)
    cheek = gaussian(z-1.598, .043)
    jaw = gaussian(z-1.488, .053)
    eyes = gaussian(z-1.648, .043)*frontal
    nose = gaussian(x, .025)*gaussian(z-1.597, .032)*frontal
    width = .984 + .055*cheek - .045*jaw + .07*eyes
    y = .958*y - .009*nose - .008*cheek*gaussian(abs(x)-.103, .032)*frontal
    z += .005*jaw - .013*gaussian(z-1.812, .065)
    z += eyes*(.12*(abs(x)-.072) - .05*(point[2]-1.649))
    return x*width, y, z


def portrait(palette, shape, complexion=None):
    face = face_surface(palette, cranial_sections=(32, 42), complexion=complexion)
    # Warp the entire sculpture and both expression poses in the same coordinate
    # field so cheeks, features, lids and teeth stay registered during animation.
    face.points = [(shape(p), dye, shape(blink), shape(speech)) for p, dye, blink, speech in face.points]
    return face


def scalp(surface, hairline, widths, height, center, flow, dye, sections):
    """The moving meridians follow the direction the locks leave the hairline."""
    def sample(t, u):
        angle = (u-.5)*2*pi
        phi = mix(.018, hairline(angle), t)
        theta, ridge = flow(angle, t)
        x = (widths[0]+ridge)*sin(phi)*sin(theta)
        y = center[0] - (widths[1]+ridge)*sin(phi)*cos(theta)
        z = center[1] + (height+ridge)*cos(phi)
        return (x, y, z), dye(angle, t, ridge)

    surface.grid(*sections, sample, wrap=True, flip=True)


def orbit_hair():
    hair = Surface()
    dark, brown, glint = pigments("20191B", "4C352F", "735444")

    def edge(theta):
        return interpolate([(0, 1.01), (.57, 1.02), (1.04, 1.24), (1.53, 1.34),
                            (1.72, 1.53), (2.20, 1.93), (pi, 2.01)], abs(theta))[0]

    def cap_flow(a, t):
        crown = 1-smoothstep(.67, 1, t)*smoothstep(.88, 1.5, abs(a))
        waves = sin(19*a+12*t)*cos(9*a-4*t)
        return a, (.005+.006*waves)*crown*smoothstep(0, .44, t)

    scalp(hair, edge, (.164, .172), .228, (.016, 1.659), cap_flow,
          lambda a, t, r: tint(dark, brown, .28 + .12*cos(19*a+12*t)+8*r), (10, 34))

    rng = Random(20261130)
    # Stagger the roots on the scalp. Each lock is a tapered, raised spiral
    # whose first and last sections enter the undercut or an adjacent lock.
    for latitude, count, offset in [(.29, 5, .28), (.59, 8, .06), (.91, 12, .23), (1.28, 3, pi)]:
        arc = (2.8 if latitude > 1.2 else 2*pi)
        for index in range(count):
            theta = offset + arc*(index/count - .5)
            phi = min(latitude + rng.uniform(-.05, .055), edge((theta+pi) % (2*pi)-pi)-.12)
            normal = Vector((sin(phi)*sin(theta), -sin(phi)*cos(theta), cos(phi)))
            across = Vector((cos(theta), sin(theta), 0))
            up = normal.cross(across)
            base = Vector((.163*normal.x, .016+.165*normal.y, 1.655+.221*normal.z))
            azimuth = rng.uniform(-pi, pi)
            radius = rng.uniform(.026, .040)
            section = []
            for t, size, rise, thickness in [
                (0, 1.09, -.010, .007), (.18, 1.04, .012, .017),
                (.36, .89, .023, .019), (.57, .72, .029, .017),
                (.78, .50, .030, .014), (1, .21, .016, .006),
            ]:
                phase = azimuth + 1.72*pi*t
                center = base + radius*size*(cos(phase)*across + sin(phase)*up) + rise*normal
                section.append((t, *center, thickness, thickness*.84))
            tone = rng.uniform(.34, .69)
            tube(hair, 6, 6, section,
                 lambda t, a: tint(tint(dark, brown, tone+.19*cos(a)), glint, .17*sin(pi*t)**2),
                 reference=normal)
    return hair


def orbit_frames():
    frames = Surface()
    acetate, bevel = pigments("332420", "775046")
    for side in (-1, 1):
        def rim(t, u):
            angle, cross = -2*pi*t, 2*pi*u
            size = .0054 + .0017*smoothstep(.2, .95, sin(angle))
            x = side*(.076 + (.062+size*cos(cross))*cos(angle))
            z = 1.654 + (.047+size*cos(cross))*sin(angle) + .010*(abs(x)-.076)
            y = -.179 + .13*abs(x) + 1.05*x*x + size*sin(cross)
            return (x, y, z), tint(acetate, bevel, .23+.30*sin(cross)**2)

        frames.torus(28, 5, rim, flip=side > 0)
        tube(frames, 9, 5, [
            (0, side*.139, -.139, 1.664, .007, .006),
            (.30, side*.150, -.103, 1.665, .0055, .005),
            (.78, side*.154, -.029, 1.655, .004, .004),
            (1, side*.145, .014, 1.624, .0035, .003),
        ], lambda t, a: tint(acetate, bevel, .27+.2*cos(a)), reference=(0, 0, 1))

    tube(frames, 7, 5, [
        (0, -.026, -.174, 1.681, .0045, .005),
        (.5, 0, -.184, 1.687, .0045, .004),
        (1, .026, -.174, 1.681, .0045, .005),
    ], lambda t, a: tint(acetate, bevel, .35+.22*cos(a)), reference=(0, 0, 1))
    return frames


def beacon_hair():
    hair = Surface()
    shadow, brown, silk = pigments("22171B", "4F2D25", "8A5235")

    def edge(angle):
        base = interpolate([(0, .85), (.33, .80), (.7, .97), (1.15, 1.43),
                            (1.52, 1.67), (2.3, 2.12), (pi, 2.17)], abs(angle))[0]
        return base + .37*gaussian(angle+.71, .48) - .18*gaussian(angle-.62, .36)

    def flow(angle, t):
        ridge = .005*cos(17*angle+3*t)*sin(pi*t)**.5
        ridge += .022*gaussian(angle+.47, .48)*sin(pi*t)**.65
        return angle+.55*(1-t)*gaussian(angle, 1.1), ridge

    scalp(hair, edge, (.165, .171), .222, (.011, 1.656), flow,
          lambda a, t, r: tint(tint(shadow, brown, .51+.24*cos(17*a+3*t)), silk, 7*max(0, r)), (13, 36))

    def bun(t, u):
        theta = 2*pi*u
        phi = mix(pi-.026, .023, t)
        ridge = 9*theta + 3.5*phi + .7*sin(3*theta+phi)
        relief = (.014*cos(ridge)+.007*cos(5*theta-2*phi))*sin(phi)
        x = -.016 + (.108+relief)*sin(phi)*sin(theta)
        y = .063 - (.084+relief)*sin(phi)*cos(theta) + .025*cos(phi)
        z = 1.902 + (.106+relief)*cos(phi)
        dye = tint(tint(shadow, brown, .45+.33*cos(ridge)), silk, .18*smoothstep(1.89, 2.01, z))
        return (x, y, z), dye

    hair.loft(16, 38, bun)
    for side, end, root in [(-1, 1.503, -.100), (1, 1.536, -.066)]:
        tube(hair, 15, 7, [
            (0, side*.087, root, 1.787, .006, .005),
            (.22, side*.145, -.085, 1.722, .012, .009),
            (.47, side*.165, -.075, 1.653, .008, .007),
            (.68, side*.160, -.068, end+.068, .006, .006),
            (.86, side*.176, -.058, end+.028, .004, .004),
            (1, side*.168, -.063, end, .0015, .0015),
        ], lambda t, a: tint(shadow, brown, .48+.24*cos(2*a+3*t)), reference=(0, 1, 0))
    return hair


def beacon_jewelry():
    jewelry = Surface()
    gold = colour("E9A647")
    for side in (-1, 1):
        ring(jewelry, (side*.139, -.022, 1.559), (.010, .014), .0035, gold, 14, 5, pitch=.20)

    def band(t, u):
        theta, section = -2*pi*t, 2*pi*u
        x = -.016 + (.084+.005*cos(section))*cos(theta)
        y = .051 + (.066+.005*cos(section))*sin(theta)
        z = 1.839 - .32*(y-.051) + .005*sin(section)
        return (x, y, z), gold

    jewelry.torus(26, 5, band)
    return jewelry
